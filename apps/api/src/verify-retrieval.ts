import { Worker } from "bullmq";
import { sql } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "./app.js";
import { loadServerConfig } from "./config/server-config.js";
import { closeDb } from "./db/client.js";
import { DEMO_PASSWORD, demoOrgs } from "./db/demo-catalog.js";
import { seedDemo } from "./db/seed.js";
import { withTenant } from "./db/with-tenant.js";
import { ingestJobSchema } from "./ingest/enqueue.js";
import { closeIngestQueue } from "./ingest/enqueue.js";
import { processIngestJob } from "./ingest/process-document.js";
import { closeConversationLock } from "./infra/conversation-lock.js";
import { fuseRrf } from "./retrieval/rrf.js";
import { passesRelevance } from "./retrieval/vector-search.js";
import { INGEST_QUEUE } from "./queues.js";

const SESSION_SECRET = "verify-retrieval-session-secret-32";
const POLICY = [
  "ShopSetu headphone return policy.",
  "Unopened headphones can be returned within 7 days of delivery.",
  "The spare ear-cushion code for this policy is EAR-7DAY.",
  "Opened electronics are replaced only when they are defective.",
].join(" ");

const shop = demoOrgs.find((org) => org.slug === "shopsetu");
const threads = demoOrgs.find((org) => org.slug === "swadesh-threads");
if (!shop || !threads) throw new Error("missing demo orgs");

const redisUrl = process.env.REDIS_URL?.trim();
if (!redisUrl) throw new Error("REDIS_URL is not set");

assertFusion();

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

