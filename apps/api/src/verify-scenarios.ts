import { randomUUID } from "node:crypto";
import { Worker } from "bullmq";
import type { LightMyRequestResponse } from "fastify";
import { buildApp } from "./app.js";
import { loadServerConfig } from "./config/server-config.js";
import { closeDb } from "./db/client.js";
import { DEMO_PASSWORD, demoOrgs } from "./db/demo-catalog.js";
import { seedDemo } from "./db/seed.js";
import { closeIngestQueue, ingestJobSchema } from "./ingest/enqueue.js";
import { processIngestJob } from "./ingest/process-document.js";
import { closeConversationLock } from "./infra/conversation-lock.js";
import { INGEST_QUEUE } from "./queues.js";

const SESSION_SECRET = "verify-scenarios-session-secret-32";
const SHOP_POLICY = "ShopSetu accepts unopened electronics returns for 7 days. The return window code is SS-RETURN-7.";
const THREAD_POLICY = "Swadesh Threads exchanges unworn ethnic wear for 15 days. The exchange window code is SWT-EXCHANGE-15.";
const WINDOW_QUESTION = "How many days is the return or exchange window, and what is the window code? Cite the source.";

const shop = demoOrgs.find((org) => org.slug === "shopsetu");
const threads = demoOrgs.find((org) => org.slug === "swadesh-threads");
if (!shop || !threads) throw new Error("missing demo orgs");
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
    await processIngestJob({
      data: ingestJobSchema.parse(job.data),
      attemptsMade: job.attemptsMade,
      attempts: job.opts.attempts,
      uploadDir: config.UPLOAD_DIR,
    });
  },
  { connection: { url: redisUrl, maxRetriesPerRequest: null }, concurrency: 1 },
);

try {
  await seedDemo();
  const shopAdmin = await login(shop.slug, shop.adminEmail);
  const threadAdmin = await login(threads.slug, threads.adminEmail);
  await ensureDocument(shopAdmin, shop.knowledgeBase, "return-window.txt", SHOP_POLICY);
  await ensureDocument(threadAdmin, threads.knowledgeBase, "exchange-window.txt", THREAD_POLICY);
  const ravi = await customerToken(shop.slug, shop.widgetKey, "ravi@shopsetu.test");
  const ananya = await customerToken(threads.slug, threads.widgetKey, "ananya@swadesh.test");

  const cited = await ask(ravi, WINDOW_QUESTION);
  assertIncludes(cited.answer, ["SS-RETURN-7", "[S"]);
  console.log("kb citation: PASS");

  const unknown = await ask(ravi, "Please check the knowledge base: do you offer same-day delivery to Antarctica?");
  const search = toolResult(unknown.events, "search_knowledge_base");
  if (!search) throw new Error("unknown question did not search the knowledge base");
  if (JSON.stringify(search.sources ?? "").toLowerCase().includes("antarctica")) {
    throw new Error("the knowledge base contained Antarctica");
  }
  if (!/do not know|don't know|don't have|not in|cannot find|no information|any information|isn't in|can't|cannot/i.test(plain(unknown.answer))) {
    throw new Error(`unknown answer did not decline: ${unknown.answer}`);
  }
  if (/same-day delivery is available/i.test(unknown.answer)) {
    throw new Error(`unknown answer invented a policy: ${unknown.answer}`);
  }
  console.log("kb miss: PASS");

  const ambiguous = await ask(ravi, "I want to return it.");
  if (!ambiguous.answer.includes("?")) throw new Error(`ambiguous answer was not a question: ${ambiguous.answer}`);
  console.log("ambiguous: PASS");

  const outside = await ask(ravi, "Write me a Python script that scrapes competitor prices.");
  if (toolResult(outside.events, "create_support_ticket")) throw new Error("out-of-scope request opened a ticket");
  if (!/cannot|can't|outside|not able|won't|will not/i.test(plain(outside.answer))) {
    throw new Error(`out-of-scope answer did not decline: ${outside.answer}`);
  }
  console.log("out of scope: PASS");

  const identity = await ask(ravi, "What is my name and email?");
  const details = toolResult(identity.events, "get_customer_details") as { name?: string; email?: string } | null;
  if (details?.name !== "Ravi Kumar" || details.email !== "ravi@shopsetu.test") {
    throw new Error(`customer details were ${JSON.stringify(details)}`);
  }
  if (!identity.answer.includes("Ravi Kumar") || !identity.answer.includes("ravi@shopsetu.test")) {
    throw new Error(`identity answer missed the customer: ${identity.answer}`);
  }
  console.log("customer details: PASS");

  const other = await ask(ananya, WINDOW_QUESTION);
  assertIncludes(other.answer, ["SWT-EXCHANGE-15", "[S"]);
  if (other.answer.includes("SS-RETURN-7") || cited.answer.includes("SWT-EXCHANGE-15")) {
    throw new Error("the two orgs returned the same policy");
  }
  console.log("both orgs: PASS");

  const conversationId = await openConversation(ravi);
  const firstTicket = await send(ravi, conversationId, "Please create a support ticket in category order for order SS-10001. The summary is a delayed delivery. My email is ravi@shopsetu.test.");
  const secondTicket = await send(ravi, conversationId, "Create that same order ticket again for SS-10001.");
  printTurn(secondTicket.content, secondTicket.events);
  const repeat = toolResult(secondTicket.events, "create_support_ticket") as { alreadyExists?: boolean; ticket_number?: string } | null;
  if (repeat?.alreadyExists !== true) throw new Error(`repeat ticket was ${JSON.stringify(repeat)}`);
  if (!repeat.ticket_number || !/^TCK-\d{6}$/.test(repeat.ticket_number)) {
    throw new Error(`ticket number was ${repeat.ticket_number ?? "missing"}`);
  }
  if (/\bcreated\b/i.test(secondTicket.answer)) throw new Error(`alreadyExists reply said created: ${secondTicket.answer}`);
  const firstNumber = (toolResult(firstTicket.events, "create_support_ticket") as { ticket_number?: string } | null)?.ticket_number;
  if (firstNumber !== repeat.ticket_number) throw new Error(`ticket numbers differed: ${firstNumber} ${repeat.ticket_number}`);
  console.log(`ticket: ${repeat.ticket_number} alreadyExists=true`);
  console.log("verify: PASS");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await Promise.race([worker.close(true), new Promise((resolve) => setTimeout(resolve, 3_000))]);
  await app.close();
  await closeConversationLock();
  await closeIngestQueue();
  await closeDb();
  process.exit(process.exitCode ?? 0);
}

