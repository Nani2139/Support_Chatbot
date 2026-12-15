import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadLocalEnv } from "./env.js";
import { loadCases, type EvalCase } from "./cases.js";
import { answerCase, type AnswerResult } from "./answer.js";
import { decisionTable, loadHoldout } from "./report.js";
import { orgIdFor, retrieveCase, type CaseRetrieval } from "./retrieve.js";
import { closeDb } from "../../../apps/api/src/db/client.js";
import { GeminiEmbeddingClient } from "../../../apps/api/src/llm/gemini-embedding-client.js";
import { GeminiChatClient } from "../../../apps/api/src/llm/gemini-chat-client.js";
import { RateLimitedError } from "../../../apps/api/src/llm/errors.js";
import type { EmbeddingClient, EmbeddingRequest } from "../../../apps/api/src/llm/types.js";

loadLocalEnv();
if (!process.env.DATABASE_URL?.trim()) {
  process.env.DATABASE_URL = "postgresql://support_app:support_app@localhost:5432/support_agent";
}

const retrievalOnly = process.argv.includes("--retrieval-only");
const answersOnly = process.argv.includes("--answers-only");
const here = dirname(fileURLToPath(import.meta.url));
const resultsDir = resolve(here, "../results");

const geminiKey = requiredEnv("GEMINI_API_KEY");
const embeddingModel = process.env.EMBEDDING_MODEL?.trim() || "gemini-embedding-001";
const answerModel = process.env.FALLBACK_MODEL?.trim() || "gemini-3.5-flash-lite";
const embeddings = cacheEmbeddings(new GeminiEmbeddingClient({
  apiKey: geminiKey,
  model: embeddingModel,
  dimensions: 768,
}));
const chat = new GeminiChatClient({ apiKey: geminiKey, model: answerModel });

const cases = loadCases();
const orgs = new Map<string, { id: string; name: string }>();
for (const slug of ["agentik", "nova-care"]) orgs.set(slug, await orgIdFor(slug));

const retrieval: CaseRetrieval[] = [];
try {
  if (answersOnly) {
    retrieval.push(...JSON.parse(readFileSync(resolve(resultsDir, "retrieval.json"), "utf8")) as CaseRetrieval[]);
  } else {
    for (const item of cases) {
      const org = orgs.get(item.org);
      if (!org) throw new Error(`missing org ${item.org}`);
      const row = await withRateLimit(() => retrieveCase(item, org.id, embeddings));
      retrieval.push(row);
      const mark = (pass: boolean) => (item.score_retrieval ? (pass ? "pass" : "FAIL") : "skip");
      console.log(
        `${item.id}  vector=${mark(row.vector.pass)} keyword=${mark(row.keyword.pass)} hybrid=${mark(row.hybrid.pass)} production=${mark(row.production.pass)}`,
      );
    }
  }

  const answers: AnswerResult[] = [];
  if (!retrievalOnly) {
    console.log(`\nanswers via ${answerModel} over production retrieval`);
    for (const item of cases.filter((row) => row.answer)) {
      await new Promise((resolve) => setTimeout(resolve, 5_000));
      const org = orgs.get(item.org);
      if (!org) throw new Error(`missing org ${item.org}`);
      const row = await withRateLimit(() => answerCase(item, org.id, org.name, chat, embeddings));
      answers.push(row);
      console.log(`${row.pass ? "pass" : "FAIL"} ${row.id}${row.reasons.length ? ` — ${row.reasons.join("; ")}` : ""}`);
    }
  }

  mkdirSync(resultsDir, { recursive: true });
  writeFileSync(resolve(resultsDir, "retrieval.json"), JSON.stringify(retrieval, null, 2));
  writeFileSync(resolve(resultsDir, "answers.json"), JSON.stringify(answers, null, 2));
  const table = decisionTable(cases, retrieval, answers, loadHoldout());
  writeFileSync(resolve(resultsDir, "summary.md"), `${renderSummary(cases, retrieval, answers)}\n\n## Tune vs holdout\n\n${table}\n`);
  console.log(`\n${table}`);
  console.log(`\nwrote ${resultsDir}`);
} finally {
  await closeDb();
}

