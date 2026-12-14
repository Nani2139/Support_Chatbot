import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "./app.js";
import { loadServerConfig } from "./config/server-config.js";
import { loadLlmConfig } from "./config/llm-config.js";
import { closeDb } from "./db/client.js";
import { demoOrgs, DEMO_PASSWORD } from "./db/demo-catalog.js";
import { seedDemo } from "./db/seed.js";
import { ingestJobSchema } from "./ingest/enqueue.js";
import { closeConversationLock } from "./infra/conversation-lock.js";
import { closeIngestQueue } from "./ingest/enqueue.js";
import { processIngestJob } from "./ingest/process-document.js";
import { GeminiEmbeddingClient } from "./llm/gemini-embedding-client.js";
import { searchKnowledge } from "./retrieval/vector-search.js";
import { INGEST_QUEUE } from "./queues.js";
import { createCustomerOrderTool } from "./tools/customer-order-status.js";

const SESSION_SECRET = "verify-answer-session-secret-32ch";
const POLICY = [
  "ShopSetu headphone return policy.",
  "Unopened headphones can be returned within 7 days of delivery.",
  "The spare ear-cushion code for this policy is EAR-7DAY.",
  "Opened electronics are replaced only when they are defective.",
].join(" ");
const QUESTION =
  "What is the status of order SS-10001, and what spare ear-cushion code does the headphone return policy give?";

const shop = demoOrgs.find((org) => org.slug === "shopsetu");
if (!shop) throw new Error("missing shopsetu");

const redisUrl = process.env.REDIS_URL?.trim();
if (!redisUrl) throw new Error("REDIS_URL is not set");