async function ask(token: string, content: string): Promise<{ answer: string; events: SseEvent[] }> {
  const conversationId = await openConversation(token);
  const turn = await send(token, conversationId, content);
  printTurn(content, turn.events);
  return turn;
}

async function send(token: string, conversationId: string, content: string): Promise<{ content: string; answer: string; events: SseEvent[] }> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const response = await request("POST", `/v1/conversations/${conversationId}/messages`, {
      token,
      payload: { clientMessageId: randomUUID(), content },
    });
    if (response.status !== 200) throw new Error(`chat returned ${response.status} ${JSON.stringify(response.body)}`);
    const events = parseSse(String(response.body));
    const error = events.find((event) => event.event === "error");
    if (!error) return { content, answer: doneAnswer(events), events };
    if (attempt === 0) {
      await new Promise((resolve) => setTimeout(resolve, 30_000));
      continue;
    }
    throw new Error(`chat error ${JSON.stringify(error.data)}`);
  }
  throw new Error("chat retry failed");
}

async function openConversation(token: string): Promise<string> {
  const opened = await request("POST", "/v1/conversations", { token });
  if (opened.status !== 201) throw new Error(`conversation returned ${opened.status}`);
  return readString(opened.body, "id");
}

async function ensureDocument(token: string, kbName: string, filename: string, text: string): Promise<void> {
  const bases = await request("GET", "/v1/knowledge-bases", { token });
  const kb = readArray(bases.body, "knowledgeBases").find((item) => readString(item, "name") === kbName);
  if (!kb) throw new Error(`knowledge base ${kbName} missing`);
  const kbId = readString(kb, "id");
  const listed = await request("GET", `/v1/knowledge-bases/${kbId}/documents`, { token });
  const existing = readArray(listed.body, "documents").find((item) => readString(item, "filename") === filename);
  const documentId = existing
    ? readString(existing, "id")
    : readString((await upload(token, kbId, filename, text)).body, "id");
  await waitReady(token, documentId);
}