try {
  await seedDemo();
  const admin = await expectLogin(shop.slug, shop.adminEmail);
  const member = await expectLogin(shop.slug, shop.memberEmail);
  const other = await expectLogin(threads.slug, threads.adminEmail);
  const orgId = await orgIdFromMe(admin.token);
  const kbId = await knowledgeBaseId(admin.token, shop.knowledgeBase);
  const otherKbId = await knowledgeBaseId(other.token, threads.knowledgeBase);

  const documentId = await ensurePolicy(admin.token, kbId);
  const before = await request("GET", `/v1/documents/${documentId}`, { token: admin.token });
  const fromVersion = readNumber(before.body, "indexVersion");

  const memberReindex = await request("POST", `/v1/documents/${documentId}/reindex`, { token: member.token });
  if (memberReindex.status !== 403) throw new Error(`member reindex returned ${memberReindex.status}`);
  console.log("member reindex: 403");

  const queued = await request("POST", `/v1/documents/${documentId}/reindex`, { token: admin.token });
  if (queued.status !== 202) throw new Error(`reindex returned ${queued.status} ${JSON.stringify(queued.body)}`);
  const nextVersion = readNumber(queued.body, "indexVersion");
  if (nextVersion !== fromVersion + 1) {
    throw new Error(`reindex version ${nextVersion} did not follow ${fromVersion}`);
  }
  await waitReady(admin.token, documentId, nextVersion);
  const versions = await chunkVersions(orgId, documentId);
  assertSingleVersion(versions, nextVersion);
  console.log(`reindex: version ${fromVersion} -> ${nextVersion}`);
  console.log(`chunks: version=${nextVersion} count=${readCount(versions[0], "chunks")} distinct=${readCount(versions[0], "distinct_chunks")}`);

  const search = await request("POST", `/v1/knowledge-bases/${kbId}/search`, {
    token: admin.token,
    payload: { query: "spare ear-cushion code EAR-7DAY" },
  });
  if (search.status !== 200) throw new Error(`search returned ${search.status} ${JSON.stringify(search.body)}`);
  const source = readArray(search.body, "sources")[0];
  if (!source || !readString(source, "content").includes("EAR-7DAY")) {
    throw new Error(`hybrid search missed the policy: ${JSON.stringify(search.body)}`);
  }
  const textRank = readNumber(source, "textRank");
  const similarity = readNumber(source, "similarity");
  const rrf = readNumber(source, "rrf");
  if (textRank < 1) throw new Error(`keyword rank missing: ${JSON.stringify(source)}`);
  console.log(`search: similarity=${similarity.toFixed(4)} textRank=${textRank} rrf=${rrf.toFixed(4)}`);

  const hiddenKb = await request("POST", `/v1/knowledge-bases/${kbId}/search`, {
    token: other.token,
    payload: { query: "EAR-7DAY" },
  });
  if (hiddenKb.status !== 404) throw new Error(`cross-org knowledge base returned ${hiddenKb.status}`);
  const otherSearch = await request("POST", `/v1/knowledge-bases/${otherKbId}/search`, {
    token: other.token,
    payload: { query: "EAR-7DAY spare ear-cushion" },
  });
  if (otherSearch.status !== 200 || readArray(otherSearch.body, "sources").length !== 0) {
    throw new Error(`other org saw the policy: ${JSON.stringify(otherSearch.body)}`);
  }
  console.log("other org search: found=false");

  const memberDelete = await request("DELETE", `/v1/documents/${documentId}`, { token: member.token });
  if (memberDelete.status !== 403) throw new Error(`member delete returned ${memberDelete.status}`);
  console.log("member delete: 403");
  const otherDelete = await request("DELETE", `/v1/documents/${documentId}`, { token: other.token });
  if (otherDelete.status !== 404) throw new Error(`cross-org delete returned ${otherDelete.status}`);
  console.log("cross-org delete: 404");

  const removed = await request("DELETE", `/v1/documents/${documentId}`, { token: admin.token });
  if (removed.status !== 204) throw new Error(`delete returned ${removed.status}`);
  const missing = await request("GET", `/v1/documents/${documentId}`, { token: admin.token });
  if (missing.status !== 404) throw new Error(`deleted document returned ${missing.status}`);
  const gone = await chunkVersions(orgId, documentId);
  if (gone.length !== 0) throw new Error(`chunks remained after delete: ${JSON.stringify(gone)}`);
  console.log("delete: 204");

  const uploaded = await upload(admin.token, kbId);
  if (uploaded.status !== 202) throw new Error(`reupload returned ${uploaded.status} ${JSON.stringify(uploaded.body)}`);
  const restoredId = readString(uploaded.body, "id");
  await waitReady(admin.token, restoredId, 1);
  const restored = await chunkVersions(orgId, restoredId);
  assertSingleVersion(restored, 1);
  console.log(`reupload: 202 chunks=${readCount(restored[0], "chunks")} distinct=${readCount(restored[0], "distinct_chunks")}`);
  console.log("verify: PASS");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await Promise.race([
    worker.close(true),
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
  await app.close();
  await closeConversationLock();
  await closeIngestQueue();
  await closeDb();
  process.exit(process.exitCode ?? 0);
}

function assertFusion(): void {
  const fused = fuseRrf(
    [
      ["a", "b"],
      ["b", "c"],
    ],
    (item) => item,
  );
  const order = fused.map((item) => item.item).join(",");
  if (order !== "b,a,c") throw new Error(`rrf order ${order}`);
  const expected = 1 / 61 + 1 / 62;
  const winner = fused[0];
  if (!winner || Math.abs(winner.score - expected) > 1e-9) throw new Error("rrf score mismatch");
  if (!passesRelevance(0.63, null, 1) || !passesRelevance(0.55, 1, 4) || !passesRelevance(0.9, 1, 2)) {
    throw new Error("relevance gate rejected a passing score");
  }
  if (passesRelevance(0.9, 1, null) || passesRelevance(0.62, null, 1) || passesRelevance(0.54, 1, 1)) {
    throw new Error("relevance gate accepted a weak score");
  }
  if (!passesRelevance(0.59, null, 1, {
    query: "text-message one-time code",
    content: "SMS OTPs are banned for administrators",
  })) {
    throw new Error("soft top-vector gate rejected an overlapping MFA hit");
  }
  if (passesRelevance(0.59, null, 1, {
    query: "text-message one-time code",
    content: "unrelated encryption ceremony controls",
  })) {
    throw new Error("soft top-vector gate accepted a non-overlapping hit");
  }
  console.log("rrf: shared hit ranks first");
}

async function ensurePolicy(token: string, kbId: string): Promise<string> {
  const listed = await request("GET", `/v1/knowledge-bases/${kbId}/documents`, { token });
  const existing = readArray(listed.body, "documents").find(
    (item) => readString(item, "filename") === "headphone-policy.txt" && readString(item, "status") !== "deleting",
  );
  if (existing) {
    const id = readString(existing, "id");
    const version = readNumber(existing, "indexVersion");
    if (readString(existing, "status") !== "ready") await waitReady(token, id, version);
    return id;
  }
  const created = await upload(token, kbId);
  if (created.status !== 202) throw new Error(`upload returned ${created.status} ${JSON.stringify(created.body)}`);
  const id = readString(created.body, "id");
  await waitReady(token, id, 1);
  return id;
}

async function waitReady(token: string, documentId: string, indexVersion: number): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const current = await request("GET", `/v1/documents/${documentId}`, { token });
    if (current.status !== 200) throw new Error(`document returned ${current.status}`);
    const status = readString(current.body, "status");
    if (status === "failed") throw new Error(`ingest failed: ${JSON.stringify(current.body)}`);
    if (status === "ready" && readNumber(current.body, "indexVersion") === indexVersion) {
      if (readNumber(current.body, "activeVersion") === indexVersion) return;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("ingest did not become ready");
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

function assertSingleVersion(rows: Record<string, unknown>[], indexVersion: number): void {
  if (rows.length !== 1) throw new Error(`chunk versions: ${JSON.stringify(rows)}`);
  const row = rows[0];
  if (!row) throw new Error("chunk version missing");
  const version = readCount(row, "index_version");
  const chunks = readCount(row, "chunks");
  const distinct = readCount(row, "distinct_chunks");
  if (version !== indexVersion || chunks < 1 || chunks !== distinct) {
    throw new Error(`duplicate or stale chunks: ${JSON.stringify(rows)}`);
  }
}

async function knowledgeBaseId(token: string, name: string): Promise<string> {
  const listed = await request("GET", "/v1/knowledge-bases", { token });
  const found = readArray(listed.body, "knowledgeBases").find((item) => readString(item, "name") === name);
  if (!found) throw new Error(`knowledge base ${name} missing`);
  return readString(found, "id");
}

async function orgIdFromMe(token: string): Promise<string> {
  const me = await request("GET", "/v1/auth/me", { token });
  return readString(me.body, "orgId");
}

async function expectLogin(orgSlug: string, email: string): Promise<{ token: string }> {
  const response = await request("POST", "/v1/auth/login", {
    payload: { orgSlug, email, password: DEMO_PASSWORD },
  });
  if (response.status !== 200) throw new Error(`login ${email} returned ${response.status}`);
  return { token: readString(response.body, "token") };
}

async function upload(token: string, kbId: string): Promise<{ status: number; body: unknown }> {
  const boundary = "----supportagent";
  const body = Buffer.from(
    `--${boundary}\r\n` +
      `Content-Disposition: form-data; name="file"; filename="headphone-policy.txt"\r\n` +
      `Content-Type: text/plain\r\n\r\n` +
      `${POLICY}\r\n` +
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
  let body: unknown = null;
  if (response.body.length > 0) body = response.json();
  return { status: response.statusCode, body };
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