const config = loadServerConfig({
  ...process.env,
  LOG_LEVEL: "silent",
  SESSION_SECRET,
  DEMO_MODE: "true",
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
  const admin = await expectLogin(shop.adminEmail);
  const member = await expectLogin(shop.memberEmail);
  const bases = await request("GET", "/v1/knowledge-bases", { token: admin.token });
  const knowledgeBases = readArray(bases.body, "knowledgeBases");
  const kbId = readString(knowledgeBases[0], "id");

  const memberUpload = await upload(member.token, kbId);
  if (memberUpload.status !== 403) throw new Error(`member upload returned ${memberUpload.status}`);
  console.log("member upload: 403");

  const first = await upload(admin.token, kbId);
  const documentId =
    first.status === 202
      ? readString(first.body, "id")
      : await existingDocument(admin.token, kbId);
  if (first.status !== 202 && first.status !== 409) {
    throw new Error(`upload returned ${first.status} ${JSON.stringify(first.body)}`);
  }
  const second = await upload(admin.token, kbId);
  if (second.status !== 409) throw new Error(`duplicate upload returned ${second.status}`);
  console.log(`upload: ${first.status === 202 ? "accepted" : "already stored"} duplicate=409`);

  const status = await waitUntilReady(admin.token, kbId, documentId);
  console.log(`ingest: ${status}`);

  const llm = loadLlmConfig();
  const search = await searchKnowledge(
    (await orgIdFromMe(admin.token)),
    "spare ear-cushion code headphone return policy",
    new GeminiEmbeddingClient({
      apiKey: llm.geminiApiKey,
      model: llm.embeddingModel,
      dimensions: llm.embeddingDimensions,
    }),
  );
  const top = search.sources[0];
  console.log(
    `search: found=${search.found} similarity=${top ? top.similarity.toFixed(4) : "none"}`,
  );
  if (!search.found || !top?.content.includes("EAR-7DAY")) {
    throw new Error("vector search did not return the uploaded policy");
  }

  const signed = await request("POST", "/v1/demo/sign", {
    payload: { orgSlug: shop.slug, email: "ravi@shopsetu.test" },
  });
  if (signed.status !== 200) throw new Error(`demo sign returned ${signed.status}`);
  const session = await request("POST", "/v1/chat/session", {
    payload: {
      widgetKey: shop.widgetKey,
      email: "ravi@shopsetu.test",
      signature: readString(signed.body, "signature"),
    },
  });
  if (session.status !== 200) throw new Error(`session returned ${session.status}`);
  const customer = readObject(session.body, "customer");
  const customerToken = readString(session.body, "token");
  const opened = await request("POST", "/v1/conversations", { token: customerToken });
  if (opened.status !== 201) throw new Error(`conversation returned ${opened.status}`);
  const conversationId = readString(opened.body, "id");
  const reply = await request("POST", `/v1/conversations/${conversationId}/messages`, {
    token: customerToken,
    payload: { clientMessageId: randomUUID(), content: QUESTION },
  });
  if (reply.status !== 200) {
    throw new Error(`chat returned ${reply.status} ${JSON.stringify(reply.body)}`);
  }
  const answer = readString(reply.body, "answer");
  const orders = readArray(reply.body, "orders");
  const sources = readArray(reply.body, "sources");
  const order = orders.find((item) => readString(item, "orderNumber") === "SS-10001");
  if (!order || readString(order, "status") !== "shipped") {
    throw new Error(`order tool result missing shipped SS-10001: ${JSON.stringify(orders)}`);
  }
  if (!sources.some((item) => readString(item, "content").includes("EAR-7DAY"))) {
    throw new Error(`search tool result missing EAR-7DAY: ${JSON.stringify(sources)}`);
  }
  if (!answer.includes("EAR-7DAY") || !answer.toLowerCase().includes("shipped")) {
    throw new Error(`answer did not include the tool facts:\n${answer}`);
  }
  console.log(`answer: ${answer}`);

  const hidden = await createCustomerOrderTool({
    orgId: readString(customer, "id") ? (await orgIdFromMe(admin.token)) : "",
    customerId: readString(customer, "id"),
  }).execute(JSON.stringify({ order_number: "SS-10002" }));
  const hiddenBody = JSON.parse(hidden) as { code?: string };
  if (hiddenBody.code !== "ORDER_NOT_FOUND") {
    throw new Error(`another customer's order was visible: ${hidden}`);
  }
  console.log("other customer order: ORDER_NOT_FOUND");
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

async function waitUntilReady(token: string, kbId: string, documentId: string): Promise<string> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const listed = await request("GET", `/v1/knowledge-bases/${kbId}/documents`, { token });
    const documents = readArray(listed.body, "documents");
    const found = documents.find((item) => readString(item, "id") === documentId);
    const status = found ? readString(found, "status") : "";
    if (status === "ready") return status;
    if (status === "failed") {
      throw new Error(`ingest failed: ${JSON.stringify(found)}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error("ingest did not become ready");
}

async function existingDocument(token: string, kbId: string): Promise<string> {
  const listed = await request("GET", `/v1/knowledge-bases/${kbId}/documents`, { token });
  const documents = readArray(listed.body, "documents");
  const found = documents.find((item) => readString(item, "filename") === "headphone-policy.txt");
  if (!found) throw new Error("duplicate upload did not match a stored document");
  return readString(found, "id");
}

async function orgIdFromMe(token: string): Promise<string> {
  const me = await request("GET", "/v1/auth/me", { token });
  return readString(me.body, "orgId");
}

async function expectLogin(email: string): Promise<{ token: string }> {
  const response = await request("POST", "/v1/auth/login", {
    payload: { orgSlug: shop?.slug, email, password: DEMO_PASSWORD },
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
  method: "GET" | "POST",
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
  if (response.body.startsWith("event:")) {
    return { status: response.statusCode, body: doneEvent(response.body) };
  }
  return { status: response.statusCode, body: response.body.length > 0 ? response.json() : null };
}

function doneEvent(body: string): Record<string, unknown> {
  for (const block of body.split("\n\n")) {
    if (!block.includes("event: done")) continue;
    const line = block.split("\n").find((item) => item.startsWith("data: "));
    if (!line) break;
    const parsed = JSON.parse(line.slice("data: ".length)) as unknown;
    if (parsed && typeof parsed === "object") return parsed as Record<string, unknown>;
  }
  throw new Error(`chat stream had no done event: ${body.slice(0, 500)}`);
}

function readArray(body: unknown, key: string): Record<string, unknown>[] {
  if (typeof body !== "object" || body === null || !(key in body)) {
    throw new Error(`response missing ${key}`);
  }
  const value = (body as Record<string, unknown>)[key];
  if (!Array.isArray(value)) throw new Error(`response ${key} is not a list`);
  return value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
}

function readObject(body: unknown, key: string): Record<string, unknown> {
  if (typeof body !== "object" || body === null || !(key in body)) {
    throw new Error(`response missing ${key}`);
  }
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "object" || value === null) throw new Error(`response ${key} is not an object`);
  return value as Record<string, unknown>;
}

function readString(body: unknown, key: string): string {
  if (typeof body !== "object" || body === null || !(key in body)) {
    throw new Error(`response missing ${key}`);
  }
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`response ${key} is empty`);
  return value;
}
