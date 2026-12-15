import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { hashPassword } from "./auth/password.js";
import { buildApp } from "./app.js";
import { ESCALATED_REPLY, GUEST_EMAIL_REPLY, HANDOFF_REPLY } from "./chat/send-message.js";
import { loadServerConfig } from "./config/server-config.js";
import { closeDb, getDb } from "./db/client.js";
import { org, orgUser } from "./db/schema/index.js";
import { isUniqueViolation } from "./db/pg-error.js";
import { closeConversationLock } from "./infra/conversation-lock.js";
import { RETURNED_TO_ASSISTANT } from "./http/routes/support.js";

const SESSION_SECRET = "verify-handover-session-secret-32";
const PASSWORD = "handover-password";
const redisUrl = process.env.REDIS_URL?.trim();
const platformKey = process.env.PLATFORM_API_KEY?.trim();
if (!redisUrl) throw new Error("REDIS_URL is not set");
if (!platformKey || platformKey.length < 16) throw new Error("PLATFORM_API_KEY is not set");

const config = loadServerConfig({
  ...process.env,
  LOG_LEVEL: "silent",
  SESSION_SECRET,
  DEMO_MODE: "true",
  REDIS_URL: redisUrl,
  PLATFORM_API_KEY: platformKey,
});
const app = await buildApp({
  config,
  checks: { postgres: async () => {}, redis: async () => {} },
});

try {
  const orgA = await ensureOrg("Handover A", "admin-a@handover.test");
  const orgB = await ensureOrg("Handover B", "admin-b@handover.test");
  if (orgA.id === orgB.id) throw new Error("handover orgs were not separate");
  const adminA = await login("handover-a", "admin-a@handover.test");
  const adminB = await login("handover-b", "admin-b@handover.test");
  await ensureMember(orgA.id, "member-a@handover.test");
  const memberA = await login("handover-a", "member-a@handover.test");

  const guest = await request("POST", "/v1/chat/session", { payload: { widgetKey: orgA.widgetKey } });
  if (guest.status !== 200) throw new Error(`guest session returned ${guest.status}`);
  const guestToken = readString(guest.body, "token");
  const opened = await request("POST", "/v1/conversations", { token: guestToken });
  if (opened.status !== 201) throw new Error(`conversation returned ${opened.status}`);
  const conversationId = readString(opened.body, "id");

  const asked = await chat(guestToken, conversationId, "I want to talk to a person.");
  if (doneAnswer(asked) !== GUEST_EMAIL_REPLY) throw new Error(`guest handoff asked ${doneAnswer(asked)}`);
  if (eventsNamed(asked, "tool_start").length !== 0) throw new Error("email request called a tool");
  const before = await request("GET", "/v1/escalations", { token: adminA.token });
  const early = readList(before.body, "escalations").filter((row) => row.conversationId === conversationId);
  if (early.length !== 0) throw new Error("handoff started before an email");
  console.log("guest email required: PASS");

  const handed = await chat(guestToken, conversationId, "Please use guest-handover@example.com");
  if (doneAnswer(handed) !== HANDOFF_REPLY) throw new Error(`handoff reply was ${doneAnswer(handed)}`);
  const waiting = await request("GET", "/v1/escalations", { token: adminA.token });
  const mine = readList(waiting.body, "escalations").filter((row) => row.conversationId === conversationId && row.status === "open");
  const escalation = mine[0];
  if (!escalation) throw new Error("handoff did not create an escalation");
  if (escalation.customerName !== "Guest") throw new Error(`customer name was ${String(escalation.customerName)}`);
  if (escalation.customerEmail !== "guest-handover@example.com") throw new Error(`email was ${String(escalation.customerEmail)}`);
  if (typeof escalation.createdAt !== "string" || typeof escalation.reason !== "string" || typeof escalation.priority !== "string") {
    throw new Error("escalation list is missing waiting fields");
  }
  console.log("guest handover: PASS");

  const groq = process.env.GROQ_API_KEY;
  const gemini = process.env.GEMINI_API_KEY;
  process.env.GROQ_API_KEY = "invalid-not-a-real-key";
  process.env.GEMINI_API_KEY = "invalid-not-a-real-key";
  let followup: SseEvent[];
  try {
    followup = await chat(guestToken, conversationId, "Is anyone there?");
  } finally {
    if (groq === undefined) delete process.env.GROQ_API_KEY;
    else process.env.GROQ_API_KEY = groq;
    if (gemini === undefined) delete process.env.GEMINI_API_KEY;
    else process.env.GEMINI_API_KEY = gemini;
  }
  if (eventsNamed(followup, "error").length !== 0) throw new Error(`escalated turn called the model: ${JSON.stringify(followup)}`);
  if (eventsNamed(followup, "tool_start").length !== 0) throw new Error("escalated turn called a tool");
  if (doneAnswer(followup) !== ESCALATED_REPLY) throw new Error(`escalated reply was ${doneAnswer(followup)}`);
  console.log("escalated turn skips the model: PASS");

  const detail = await request("GET", `/v1/escalations/${escalation.id}`, { token: adminA.token });
  if (detail.status !== 200) throw new Error(`detail returned ${detail.status}`);
  const transcript = readList(detail.body, "messages");
  if (transcript.length < 2) throw new Error("detail transcript is empty");

  const reply = await request("POST", `/v1/escalations/${escalation.id}/reply`, {
    token: adminA.token,
    payload: { content: "We are looking at this now." },
  });
  if (reply.status !== 200 || readString(reply.body, "role") !== "human-agent") {
    throw new Error(`admin reply returned ${reply.status} ${JSON.stringify(reply.body)}`);
  }
  const seen = await request("GET", `/v1/conversations/${conversationId}/messages`, { token: guestToken });
  const messages = readList(seen.body, "messages");
  const human = messages.find((row) => row.role === "human-agent");
  if (human?.content !== "We are looking at this now.") throw new Error("customer transcript missed the support reply");
  console.log("support reply: PASS");

  const memberReply = await request("POST", `/v1/escalations/${escalation.id}/reply`, {
    token: memberA.token,
    payload: { content: "A member should not send this." },
  });
  if (memberReply.status !== 403) throw new Error(`member reply returned ${memberReply.status}`);
  const memberResolve = await request("POST", `/v1/escalations/${escalation.id}/resolve`, { token: memberA.token });
  if (memberResolve.status !== 403) throw new Error(`member resolve returned ${memberResolve.status}`);
  console.log("member reply and resolve: 403");

  const otherReply = await request("POST", `/v1/escalations/${escalation.id}/reply`, {
    token: adminB.token,
    payload: { content: "Another org should not see this." },
  });
  if (otherReply.status !== 404) throw new Error(`cross-org reply returned ${otherReply.status}`);
  const otherResolve = await request("POST", `/v1/escalations/${escalation.id}/resolve`, { token: adminB.token });
  if (otherResolve.status !== 404) throw new Error(`cross-org resolve returned ${otherResolve.status}`);
  const otherRead = await request("GET", `/v1/escalations/${escalation.id}`, { token: adminB.token });
  if (otherRead.status !== 404) throw new Error(`cross-org read returned ${otherRead.status}`);
  console.log("other org: 404");

  const resolved = await request("POST", `/v1/escalations/${escalation.id}/resolve`, { token: adminA.token });
  if (resolved.status !== 200) throw new Error(`resolve returned ${resolved.status}`);
  const after = await request("GET", `/v1/conversations/${conversationId}/messages`, { token: guestToken });
  if (readString(after.body, "status") !== "open") throw new Error("resolved conversation stayed escalated");
  const note = readList(after.body, "messages").find((row) => row.role === "system");
  if (note?.content !== RETURNED_TO_ASSISTANT) throw new Error("resolve did not add the system message");
  console.log("resolve: PASS");
  console.log("verify:handover passed");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await app.close();
  await closeConversationLock();
  await closeDb();
  process.exit(process.exitCode ?? 0);
}