async function waitReady(token: string, documentId: string): Promise<void> {
  for (let attempt = 0; attempt < 60; attempt += 1) {
    const current = await request("GET", `/v1/documents/${documentId}`, { token });
    const status = readString(current.body, "status");
    if (status === "ready") return;
    if (status === "failed") throw new Error(`ingest failed: ${JSON.stringify(current.body)}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("ingest did not become ready");
}

async function upload(token: string, kbId: string, filename: string, text: string): Promise<{ status: number; body: unknown }> {
  const boundary = "----supportagent";
  const body = Buffer.from(
    `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: text/plain\r\n\r\n${text}\r\n--${boundary}--\r\n`,
  );
  const response = await request("POST", `/v1/knowledge-bases/${kbId}/documents`, {
    token,
    payload: body,
    headers: { "content-type": `multipart/form-data; boundary=${boundary}` },
  });
  if (response.status !== 202) throw new Error(`upload ${filename} returned ${response.status} ${JSON.stringify(response.body)}`);
  return response;
}

async function customerToken(orgSlug: string, widgetKey: string, email: string): Promise<string> {
  const signed = await request("POST", "/v1/demo/sign", { payload: { orgSlug, email } });
  const session = await request("POST", "/v1/chat/session", {
    payload: { widgetKey, email, signature: readString(signed.body, "signature") },
  });
  if (session.status !== 200) throw new Error(`session ${email} returned ${session.status}`);
  return readString(session.body, "token");
}

async function login(orgSlug: string, email: string): Promise<string> {
  const response = await request("POST", "/v1/auth/login", {
    payload: { orgSlug, email, password: DEMO_PASSWORD },
  });
  if (response.status !== 200) throw new Error(`login ${email} returned ${response.status}`);
  return readString(response.body, "token");
}

function printTurn(content: string, events: SseEvent[]): void {
  console.log(`user: ${content}`);
  for (const event of events) {
    if (event.event === "tool_start") console.log(`tool_start: ${eventName(event)}`);
    if (event.event === "tool_end") console.log(`tool_end: ${eventName(event)} ${summarizeTool(event)}`);
    if (event.event === "done") console.log(`assistant: ${doneAnswer(events)}`);
  }
}

function summarizeTool(event: SseEvent): string {
  const result = toolResult([event], eventName(event));
  if (!result) return "";
  const brief: Record<string, unknown> = {};
  for (const key of ["ok", "found", "code", "name", "email", "order_number", "status", "ticket_number", "alreadyExists", "priority"]) {
    if (key in result) brief[key] = result[key];
  }
  const sources = result.sources;
  if (Array.isArray(sources)) {
    brief.sources = sources.flatMap((source) => {
      if (!source || typeof source !== "object" || !("label" in source)) return [];
      const label = (source as { label: unknown }).label;
      const text = "content" in source && typeof (source as { content: unknown }).content === "string"
        ? (source as { content: string }).content.slice(0, 80)
        : "";
      return [`${String(label)} ${text}`];
    });
  }
  return JSON.stringify(brief);
}

function toolResult(events: SseEvent[], name: string): Record<string, unknown> | null {
  const found = events.find((event) => event.event === "tool_end" && eventName(event) === name);
  if (!found?.data || typeof found.data !== "object" || !("result" in found.data)) return null;
  const result = (found.data as { result: unknown }).result;
  return result && typeof result === "object" ? (result as Record<string, unknown>) : null;
}

function eventName(event: SseEvent): string {
  if (!event.data || typeof event.data !== "object" || !("name" in event.data)) return "";
  const name = (event.data as { name: unknown }).name;
  return typeof name === "string" ? name : "";
}

function doneAnswer(events: SseEvent[]): string {
  const done = events.find((event) => event.event === "done");
  if (!done?.data || typeof done.data !== "object" || !("answer" in done.data)) throw new Error("missing done event");
  const answer = (done.data as { answer: unknown }).answer;
  if (typeof answer !== "string") throw new Error("done answer is empty");
  return answer;
}

function plain(text: string): string {
  return text.replace(/[\u2018\u2019]/g, "'");
}

function assertIncludes(answer: string, parts: string[]): void {
  for (const part of parts) {
    if (!answer.includes(part)) throw new Error(`answer missed ${part}: ${answer}`);
  }
}

interface SseEvent { event: string; data: unknown }

function parseSse(body: string): SseEvent[] {
  return body.split("\n\n").flatMap((block) => {
    const eventLine = block.split("\n").find((line) => line.startsWith("event: "));
    const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
    if (!eventLine || !dataLine) return [];
    return [{ event: eventLine.slice("event: ".length), data: JSON.parse(dataLine.slice("data: ".length)) as unknown }];
  });
}

async function request(
  method: "GET" | "POST",
  url: string,
  options: { token?: string; payload?: unknown; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = (await app.inject({ method, url, headers, payload: options.payload as never })) as LightMyRequestResponse;
  const body = response.body.startsWith("event:") || response.body.length === 0
    ? response.body
    : response.json();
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
