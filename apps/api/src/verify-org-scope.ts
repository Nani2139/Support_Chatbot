import { eq } from "drizzle-orm";
import type { LightMyRequestResponse } from "fastify";
import { loadLocalEnv } from "./config/load-local-env.js";
import { buildApp } from "./app.js";

loadLocalEnv();
import { loadServerConfig } from "./config/server-config.js";
import { closeDb, getPool } from "./db/client.js";
import { customer, message } from "./db/schema/index.js";
import { withTenant } from "./db/with-tenant.js";
import { createEscalationTool } from "./tools/escalate.js";
import { createSupportTicketTool } from "./tools/support-ticket.js";

const SESSION_SECRET = "verify-scope-session-secret-32chars";
const PASSWORD = "scope-password";
const platformKey = process.env.PLATFORM_API_KEY?.trim() || "local-dev-platform-key";
if (platformKey.length < 16) throw new Error("PLATFORM_API_KEY is too short");

const config = loadServerConfig({
  ...process.env,
  LOG_LEVEL: "silent",
  SESSION_SECRET,
  DEMO_MODE: "true",
  PLATFORM_API_KEY: platformKey,
  DATABASE_URL: process.env.DATABASE_URL,
});
const app = await buildApp({
  config,
  checks: { postgres: async () => {}, redis: async () => {} },
});

try {
  await assertRole();
  const orgA = await ensureOrg("Scope A", "admin-a@scope.test");
  const orgB = await ensureOrg("Scope B", "admin-b@scope.test");
  if (orgA.id === orgB.id) throw new Error("scope orgs were not separate");
  const adminA = await login("scope-a", "admin-a@scope.test");
  const adminB = await login("scope-b", "admin-b@scope.test");

  const chatA = await openChat(orgA.id, orgA.widgetKey, "Where is the return policy for scope A?");
  const chatB = await openChat(orgB.id, orgB.widgetKey, "Where is the return policy for scope B?");
  await rememberEmail(orgA.id, chatA.customerId, "guest-a@scope.test");
  await rememberEmail(orgB.id, chatB.customerId, "guest-b@scope.test");

  const ticket = await openTicket(orgA.id, chatA.customerId, chatA.conversationId, "guest-a@scope.test");
  const escalationId = await openEscalation(orgB.id, chatB.conversationId);

  const ticketsA = await listed("tickets", adminA.token);
  const ticketsB = await listed("tickets", adminB.token);
  const escalationsA = await listed("escalations", adminA.token);
  const escalationsB = await listed("escalations", adminB.token);
  if (!ticketsA.some((row) => row.ticketNumber === ticket)) throw new Error("org A cannot see its ticket");
  if (ticketsB.some((row) => row.ticketNumber === ticket)) throw new Error("org B can see org A's ticket");
  if (!escalationsB.some((row) => row.id === escalationId)) throw new Error("org B cannot see its escalation");
  if (escalationsA.some((row) => row.id === escalationId)) throw new Error("org A can see org B's escalation");

  const threadsA = await listed("conversations", chatA.token);
  const threadsB = await listed("conversations", chatB.token);
  if (!threadsA.some((row) => row.id === chatA.conversationId)) throw new Error("org A customer cannot see its chat");
  if (threadsA.some((row) => row.id === chatB.conversationId)) throw new Error("org A customer can see org B's chat");
  if (!threadsB.some((row) => row.id === chatB.conversationId)) throw new Error("org B customer cannot see its chat");
  if (threadsB.some((row) => row.id === chatA.conversationId)) throw new Error("org B customer can see org A's chat");

  const foreignMessages = await request("GET", `/v1/conversations/${chatA.conversationId}/messages`, { token: chatB.token });
  if (foreignMessages.status !== 404) throw new Error(`cross-org chat read returned ${foreignMessages.status}`);
  const foreignEscalation = await request("GET", `/v1/escalations/${escalationId}`, { token: adminA.token });
  if (foreignEscalation.status !== 404) throw new Error(`cross-org escalation read returned ${foreignEscalation.status}`);

  const hidden = await getPool().query<{ tickets: string; escalations: string; conversations: string }>(
    `select
       (select count(*) from support_ticket where ticket_number = $1) as tickets,
       (select count(*) from escalation where id = $2::uuid) as escalations,
       (select count(*) from conversation where id = any($3::uuid[])) as conversations`,
    [ticket, escalationId, [chatA.conversationId, chatB.conversationId]],
  );
  const counts = hidden.rows[0];
  if (!counts || counts.tickets !== "0" || counts.escalations !== "0" || counts.conversations !== "0") {
    throw new Error(`support_app saw rows without a tenant: ${JSON.stringify(counts)}`);
  }

  console.log(`chat A ${chatA.conversationId} ticket ${ticket}`);
  console.log(`chat B ${chatB.conversationId} escalation ${escalationId}`);
  console.log("org scope: each organization sees only its own chat, ticket, and escalation");
  console.log("verify: PASS");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await app.close();
  await closeDb();
  process.exit(process.exitCode ?? 0);
}