async function ensureOrg(name: string, email: string): Promise<{ id: string; widgetKey: string }> {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const created = await request("POST", "/v1/orgs", {
    headers: { "x-platform-key": platformKey ?? "" },
    payload: { name, adminEmail: email, adminPassword: PASSWORD },
  });
  if (created.status !== 201 && created.status !== 409) {
    throw new Error(`create ${name} returned ${created.status} ${JSON.stringify(created.body)}`);
  }
  const rows = await getDb().select({ id: org.id, widgetKey: org.widgetKey }).from(org).where(eq(org.slug, slug)).limit(1);
  const row = rows[0];
  if (!row) throw new Error(`organization missing after create: ${slug}`);
  return row;
}

async function ensureMember(orgId: string, email: string): Promise<void> {
  try {
    await getDb().insert(orgUser).values({
      orgId,
      email,
      passwordHash: await hashPassword(PASSWORD),
      role: "member",
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
}

async function login(orgSlug: string, email: string): Promise<{ token: string }> {
  const response = await request("POST", "/v1/auth/login", {
    payload: { orgSlug, email, password: PASSWORD },
  });
  if (response.status !== 200) throw new Error(`login ${email} returned ${response.status} ${JSON.stringify(response.body)}`);
  return { token: readString(response.body, "token") };
}

async function chat(token: string, conversationId: string, content: string): Promise<SseEvent[]> {
  const response = await request("POST", `/v1/conversations/${conversationId}/messages`, {
    token,
    payload: { clientMessageId: crypto.randomUUID(), content },
  });
  if (response.status !== 200) throw new Error(`chat returned ${response.status} ${JSON.stringify(response.body)}`);
  return parseSse(String(response.body));
}

async function request(
  method: "GET" | "POST",
  url: string,
  options: { token?: string; payload?: Record<string, unknown>; headers?: Record<string, string> } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = (await app.inject({
    method,
    url,
    headers,
    payload: options.payload as never,
  })) as LightMyRequestResponse;
  const text = response.body;
  if (text.startsWith("event:")) return { status: response.statusCode, body: text };
  return { status: response.statusCode, body: safeJson(text) };
}

function safeJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return text;
  }
}

function readList(body: unknown, key: string): Record<string, unknown>[] {
  if (typeof body !== "object" || body === null || !(key in body)) throw new Error(`response missing ${key}`);
  const value = (body as Record<string, unknown>)[key];
  if (!Array.isArray(value)) throw new Error(`response ${key} is not a list`);
  return value.filter((item): item is Record<string, unknown> => typeof item === "object" && item !== null);
}

function readString(body: unknown, key: string): string {
  if (typeof body !== "object" || body === null || !(key in body)) throw new Error(`response missing ${key}`);
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "string") throw new Error(`response ${key} is not a string`);
  return value;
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

function eventsNamed(events: SseEvent[], name: string): SseEvent[] {
  return events.filter((event) => event.event === name);
}

function doneAnswer(events: SseEvent[]): string {
  const done = events.find((event) => event.event === "done");
  if (!done?.data || typeof done.data !== "object" || !("answer" in done.data)) throw new Error("missing done event");
  const answer = (done.data as { answer: unknown }).answer;
  if (typeof answer !== "string") throw new Error("done answer is empty");
  return answer;
}
