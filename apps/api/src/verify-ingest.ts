import { Worker } from "bullmq";
import { sql } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "./app.js";
import { loadLlmConfig } from "./config/llm-config.js";
import { loadServerConfig } from "./config/server-config.js";
import { closeDb } from "./db/client.js";
import { DEMO_PASSWORD, demoOrgs } from "./db/demo-catalog.js";
import { seedDemo } from "./db/seed.js";
import { withTenant } from "./db/with-tenant.js";
import { closeIngestQueue, ingestJobSchema } from "./ingest/enqueue.js";
import {
  failEveryIngestAttempt,
  failOnceAfterEmbeddingCount,
  processIngestJob,
} from "./ingest/process-document.js";
import { GeminiEmbeddingClient } from "./llm/gemini-embedding-client.js";
import { searchKnowledge, SIMILARITY_GATE } from "./retrieval/vector-search.js";
import { INGEST_QUEUE } from "./queues.js";

const SESSION_SECRET = "verify-ingest-session-secret-32chars";
const FILENAME = "warranty-multichunk.txt";
const SECTION_TOKENS = 420;
const TOPICS = [
  ["WARRANT-RED-17", "cracked screen", "screen replacement"],
  ["WARRANT-BLUE-28", "swollen battery", "battery replacement"],
  ["WARRANT-GREEN-39", "dead charger", "charger replacement"],
  ["WARRANT-GOLD-41", "distorted speaker", "speaker replacement"],
  ["WARRANT-SILVER-52", "scratched camera lens", "camera replacement"],
  ["WARRANT-BRONZE-63", "stuck power button", "button replacement"],
  ["WARRANT-IVORY-74", "loose charging port", "port replacement"],
  ["WARRANT-CORAL-85", "broken hinge", "hinge replacement"],
  ["WARRANT-NAVY-96", "frayed cable", "cable replacement"],
] as const;

const RELEVANT = [
  "What is the screen replacement code for a cracked screen?",
  "Which code covers a swollen battery?",
  "What code is used when a charger is dead?",
  "How do I replace a cracked ShopSetu screen?",
  "What is WARRANT-RED-17 for?",
  "Swollen battery replacement code",
  "Dead charger warranty code",
  "Speaker replacement code for distorted audio",
  "Camera lens replacement code",
  "What code covers a broken hinge?",
];
const UNRELATED = [
  "How do I boil pasta for eight minutes?",
  "What is the capital of Portugal?",
  "Explain photosynthesis in maple trees",
  "Who wrote the novel Moby Dick?",
  "How many players are on a soccer team?",
  "What is the boiling point of nitrogen?",
  "Recommend a stretching routine for hamstrings",
  "How do tides work?",
  "What is a major scale in music?",
  "How do I change a bicycle inner tube?",
];
const UNRELATED_CHECK = UNRELATED[0];

const shop = demoOrgs.find((org) => org.slug === "shopsetu");
if (!shop) throw new Error("missing shopsetu");
const redisUrl = process.env.REDIS_URL?.trim();
if (!redisUrl) throw new Error("REDIS_URL is not set");

const policy = TOPICS.map(([code, part, action]) => repeatSection(code, part, action)).join(" ");
const failures: string[] = [];

const config = loadServerConfig({
  ...process.env,
  LOG_LEVEL: "silent",
  SESSION_SECRET,
  REDIS_URL: redisUrl,
});
const app = await buildApp({
  config,
  checks: { postgres: async () => {}, redis: async () => {} },
});
const worker = new Worker(
  INGEST_QUEUE,
  async (job) => {
    const data = ingestJobSchema.parse(job.data);
    await processIngestJob({
      data,
      attemptsMade: job.attemptsMade,
      attempts: job.opts.attempts,
      uploadDir: config.UPLOAD_DIR,
    });
  },
  { connection: { url: redisUrl, maxRetriesPerRequest: null }, concurrency: 1 },
);
worker.on("failed", (_job, error) => {
  failures.push(error.message);
});

