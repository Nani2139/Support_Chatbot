import { randomUUID } from "node:crypto";
import type { LightMyRequestResponse } from "fastify";
import { groupMessages, takeRecentGroups } from "./agent/memory.js";
import { buildApp } from "./app.js";
import { loadServerConfig } from "./config/server-config.js";
import { closeDb } from "./db/client.js";
import { DEMO_PASSWORD, demoOrgs } from "./db/demo-catalog.js";
import { seedDemo } from "./db/seed.js";
import { closeConversationLock } from "./infra/conversation-lock.js";
import { ESCALATED_REPLY } from "./chat/send-message.js";
import { createCustomerDetailsTool } from "./tools/customer-details.js";

const SESSION_SECRET = "verify-chat-session-secret-32chars";
const shop = demoOrgs.find((org) => org.slug === "shopsetu");
if (!shop) throw new Error("missing shopsetu");
const redisUrl = process.env.REDIS_URL?.trim();
if (!redisUrl) throw new Error("REDIS_URL is not set");

assertMemoryKeepsToolPairs();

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

try {
  await seedDemo();
  const admin = await login(shop.adminEmail);
  const guest = await request("POST", "/v1/chat/session", { payload: { widgetKey: shop.widgetKey } });
  if (guest.status !== 200) throw new Error(`guest session returned ${guest.status}`);
  const guestCustomer = readObject(guest.body, "customer");
  const guestResult = JSON.parse(
    await createCustomerDetailsTool({
      orgId: readString((await request("GET", "/v1/auth/me", { token: admin })).body, "orgId"),
      customerId: readString(guestCustomer, "id"),
    }).execute("{}"),
  ) as { code?: string };
  if (guestResult.code !== "CUSTOMER_NOT_IDENTIFIED") {
    throw new Error(`guest details returned ${JSON.stringify(guestResult)}`);
  }
  console.log("guest details: CUSTOMER_NOT_IDENTIFIED");

  const signed = await request("POST", "/v1/demo/sign", {
    payload: { orgSlug: shop.slug, email: "ravi@shopsetu.test" },
  });
  const session = await request("POST", "/v1/chat/session", {
    payload: {
      widgetKey: shop.widgetKey,
      email: "ravi@shopsetu.test",
      signature: readString(signed.body, "signature"),
    },
  });
  if (session.status !== 200) throw new Error(`session returned ${session.status}`);
  const token = readString(session.body, "token");
  const opened = await request("POST", "/v1/conversations", { token });
  if (opened.status !== 201) throw new Error(`conversation returned ${opened.status}`);
  const conversationId = readString(opened.body, "id");

  const turns = [
    "What is the status of order SS-10001? Use the order tool.",
    "Please create a support ticket in category order for order SS-10001. The summary is that delivery looks delayed. My email is ravi@shopsetu.test.",
    "Create the same support ticket again for order SS-10001 in category order, with the same delayed-delivery summary.",
    "Please escalate this conversation to a human. The reason is a delayed delivery and the priority is high.",
    "Has anyone replied about the delayed delivery yet?",
  ];
  const transcripts = [];
  for (const content of turns) {
    const response = await request("POST", `/v1/conversations/${conversationId}/messages`, {
      token,
      payload: { clientMessageId: randomUUID(), content },
    });
    if (response.status !== 200) throw new Error(`chat returned ${response.status} ${JSON.stringify(response.body)}`);
    const events = parseSse(String(response.body));
    transcripts.push({ content, events });
    printTurn(content, events);
  }

  const orderTools = eventsNamed(transcripts[0]?.events ?? [], "tool_end").filter((event) => eventName(event) === "get_order_status");
  if (orderTools.length === 0) throw new Error("order turn did not call get_order_status");
  const answer = doneAnswer(transcripts[0]?.events ?? []);
  if (!answer.toLowerCase().includes("shipped")) throw new Error(`order answer missed shipped: ${answer}`);
  if (!answer.includes("SS-10001")) throw new Error(`order answer missed SS-10001: ${answer}`);

  const repeat = eventsNamed(transcripts[2]?.events ?? [], "tool_end").filter((event) => eventName(event) === "create_support_ticket");
  const repeatResult = repeat.at(-1)?.data;
  const already = repeatResult && typeof repeatResult === "object" ? (repeatResult as { result?: { alreadyExists?: boolean } }).result : undefined;
  if (already?.alreadyExists !== true) {
    throw new Error(`repeated ticket was not alreadyExists: ${JSON.stringify(repeatResult)}`);
  }
  const ticketNumber = repeatResult && typeof repeatResult === "object"
    ? (repeatResult as { result?: { ticket_number?: string } }).result?.ticket_number
    : undefined;
  if (!ticketNumber || !/^TCK-\d{6}$/.test(ticketNumber)) {
    throw new Error(`ticket number was ${ticketNumber ?? "missing"}`);
  }
  const repeatAnswer = doneAnswer(transcripts[2]?.events ?? []);
  if (/\bcreated\b/i.test(repeatAnswer)) {
    throw new Error(`alreadyExists reply said created: ${repeatAnswer}`);
  }

  const followup = transcripts[4]?.events ?? [];
  if (eventsNamed(followup, "tool_start").length !== 0) throw new Error("escalated turn called a tool");
  if (doneAnswer(followup) !== ESCALATED_REPLY) {
    throw new Error(`escalated reply was ${doneAnswer(followup)}`);
  }
  console.log("verify: PASS");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await app.close();
  await closeConversationLock();
  await closeDb();
  process.exit(process.exitCode ?? 0);
}

