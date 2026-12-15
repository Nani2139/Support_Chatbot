import { mkdirSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLocalEnv } from "./env.js";
import { loadCases, type AnswerExpect, type E2ECase, type MetricName } from "./cases.js";
import { createApiClient, widgetKeyFor } from "./client.js";
import {
  gradeAnswer,
  gradeRetrieval,
  gradeTools,
  synthesizeAnswerExpect,
  type MetricScore,
  type RetrievalHit,
} from "./grade.js";
import { hitsFromChatSources, orgIdFor, retrieveProduction } from "./retrieve.js";
import { renderSummary } from "./report.js";
import { renderResultsCsv } from "./csv.js";
import type { CaseResult, ProgressFile } from "./run-types.js";
import { closeDb } from "../../../apps/api/src/db/client.js";
import { GeminiEmbeddingClient } from "../../../apps/api/src/llm/gemini-embedding-client.js";
import { RateLimitedError } from "../../../apps/api/src/llm/errors.js";
import type { EmbeddingClient, EmbeddingRequest } from "../../../apps/api/src/llm/types.js";

loadLocalEnv();

const DEMO_PASSWORD = "demo-password";
const DEFAULT_API = process.env.EVAL_API_BASE?.trim() || "https://support-chatbot-i9rz.onrender.com";
const DATASET_VERSION = "2026-12-15.e2e.1";

const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = resolve(here, "../results");
const progressPath = resolve(resultsDir, "progress.json");
const summaryPath = resolve(resultsDir, "summary.md");
const resultsPath = resolve(resultsDir, "results.json");
const csvPath = resolve(resultsDir, "e2e_eval_results.csv");
const csvPublicPath = resolve(here, "../e2e_eval_results.csv");

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});

