import { and, eq } from "drizzle-orm";
import { conversation, customer, customerOrder, escalation, message, supportTicket } from "./schema/index.js";
import type { TenantTransaction } from "./with-tenant.js";

export type ActivityOrderStatus = "placed" | "processing" | "shipped" | "delivered" | "cancelled" | "returned";
export type ActivityTicketStatus = "open" | "closed";
export type ActivityConversationStatus = "open" | "escalated" | "closed";

export interface ActivityOrder {
  number: string;
  status: ActivityOrderStatus;
  daysAgo: number;
}

export interface ActivityTicket {
  number: string;
  category: string;
  status: ActivityTicketStatus;
  orderNumber?: string;
}

export interface ActivityMessage {
  role: "user" | "assistant";
  content: string;
}

export interface ActivityEscalation {
  reason: string;
  summary: string;
  priority: "high";
}

export interface ActivityCustomer {
  email: string;
  name: string;
  orders: ActivityOrder[];
  tickets: ActivityTicket[];
  conversationStatus: ActivityConversationStatus;
  summary: string;
  messages: ActivityMessage[];
  escalation?: ActivityEscalation;
}

interface Counts {
  inserted: number;
  existing: number;
}

export async function seedActivity(
  tx: TenantTransaction,
  orgId: string,
  people: readonly ActivityCustomer[],
  markerPrefix: string,
): Promise<string[]> {
  const lines: string[] = [];
  for (const person of people) {
    const customerId = await requireCustomer(tx, orgId, person.email);
    const orders = emptyCounts();
    const tickets = emptyCounts();
    const conversations = emptyCounts();
    const orderIds = new Map<string, string>();

    for (const item of person.orders) {
      const saved = await ensureOrder(tx, orgId, customerId, item);
      orderIds.set(item.number, saved.id);
      add(orders, saved.inserted);
    }

    const thread = await ensureConversation(tx, orgId, customerId, person, markerPrefix);
    add(conversations, thread.inserted);

    for (const item of person.tickets) {
      const orderId = item.orderNumber ? orderIds.get(item.orderNumber) : undefined;
      if (item.orderNumber && !orderId) {
        throw new Error(`Order not found for ticket ${item.number}: ${item.orderNumber}`);
      }
      const saved = await ensureTicket(tx, orgId, person.email, thread.id, item, orderId ?? null, person.summary);
      add(tickets, saved.inserted);
    }

    if (person.escalation) {
      await ensureEscalation(tx, orgId, thread.id, person.escalation);
    }

    lines.push(
      `${person.name}  orders inserted=${orders.inserted} existing=${orders.existing}  tickets inserted=${tickets.inserted} existing=${tickets.existing}  conversations inserted=${conversations.inserted} existing=${conversations.existing}`,
    );
  }
  return lines;
}

async function requireCustomer(tx: TenantTransaction, orgId: string, email: string): Promise<string> {
  const rows = await tx
    .select({ id: customer.id })
    .from(customer)
    .where(and(eq(customer.orgId, orgId), eq(customer.email, email), eq(customer.guest, false)))
    .limit(1);
  const row = rows[0];
  if (!row) throw new Error(`Customer not found: ${email}`);
  return row.id;
}

async function ensureOrder(
  tx: TenantTransaction,
  orgId: string,
  customerId: string,
  item: ActivityOrder,
): Promise<{ id: string; inserted: boolean }> {
  const existing = await tx
    .select({ id: customerOrder.id, customerId: customerOrder.customerId })
    .from(customerOrder)
    .where(and(eq(customerOrder.orgId, orgId), eq(customerOrder.orderNumber, item.number)))
    .limit(1);
  const row = existing[0];
  if (row) {
    if (row.customerId !== customerId) {
      throw new Error(`Order ${item.number} already belongs to a different customer`);
    }
    return { id: row.id, inserted: false };
  }
  const inserted = await tx
    .insert(customerOrder)
    .values({
      orgId,
      customerId,
      orderNumber: item.number,
      status: item.status,
      createdAt: daysAgo(item.daysAgo),
    })
    .returning({ id: customerOrder.id });
  const created = inserted[0];
  if (!created) throw new Error(`Order was not inserted: ${item.number}`);
  return { id: created.id, inserted: true };
}