function assertMemoryKeepsToolPairs(): void {
  const groups = groupMessages([
    { role: "user", content: "earlier ".repeat(2_000) },
    {
      role: "assistant",
      content: null,
      toolCalls: [{ id: "call-1", name: "create_support_ticket", argumentsJson: "{\"category\":\"order\"}" }],
    },
    { role: "tool", toolCallId: "call-1", content: "{\"ok\":true,\"alreadyExists\":true}" },
  ]);
  const kept = takeRecentGroups(groups, 80).flatMap((group) => group.messages);
  const call = kept.some((item) => item.role === "assistant" && item.toolCalls.length > 0);
  const result = kept.some((item) => item.role === "tool");
  const droppedOld = !kept.some((item) => item.role === "user");
  if (!call || !result || !droppedOld) throw new Error("memory split a tool call from its result");
  console.log("memory: tool call kept with its result");
}

function printTurn(content: string, events: SseEvent[]): void {
  console.log(`user: ${content}`);
  for (const event of events) {
    if (event.event === "tool_start" || event.event === "tool_end") {
      console.log(`${event.event}: ${JSON.stringify(event.data)}`);
    }
    if (event.event === "done" && event.data && typeof event.data === "object" && "answer" in event.data) {
      console.log(`assistant: ${String((event.data as { answer: unknown }).answer)}`);
    }
    if (event.event === "error") console.log(`error: ${JSON.stringify(event.data)}`);
  }
}

function eventsNamed(events: SseEvent[], name: string): SseEvent[] {
  return events.filter((event) => event.event === name);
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

interface SseEvent {
  event: string;
  data: unknown;
}

function parseSse(body: string): SseEvent[] {
  return body.split("\n\n").flatMap((block) => {
    const eventLine = block.split("\n").find((line) => line.startsWith("event: "));
    const dataLine = block.split("\n").find((line) => line.startsWith("data: "));
    if (!eventLine || !dataLine) return [];
    return [{ event: eventLine.slice("event: ".length), data: JSON.parse(dataLine.slice("data: ".length)) as unknown }];
  });
}

async function login(email: string): Promise<string> {
  const response = await request("POST", "/v1/auth/login", {
    payload: { orgSlug: shop?.slug, email, password: DEMO_PASSWORD },
  });
  if (response.status !== 200) throw new Error(`login returned ${response.status}`);
  return readString(response.body, "token");
}

async function request(
  method: "GET" | "POST",
  url: string,
  options: { token?: string; payload?: unknown } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = {};
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = (await app.inject({
    method,
    url,
    headers,
    payload: options.payload as never,
  })) as LightMyRequestResponse;
  return { status: response.statusCode, body: response.body.startsWith("event:") ? response.body : response.json() };
}

function readObject(body: unknown, key: string): Record<string, unknown> {
  if (typeof body !== "object" || body === null || !(key in body)) throw new Error(`response missing ${key}`);
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "object" || value === null) throw new Error(`response ${key} is not an object`);
  return value as Record<string, unknown>;
}

function readString(body: unknown, key: string): string {
  if (typeof body !== "object" || body === null || !(key in body)) throw new Error(`response missing ${key}`);
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`response ${key} is empty`);
  return value;
}