try {
  await seedDemo();
  const admin = await expectLogin();
  const orgId = readString((await request("GET", "/v1/auth/me", { token: admin })).body, "orgId");
  const kbId = await knowledgeBaseId(admin);
  await deleteExisting(admin, kbId);

  failOnceAfterEmbeddingCount(1);
  const uploaded = await upload(admin, kbId);
  if (uploaded.status !== 202) throw new Error(`upload returned ${uploaded.status} ${JSON.stringify(uploaded.body)}`);
  const documentId = readString(uploaded.body, "id");
  const ready = await waitFor(admin, documentId, "ready");
  const readyVersion = readNumber(ready, "indexVersion");
  if (!failures.some((message) => message.includes("forced embedding failure"))) {
    throw new Error(`embedding retry did not fail first: ${failures.join(" | ") || "no failures"}`);
  }
  const versions = await chunkVersions(orgId, documentId);
  assertSingleVersion(versions, readyVersion, 9);
  const chunkCount = readCount(versions[0], "chunks");
  console.log(`multi-chunk: chunks=${chunkCount} distinct=${readCount(versions[0], "distinct_chunks")}`);
  console.log("embedding retry: forced failure, then status=ready, no duplicate chunks");

  const llm = loadLlmConfig();
  const embeddings = new GeminiEmbeddingClient({
    apiKey: llm.geminiApiKey,
    model: llm.embeddingModel,
    dimensions: llm.embeddingDimensions,
  });
  const relevantScores = await scoreQuestions(orgId, kbId, embeddings, RELEVANT, "relevant");
  const unrelatedScores = await scoreQuestions(orgId, kbId, embeddings, UNRELATED, "unrelated");
  const checked = await searchKnowledge(orgId, UNRELATED_CHECK ?? "", embeddings, kbId);
  if (checked.found) {
    throw new Error(`unrelated question was found: ${JSON.stringify(checked.sources)}`);
  }
  console.log(`unrelated question: found=false similarity=${formatScore(checked.bestSimilarity)}`);
  console.log(`gate: current=${SIMILARITY_GATE.toFixed(2)} ${recommend(relevantScores, unrelatedScores)}`);

  const servedVersion = readNumber(ready, "activeVersion");
  const before = failures.length;
  failEveryIngestAttempt(documentId);
  const queued = await request("POST", `/v1/documents/${documentId}/reindex`, { token: admin });
  if (queued.status !== 202) throw new Error(`reindex returned ${queued.status}`);
  const failed = await waitFor(admin, documentId, "failed");
  if (readNumber(failed, "activeVersion") !== servedVersion) {
    throw new Error(`active version changed: ${JSON.stringify(failed)}`);
  }
  const ingestFailures = failures.slice(before).filter((message) => message.includes("forced ingest failure"));
  if (ingestFailures.length < 3) throw new Error(`reindex failed ${ingestFailures.length} times`);
  const still = await chunkVersions(orgId, documentId);
  assertSingleVersion(still, servedVersion, 9);
  const searchable = await searchKnowledge(orgId, "WARRANT-RED-17 cracked screen", embeddings, kbId);
  if (!searchable.found || !searchable.sources.some((source) => source.content.includes("WARRANT-RED-17"))) {
    throw new Error(`old version was not searchable: ${JSON.stringify(searchable)}`);
  }
  console.log(
    `reindex failed: attempts=${ingestFailures.length} status=failed activeVersion=${servedVersion} searchable=true`,
  );
  console.log("verify: PASS");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await Promise.race([worker.close(true), new Promise((resolve) => setTimeout(resolve, 3_000))]);
  await app.close();
  await closeIngestQueue();
  await closeDb();
  process.exit(process.exitCode ?? 0);
}

function repeatSection(code: string, part: string, action: string): string {
  const sentence = `ShopSetu extended warranty covers a ${part}. The ${action} code is ${code}. Use ${code} when a ${part} needs replacement.`;
  const words = sentence.split(/\s+/);
  const tokens: string[] = [];
  while (tokens.length < SECTION_TOKENS) tokens.push(words[tokens.length % words.length] ?? "warranty");
  return tokens.join(" ");
}

function recommend(relevant: number[], unrelated: number[]): string {
  const relevantMin = Math.min(...relevant);
  const unrelatedMax = Math.max(...unrelated);
  const separated = relevantMin > unrelatedMax;
  const recommended = separated ? (relevantMin + unrelatedMax) / 2 : SIMILARITY_GATE;
  return `relevantMin=${relevantMin.toFixed(4)} unrelatedMax=${unrelatedMax.toFixed(4)} recommended=${recommended.toFixed(2)}`;
}

async function scoreQuestions(
  orgId: string,
  kbId: string,
  embeddings: GeminiEmbeddingClient,
  questions: readonly string[],
  label: string,
): Promise<number[]> {
  const scores: number[] = [];
  for (const question of questions) {
    const result = await searchKnowledge(orgId, question, embeddings, kbId);
    const score = result.bestSimilarity ?? 0;
    scores.push(score);
    console.log(`${label}: ${score.toFixed(4)} found=${result.found} ${question}`);
  }
  return scores;
}