async function ensureConversation(
  tx: TenantTransaction,
  orgId: string,
  customerId: string,
  person: ActivityCustomer,
  markerPrefix: string,
): Promise<{ id: string; inserted: boolean }> {
  const marker = clientMessageId(markerPrefix, person.email, 1);
  const existing = await tx
    .select({ id: conversation.id })
    .from(message)
    .innerJoin(conversation, eq(message.conversationId, conversation.id))
    .where(
      and(
        eq(conversation.orgId, orgId),
        eq(conversation.customerId, customerId),
        eq(message.clientMessageId, marker),
      ),
    )
    .limit(1);
  const found = existing[0];
  if (found) {
    await ensureMessages(tx, orgId, found.id, person, markerPrefix);
    return { id: found.id, inserted: false };
  }

  const inserted = await tx
    .insert(conversation)
    .values({
      orgId,
      customerId,
      status: person.conversationStatus,
      summary: person.summary,
      summaryUntilSeq: person.messages.length,
    })
    .returning({ id: conversation.id });
  const created = inserted[0];
  if (!created) throw new Error(`Conversation was not inserted: ${person.email}`);
  await ensureMessages(tx, orgId, created.id, person, markerPrefix);
  return { id: created.id, inserted: true };
}

async function ensureMessages(
  tx: TenantTransaction,
  orgId: string,
  conversationId: string,
  person: ActivityCustomer,
  markerPrefix: string,
): Promise<void> {
  for (const [index, item] of person.messages.entries()) {
    const clientId = clientMessageId(markerPrefix, person.email, index + 1);
    const existing = await tx
      .select({ id: message.id })
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.clientMessageId, clientId)))
      .limit(1);
    if (existing[0]) continue;
    await tx.insert(message).values({
      orgId,
      conversationId,
      seq: index + 1,
      clientMessageId: clientId,
      role: item.role,
      content: item.content,
    });
  }
}

async function ensureTicket(
  tx: TenantTransaction,
  orgId: string,
  email: string,
  conversationId: string,
  item: ActivityTicket,
  orderId: string | null,
  summary: string,
): Promise<{ inserted: boolean }> {
  const existing = await tx
    .select({ id: supportTicket.id, summary: supportTicket.summary })
    .from(supportTicket)
    .where(and(eq(supportTicket.orgId, orgId), eq(supportTicket.ticketNumber, item.number)))
    .limit(1);
  const found = existing[0];
  if (found) {
    if (found.summary.trim() === "" && summary.trim() !== "") {
      await tx.update(supportTicket).set({ summary }).where(eq(supportTicket.id, found.id));
    }
    return { inserted: false };
  }
  await tx.insert(supportTicket).values({
    orgId,
    conversationId,
    ticketNumber: item.number,
    category: item.category,
    orderId,
    status: item.status,
    requesterEmail: email,
    summary,
  });
  return { inserted: true };
}

async function ensureEscalation(
  tx: TenantTransaction,
  orgId: string,
  conversationId: string,
  item: ActivityEscalation,
): Promise<void> {
  const existing = await tx
    .select({ id: escalation.id })
    .from(escalation)
    .where(
      and(
        eq(escalation.orgId, orgId),
        eq(escalation.conversationId, conversationId),
        eq(escalation.status, "open"),
      ),
    )
    .limit(1);
  if (existing[0]) return;
  await tx.insert(escalation).values({
    orgId,
    conversationId,
    reason: item.reason,
    priority: item.priority,
    summary: item.summary,
    status: "open",
  });
}

function clientMessageId(markerPrefix: string, email: string, seq: number): string {
  return `${markerPrefix}:${email}:${seq}`;
}

function daysAgo(days: number): Date {
  const date = new Date();
  date.setDate(date.getDate() - days);
  return date;
}

function emptyCounts(): Counts {
  return { inserted: 0, existing: 0 };
}

function add(counts: Counts, inserted: boolean): void {
  if (inserted) counts.inserted += 1;
  else counts.existing += 1;
}