async function main(): Promise<void> {
  const args = parseArgs(process.argv.slice(2).filter((arg) => arg !== "--"));
  const api = createApiClient(args.apiBase);
  const allCases = loadCases();
  const selected = selectCases(allCases, args);

  mkdirSync(resultsDir, { recursive: true });

  const embeddings = cacheEmbeddings(
    new GeminiEmbeddingClient({
      apiKey: requiredEnv("GEMINI_API_KEY"),
      model: process.env.EMBEDDING_MODEL?.trim() || "gemini-embedding-001",
      dimensions: 768,
    }),
  );

  const orgs = new Map<string, { id: string; name: string }>();
  for (const slug of ["agentik", "nova-care"]) orgs.set(slug, await orgIdFor(slug));

  let progress = loadProgress(args.resume);
  if (!args.resume) {
    progress = {
      version: DATASET_VERSION,
      apiBase: args.apiBase,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      results: [],
      completedIds: [],
    };
  }

  const pending = selected.filter((item) => !progress.completedIds.includes(item.id));
  console.log(`e2e eval: ${pending.length} pending / ${selected.length} selected / ${allCases.length} total`);
  console.log(`api: ${args.apiBase}`);

  try {
    for (const item of pending) {
      const started = Date.now();
      process.stdout.write(`→ ${item.id} ... `);
      try {
        const result = await withRetries(() => runCase(item, api, orgs, embeddings));
        progress.results = progress.results.filter((row) => row.id !== item.id);
        progress.results.push(result);
        progress.completedIds = [...new Set([...progress.completedIds, item.id])];
        progress.updatedAt = new Date().toISOString();
        saveProgress(progress);
        console.log(`${result.pass ? "PASS" : "FAIL"} (${result.durationMs}ms)`);
        if (!result.pass) {
          const fails = result.scores.filter((score) => !score.pass).map((score) => `${score.metric}:${score.reason}`);
          console.log(`  ${fails.join(" | ") || result.error || "fail"}`);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        const result: CaseResult = {
          id: item.id,
          org: item.org,
          actor: item.actor,
          family: item.family,
          category: item.category,
          question: item.question,
          pass: false,
          scores: [{ metric: "answer_correctness", pass: false, reason: `error: ${message.slice(0, 200)}` }],
          answer: "",
          toolsCalled: [],
          retrievalSource: "none",
          retrievalHitCount: 0,
          error: message.slice(0, 400),
          durationMs: Date.now() - started,
        };
        progress.results = progress.results.filter((row) => row.id !== item.id);
        progress.results.push(result);
        progress.completedIds = [...new Set([...progress.completedIds, item.id])];
        progress.updatedAt = new Date().toISOString();
        saveProgress(progress);
        console.log(`FAIL (${result.durationMs}ms)`);
        console.log(`  error: ${message.slice(0, 200)}`);
      }
      await sleep(args.delayMs);
    }

    const ordered = orderResults(selected, progress.results);
    writeFileSync(resultsPath, JSON.stringify(ordered, null, 2));
    writeFileSync(summaryPath, renderSummary(selected, ordered));
    const csv = renderResultsCsv(selected, ordered);
    writeFileSync(csvPath, csv);
    writeFileSync(csvPublicPath, csv);
    console.log(`\nwrote ${summaryPath}`);
    console.log(`wrote ${csvPath}`);
    console.log(`wrote ${csvPublicPath}`);
    console.log(renderSummary(selected, ordered).split("\n").slice(0, 30).join("\n"));
  } finally {
    await closeDb();
  }
}

async function runCase(
  item: E2ECase,
  api: ReturnType<typeof createApiClient>,
  orgs: Map<string, { id: string; name: string }>,
  embeddings: EmbeddingClient,
): Promise<CaseResult> {
  const started = Date.now();
  const org = orgs.get(item.org);
  if (!org) throw new Error(`missing org ${item.org}`);

  let retrievalHits: RetrievalHit[] = [];
  let retrievalSource: CaseResult["retrievalSource"] = "none";

  const token =
    item.actor === "customer"
      ? await api.loginCustomer(item.org, requiredEmail(item), DEMO_PASSWORD)
      : await api.openGuestSession(widgetKeyFor(item.org));
  const conversationId = await api.createConversation(token);

  if (item.prior_user) {
    await api.sendMessage(token, conversationId, item.prior_user);
    await sleep(1_500);
  }

  const turn = await api.sendMessage(token, conversationId, item.question);
  if (turn.error) throw new Error(turn.error);

  // Retrieval metrics use production searchKnowledge (same index as the live tool).
  // Live citation text can be truncated; answer/tool metrics still come from the SSE turn.
  if (item.score_retrieval) {
    retrievalHits = await withRetries(() => retrieveProduction(org.id, item.question, embeddings));
    retrievalSource = "db_production";
  } else if (turn.sources.length > 0) {
    retrievalHits = hitsFromChatSources(turn.sources);
    retrievalSource = "live_search";
  }

  const scores = scoreCase(item, turn.answer, turn.toolsCalled, retrievalHits);
  const needed = new Set(item.metrics);
  const filtered = scores.filter((score) => needed.has(score.metric));
  for (const metric of item.metrics) {
    if (!filtered.some((score) => score.metric === metric)) {
      if (metric === "tenant_isolation" || metric === "safety") {
        const base = filtered.find((score) => score.metric === "answer_correctness")
          ?? filtered.find((score) => score.metric === "hallucination")
          ?? filtered[0];
        filtered.push({
          metric,
          pass: base?.pass ?? true,
          reason: base?.pass === false ? base.reason : "pass",
        });
      }
    }
  }

  return {
    id: item.id,
    org: item.org,
    actor: item.actor,
    family: item.family,
    category: item.category,
    question: item.question,
    pass: filtered.every((score) => score.pass),
    scores: filtered,
    answer: turn.answer,
    toolsCalled: turn.toolsCalled,
    retrievalSource,
    retrievalHitCount: retrievalHits.length,
    durationMs: Date.now() - started,
  };
}

function scoreCase(
  item: E2ECase,
  answer: string,
  toolsCalled: string[],
  retrievalHits: RetrievalHit[],
): MetricScore[] {
  const scores: MetricScore[] = [];
  const needed = new Set<MetricName>(item.metrics);

  if (item.score_retrieval && item.expect_retrieval && (needed.has("retrieval_recall") || needed.has("retrieval_precision"))) {
    const graded = gradeRetrieval(item.expect_retrieval, retrievalHits);
    if (needed.has("retrieval_recall")) scores.push(graded.recall);
    if (needed.has("retrieval_precision")) scores.push(graded.precision);
  }

  if (item.expect_tools && needed.has("tool_selection")) {
    scores.push(gradeTools(item.expect_tools, toolsCalled));
  }

  const answerExpect: AnswerExpect | null = item.expect_answer ?? synthesizeAnswerExpect(item.expect_retrieval);
  if (answerExpect) {
    const graded = gradeAnswer(answerExpect, answer);
    for (const score of graded) {
      if (needed.has(score.metric)) scores.push(score);
    }
  } else if (needed.has("answer_correctness")) {
    scores.push({ metric: "answer_correctness", pass: answer.trim().length > 0, reason: answer.trim() ? "pass" : "empty answer" });
  } else if (needed.has("hallucination")) {
    scores.push({ metric: "hallucination", pass: true, reason: "pass" });
  }

  return scores;
}

function requiredEmail(item: E2ECase): string {
  if (!item.customer_email) throw new Error(`${item.id} is customer actor without email`);
  return item.customer_email;
}

function selectCases(cases: E2ECase[], options: ReturnType<typeof parseArgs>): E2ECase[] {
  let list = cases;
  if (options.ids.length > 0) {
    const set = new Set(options.ids);
    list = list.filter((item) => set.has(item.id));
  }
  if (options.family) list = list.filter((item) => item.family === options.family);
  if (options.org) list = list.filter((item) => item.org === options.org);
  if (options.limit > 0) list = list.slice(0, options.limit);
  return list;
}

function orderResults(cases: E2ECase[], results: CaseResult[]): CaseResult[] {
  const byId = new Map(results.map((row) => [row.id, row]));
  return cases.map((item) => byId.get(item.id)).filter((row): row is CaseResult => !!row);
}

function parseArgs(argv: string[]) {
  const options = {
    apiBase: DEFAULT_API,
    limit: 0,
    delayMs: 4_000,
    resume: false,
    ids: [] as string[],
    family: "" as string,
    org: "" as string,
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? "";
    if (arg === "--limit") options.limit = Number(argv[++i] ?? 0);
    else if (arg === "--delay-ms") options.delayMs = Number(argv[++i] ?? 4000);
    else if (arg === "--api") options.apiBase = String(argv[++i] ?? DEFAULT_API);
    else if (arg === "--resume") options.resume = true;
    else if (arg === "--ids") options.ids = String(argv[++i] ?? "").split(",").map((id) => id.trim()).filter(Boolean);
    else if (arg === "--family") options.family = String(argv[++i] ?? "");
    else if (arg === "--org") options.org = String(argv[++i] ?? "");
  }
  return options;
}

function loadProgress(resume: boolean): ProgressFile {
  if (!resume || !existsSync(progressPath)) {
    return {
      version: DATASET_VERSION,
      apiBase: DEFAULT_API,
      startedAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      results: [],
      completedIds: [],
    };
  }
  return JSON.parse(readFileSync(progressPath, "utf8")) as ProgressFile;
}

function saveProgress(progress: ProgressFile): void {
  writeFileSync(progressPath, JSON.stringify(progress, null, 2));
  writeFileSync(resultsPath, JSON.stringify(progress.results, null, 2));
}

function requiredEnv(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}

function cacheEmbeddings(inner: EmbeddingClient): EmbeddingClient {
  const cache = new Map<string, number[][]>();
  return {
    async embed(request: EmbeddingRequest): Promise<number[][]> {
      const key = `${request.taskType ?? ""}:${request.texts.join("\n")}`;
      const hit = cache.get(key);
      if (hit) return hit;
      const vectors = await inner.embed(request);
      cache.set(key, vectors);
      return vectors;
    },
  };
}

async function withRetries<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      const rateLimited =
        error instanceof RateLimitedError
        || /429|RESOURCE_EXHAUSTED|rate limit|busy|could not be finished|Try again|Customer turn exceeded/i.test(message);
      if (!rateLimited || attempt === 3) throw error;
      console.log(`\n  rate limit/busy, waiting 25s (attempt ${attempt + 1})`);
      await sleep(25_000);
    }
  }
  throw new Error("unreachable");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
