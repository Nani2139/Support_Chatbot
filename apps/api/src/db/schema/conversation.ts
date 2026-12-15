import { sql } from "drizzle-orm";
import {
  bigint,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAtColumn, idColumn } from "./columns.js";
import { orgIdColumn } from "./identity.js";
import { customer, customerOrder } from "./commerce.js";
import { tenantIsolationPolicy } from "./tenant.js";

const OPEN_TICKET_ORDER = sql.raw("'00000000-0000-0000-0000-000000000000'::uuid");

export interface StoredCitation {
  label: string;
  documentName: string;
  pageNumber: number | null;
  snippet: string;
}

export interface StoredActivity {
  tools: { name: string; detail: string }[];
  orders: { orderNumber: string; status: string }[];
}

export const conversation = pgTable(
  "conversation",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id, { onDelete: "cascade" }),
    status: text("status").notNull().default("open"),
    summary: text("summary"),
    summaryUntilSeq: integer("summary_until_seq").notNull().default(0),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index("conversation_org_id").on(table.orgId),
    check(
      "conversation_status",
      sql`${table.status} in ('open', 'escalated', 'closed')`,
    ),
    check("conversation_summary_until_seq", sql`${table.summaryUntilSeq} >= 0`),
    tenantIsolationPolicy("conversation"),
  ],
).enableRLS();

export const message = pgTable(
  "message",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    clientMessageId: text("client_message_id").notNull(),
    role: text("role").notNull(),
    content: text("content").notNull(),
    citations: jsonb("citations").$type<StoredCitation[]>().notNull().default(sql`'[]'::jsonb`),
    activity: jsonb("activity").$type<StoredActivity>().notNull().default(sql`'{"tools":[],"orders":[]}'::jsonb`),
    promptVersion: text("prompt_version"),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index("message_org_id").on(table.orgId),
    uniqueIndex("message_conversation_seq").on(table.conversationId, table.seq),
    uniqueIndex("message_conversation_client").on(table.conversationId, table.clientMessageId),
    check("message_seq", sql`${table.seq} >= 1`),
    check("message_role", sql`${table.role} in ('user', 'assistant', 'system', 'human-agent')`),
    tenantIsolationPolicy("message"),
  ],
).enableRLS();

export const supportTicket = pgTable(
  "support_ticket",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    ticketNumber: text("ticket_number").notNull(),
    category: text("category").notNull(),
    summary: text("summary").notNull().default(""),
    orderId: uuid("order_id").references(() => customerOrder.id, { onDelete: "set null" }),
    status: text("status").notNull().default("open"),
    requesterEmail: text("requester_email"),
    createdAt: createdAtColumn(),
  },
  (table) => [
    uniqueIndex("support_ticket_org_number").on(table.orgId, table.ticketNumber),
    uniqueIndex("support_ticket_open_key")
      .on(
        table.orgId,
        table.conversationId,
        table.category,
        sql`coalesce(${table.orderId}, ${OPEN_TICKET_ORDER})`,
      )
      .where(sql`${table.status} = 'open'`),
    check("support_ticket_status", sql`${table.status} in ('open', 'closed')`),
    tenantIsolationPolicy("support_ticket"),
  ],
).enableRLS();

export const escalation = pgTable(
  "escalation",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    conversationId: uuid("conversation_id")
      .notNull()
      .references(() => conversation.id, { onDelete: "cascade" }),
    reason: text("reason").notNull(),
    priority: text("priority").notNull(),
    summary: text("summary").notNull(),
    status: text("status").notNull().default("open"),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index("escalation_org_id").on(table.orgId),
    uniqueIndex("escalation_one_open")
      .on(table.conversationId)
      .where(sql`${table.status} = 'open'`),
    check("escalation_status", sql`${table.status} in ('open', 'closed')`),
    check("escalation_priority", sql`${table.priority} in ('low', 'normal', 'high')`),
    tenantIsolationPolicy("escalation"),
  ],
).enableRLS();

export const orgCounter = pgTable(
  "org_counter",
  {
    orgId: orgIdColumn(),
    name: text("name").notNull(),
    value: bigint("value", { mode: "number" }).notNull().default(0),
  },
  (table) => [
    primaryKey({ columns: [table.orgId, table.name] }),
    tenantIsolationPolicy("org_counter"),
  ],
).enableRLS();

export const llmUsage = pgTable(
  "llm_usage",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    conversationId: uuid("conversation_id").references(() => conversation.id, {
      onDelete: "set null",
    }),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    inputTokens: integer("input_tokens").notNull(),
    outputTokens: integer("output_tokens").notNull(),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index("llm_usage_org_id").on(table.orgId),
    check("llm_usage_input_tokens", sql`${table.inputTokens} >= 0`),
    check("llm_usage_output_tokens", sql`${table.outputTokens} >= 0`),
    tenantIsolationPolicy("llm_usage"),
  ],
).enableRLS();