function renderSummary(items: EvalCase[], rows: CaseRetrieval[], answers: AnswerResult[]): string {
  const scored = rows.filter((row) => items.find((item) => item.id === row.id)?.score_retrieval);
  const methods = ["vector", "keyword", "hybrid", "production"] as const;
  const lines = [
    "# RAG eval",
    "",
    `Cases: ${rows.length}. Retrieval scored: ${scored.length}. Answers: ${answers.length}.`,
    "Answer checks paste production `searchKnowledge` excerpts into one Gemini completion. The live tool loop on gemini-3.5-flash-lite fails before that, because the client does not send Gemini thought signatures. Gold labels and the rubric were written in this session. No separate judge model was called.",
    "",
    "## Retrieval pass rate",
    "",
    "| Method | Pass | Rate |",
    "| --- | --- | --- |",
  ];
  for (const method of methods) {
    const passed = scored.filter((row) => row[method].pass).length;
    lines.push(`| ${method} | ${passed}/${scored.length} | ${pct(passed, scored.length)} |`);
  }
  const byCategory = new Map<string, CaseRetrieval[]>();
  for (const row of scored) {
    const list = byCategory.get(row.category) ?? [];
    list.push(row);
    byCategory.set(row.category, list);
  }
  lines.push("", "## By category (production)", "", "| Category | Production | Vector | Keyword | Hybrid |", "| --- | --- | --- | --- | --- |");
  for (const [category, list] of byCategory) {
    const count = (method: typeof methods[number]) => list.filter((row) => row[method].pass).length;
    lines.push(`| ${category} | ${count("production")}/${list.length} | ${count("vector")}/${list.length} | ${count("keyword")}/${list.length} | ${count("hybrid")}/${list.length} |`);
  }

  const drops = scored.filter((row) => row.excerptDropped);
  lines.push("", `## Excerpt drops`, "", drops.length === 0 ? "None. When hybrid full-text passed, the production excerpt still held the gold span." : drops.map((row) => `- ${row.id}`).join("\n"));

  const mirror = scored.filter((row) => !row.sameChunks);
  lines.push("", "## Production vs hybrid chunk set", "", mirror.length === 0 ? "Production returned the same document pages as the local hybrid mirror." : mirror.map((row) => `- ${row.id}`).join("\n"));

  lines.push("", "## Retrieval failures", "");
  for (const row of scored) {
    const failed = methods.filter((method) => !row[method].pass);
    if (failed.length === 0) continue;
    lines.push(`### ${row.id} (${row.category})`);
    lines.push(row.question);
    lines.push("");
    for (const method of failed) lines.push(`- ${method}: ${row[method].reason}`);
    lines.push(`- pool: vector20=${row.pool.vector20} keyword20=${row.pool.keyword20} fused=${row.pool.fused} gated=${row.pool.gated} bestSimilarity=${row.bestSimilarity?.toFixed(3) ?? "none"}`);
    lines.push("");
  }

  if (answers.length > 0) {
    const passed = answers.filter((row) => row.pass).length;
    lines.push("## Answers", "", `${passed}/${answers.length} passed the rubric.`, "");
    for (const row of answers.filter((item) => !item.pass)) {
      lines.push(`### ${row.id}`);
      lines.push(row.reasons.join("; ") || "fail");
      lines.push("");
      lines.push(row.answer ? `> ${row.answer.replaceAll("\n", " ").slice(0, 500)}` : "> (no answer)");
      lines.push("");
    }
  }
  return lines.join("\n");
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

function pct(passed: number, total: number): string {
  if (total === 0) return "n/a";
  return `${((100 * passed) / total).toFixed(1)}%`;
}

async function withRateLimit<T>(fn: () => Promise<T>): Promise<T> {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await fn();
    } catch (error) {
      if (!(error instanceof RateLimitedError) || attempt === 3) throw error;
      console.log("rate limit, waiting 20s");
      await new Promise((resolve) => setTimeout(resolve, 20_000));
    }
  }
  throw new Error("unreachable");
}