async function assertRole(): Promise<void> {
  const result = await getPool().query<{ current_user: string; rolsuper: boolean; rolbypassrls: boolean }>(
    "select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user",
  );
  const role = result.rows[0];
  if (!role || role.rolsuper || role.rolbypassrls) {
    throw new Error(`database role ${role?.current_user ?? "unknown"} can bypass row-level security`);
  }
  console.log(`role: ${role.current_user} superuser=${role.rolsuper} bypassrls=${role.rolbypassrls}`);
}

async function openChat(orgId: string, widgetKey: string, content: string): Promise<{ token: string; customerId: string; conversationId: string }> {
  const session = await request("POST", "/v1/chat/session", { payload: { widgetKey } });
  if (session.status !== 200) throw new Error(`chat session returned ${session.status}`);
  const token = readString(session.body, "token");
  const customerId = readString(readRecord(session.body, "customer"), "id");
  const opened = await request("POST", "/v1/conversations", { token });
  if (opened.status !== 201) throw new Error(`conversation returned ${opened.status}`);
  const conversationId = readString(opened.body, "id");
  await withTenant(orgId, (tx) =>
    tx.insert(message).values({
      orgId,
      conversationId,
      seq: 1,
      clientMessageId: crypto.randomUUID(),
      role: "user",
      content,
    }),
  );
  const thread = await request("GET", `/v1/conversations/${conversationId}/messages`, { token });
  if (thread.status !== 200) throw new Error(`message read returned ${thread.status}`);
  const messages = readArray(thread.body, "messages");
  if (!messages.some((row) => row.content === content)) throw new Error("chat did not store the customer message");
  return { token, customerId, conversationId };
}

async function rememberEmail(orgId: string, customerId: string, email: string): Promise<void> {
  await withTenant(orgId, (tx) =>
    tx.update(customer).set({ email }).where(eq(customer.id, customerId)),
  );
}

async function openTicket(orgId: string, customerId: string, conversationId: string, email: string): Promise<string> {
  const raw = await createSupportTicketTool({ orgId, customerId, conversationId }).execute(JSON.stringify({
    category: "account",
    summary: "Need help with the account",
    order_number: "",
    email,
  }));
  const parsed = JSON.parse(raw) as { ok?: boolean; ticket_number?: string };
  if (!parsed.ok || !parsed.ticket_number) throw new Error(`ticket was not created: ${raw}`);
  return parsed.ticket_number;
}

async function openEscalation(orgId: string, conversationId: string): Promise<string> {
  const raw = await createEscalationTool({ orgId, conversationId }).execute(JSON.stringify({
    reason: "Customer asked for a person",
    priority: "normal",
    summary: "Hand this chat to support",
  }));
  const parsed = JSON.parse(raw) as { ok?: boolean; id?: string };
  if (!parsed.ok || !parsed.id) throw new Error(`escalation was not created: ${raw}`);
  return parsed.id;
}

async function ensureOrg(name: string, email: string): Promise<{ id: string; widgetKey: string }> {
  const created = await request("POST", "/v1/orgs", {
    headers: { "x-platform-key": platformKey },
    payload: { name, adminEmail: email, adminPassword: PASSWORD },
  });
  if (created.status !== 201 && created.status !== 409) {
    throw new Error(`create ${name} returned ${created.status} ${JSON.stringify(created.body)}`);
  }
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");
  const { org } = await import("./db/schema/index.js");
  const { getDb } = await import("./db/client.js");
  const rows = await getDb().select({ id: org.id, widgetKey: org.widgetKey }).from(org).where(eq(org.slug, slug)).limit(1);
  const row = rows[0];
  if (!row) throw new Error(`organization missing after create: ${slug}`);
  return row;
}

async function login(orgSlug: string, email: string): Promise<{ token: string }> {
  const response = await request("POST", "/v1/auth/login", {
    payload: { orgSlug, email, password: PASSWORD },
  });
  if (response.status !== 200) throw new Error(`login ${email} returned ${response.status}`);
  return { token: readString(response.body, "token") };
}

async function listed(kind: "tickets" | "escalations" | "conversations", token: string): Promise<Record<string, unknown>[]> {
  const response = await request("GET", `/v1/${kind}`, { token });
  if (response.status !== 200) throw new Error(`list ${kind} returned ${response.status}`);
  return readArray(response.body, kind);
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
  try {
    return { status: response.statusCode, body: JSON.parse(text) };
  } catch {
    return { status: response.statusCode, body: text };
  }
}

function readString(body: unknown, key: string): string {
  const value = readRecord(body, key);
  if (typeof value !== "string" || value.length === 0) throw new Error(`missing ${key}`);
  return value;
}

function readRecord(body: unknown, key: string): unknown {
  if (!body || typeof body !== "object" || !(key in body)) throw new Error(`missing ${key}`);
  return (body as Record<string, unknown>)[key];
}

function readArray(body: unknown, key: string): Record<string, unknown>[] {
  const value = readRecord(body, key);
  if (!Array.isArray(value)) throw new Error(`${key} was not a list`);
  return value.filter((row): row is Record<string, unknown> => Boolean(row) && typeof row === "object");
}