async function deleteExisting(token: string, kbId: string): Promise<void> {
  const listed = await request("GET", `/v1/knowledge-bases/${kbId}/documents`, { token });
  for (const item of readArray(listed.body, "documents")) {
    if (readString(item, "filename") !== FILENAME) continue;
    const removed = await request("DELETE", `/v1/documents/${readString(item, "id")}`, { token });
    if (removed.status !== 204 && removed.status !== 404) {
      throw new Error(`cleanup delete returned ${removed.status}`);
    }
  }
}

async function waitFor(
  token: string,
  documentId: string,
  status: "ready" | "failed",
): Promise<Record<string, unknown>> {
  for (let attempt = 0; attempt < 80; attempt += 1) {
    const current = await request("GET", `/v1/documents/${documentId}`, { token });
    if (current.status !== 200 || typeof current.body !== "object" || current.body === null) {
      throw new Error(`document returned ${current.status}`);
    }
    const body = current.body as Record<string, unknown>;
    const currentStatus = readString(body, "status");
    if (currentStatus === status) return body;
    if (status === "ready" && currentStatus === "failed") {
      throw new Error(`ingest failed: ${JSON.stringify(body)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`document did not become ${status}`);
}

async function chunkVersions(orgId: string, documentId: string): Promise<Record<string, unknown>[]> {
  const result = await withTenant(orgId, (tx) =>
    tx.execute(sql`
      select index_version, count(*)::int as chunks, count(distinct chunk_index)::int as distinct_chunks
      from document_chunk
      where document_id = ${documentId}::uuid
      group by index_version
      order by index_version
    `),
  );
  if (result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)) {
    return result.rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
  }
  return [];
}

function assertSingleVersion(rows: Record<string, unknown>[], indexVersion: number, minimumChunks: number): void {
  if (rows.length !== 1) throw new Error(`chunk versions: ${JSON.stringify(rows)}`);
  const row = rows[0];
  if (!row) throw new Error("chunk version missing");
  const chunks = readCount(row, "chunks");
  const distinct = readCount(row, "distinct_chunks");
  if (readCount(row, "index_version") !== indexVersion || chunks < minimumChunks || chunks !== distinct) {
    throw new Error(`duplicate or short chunks: ${JSON.stringify(rows)}`);
  }
}

async function knowledgeBaseId(token: string): Promise<string> {
  const listed = await request("GET", "/v1/knowledge-bases", { token });
  const found = readArray(listed.body, "knowledgeBases").find((item) => readString(item, "name") === shop?.knowledgeBase);
  if (!found) throw new Error("knowledge base missing");
  return readString(found, "id");
}

async function expectLogin(): Promise<string> {
  const response = await request("POST", "/v1/auth/login", {
    payload: { orgSlug: shop?.slug, email: shop?.adminEmail, password: DEMO_PASSWORD },
  });
  if (response.status !== 200) throw new Error(`login returned ${response.status}`);
  return readString(response.body, "token");
}

async function upload(token: string, kbId: string): Promise<{ status: number; body: unknown }> {
  const boundary = "----supportagent";
  const body = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="${FILENAME}"\r\n` +
      `Content-Type: text/plain\r\n\r\n` +
      `${policy}\r\n` +
      `--${boundary}--\r\n`,
  );
  return request("POST", `/v1/knowledge-bases/${kbId}/documents`, {
    token,
    payload: body,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
}

async function request(
  method: "GET" | "POST" | "DELETE",
  url: string,
  options: { token?: string; payload?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = (await app.inject({
    method,
    url,
    headers,
    payload: options.payload as never,
  })) as LightMyRequestResponse;
  return { status: response.statusCode, body: response.body.length > 0 ? response.json() : null };
}

function readArray(body: unknown, key: string): Record<string, unknown>[] {
  if (typeof body !== "object" || body === null || !(key in body)) throw new Error(`response missing ${key}`);
  const value = (body as Record<string, unknown>)[key];
  if (!Array.isArray(value)) throw new Error(`response ${key} is not a list`);
  return value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
}

function readString(body: unknown, key: string): string {
  if (typeof body !== "object" || body === null || !(key in body)) throw new Error(`response missing ${key}`);
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`response ${key} is empty`);
  return value;
}

function readNumber(body: unknown, key: string): number {
  if (typeof body !== "object" || body === null || !(key in body)) throw new Error(`response missing ${key}`);
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`response ${key} is not a number`);
  return value;
}

function readCount(body: unknown, key: string): number {
  if (typeof body !== "object" || body === null || !(key in body)) throw new Error(`row missing ${key}`);
  const value = (body as Record<string, unknown>)[key];
  const parsed = typeof value === "number" ? value : typeof value === "string" ? Number(value) : Number.NaN;
  if (!Number.isFinite(parsed)) throw new Error(`row ${key} is not a number`);
  return parsed;
}

function formatScore(score: number | null): string {
  return score === null ? "none" : score.toFixed(4);
}
