import { and, eq, isNull, sql } from "drizzle-orm";
import { customer, customerOrder, orgCounter, supportTicket } from "../db/schema/index.js";
import { isUniqueViolation } from "../db/pg-error.js";
import { withTenant, type TenantTransaction } from "../db/with-tenant.js";
import type { Tool } from "./tool.js";

export const CREATE_SUPPORT_TICKET = "create_support_ticket";

export function createSupportTicketTool(scope: {
  orgId: string;
  customerId: string;
  conversationId: string;
}): Tool {
  return {
    definition: {
      name: CREATE_SUPPORT_TICKET,
      description:
        "Open a support ticket for this conversation. Call this whenever the customer asks for a ticket, including a repeat request. Quote ticket_number exactly. If alreadyExists is true, the ticket is already open: do not say it was created. Guests must provide an email.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          category: { type: "string", description: "Short category such as order, return, or product." },
          summary: { type: "string", description: "What the customer needs help with." },
          order_number: { type: "string", description: "Order number, or an empty string if none." },
          email: { type: "string", description: "Guest email, or an empty string if the customer is already identified." },
        },
        required: ["category", "summary", "order_number", "email"],
      },
    },
    async execute(argumentsJson: string): Promise<string> {
      const args = readArgs(argumentsJson);
      if (!args) return JSON.stringify({ ok: false, code: "INVALID_ARGUMENTS", retryable: true });
      const profile = await customerProfile(scope.orgId, scope.customerId);
      if (!profile) return JSON.stringify({ ok: false, code: "CUSTOMER_NOT_IDENTIFIED", retryable: false });
      const requesterEmail = args.email || profile.email;
      if (profile.guest && !requesterEmail) {
        return JSON.stringify({ ok: false, code: "EMAIL_REQUIRED", retryable: true });
      }
      const orderId = args.orderNumber
        ? await orderIdForCustomer(scope.orgId, scope.customerId, args.orderNumber)
        : null;
      if (args.orderNumber && !orderId) {
        return JSON.stringify({ ok: false, code: "ORDER_NOT_FOUND", retryable: false });
      }
      return openTicket({ ...scope, category: args.category, summary: args.summary, orderId, requesterEmail });
    },
  };
}

async function openTicket(input: {
  orgId: string;
  conversationId: string;
  category: string;
  summary: string;
  orderId: string | null;
  requesterEmail: string | null;
}): Promise<string> {
  try {
    const inserted = await withTenant(input.orgId, async (tx) => {
      const ticketNumber = await nextTicketNumber(tx, input.orgId);
      return tx
        .insert(supportTicket)
        .values({
          orgId: input.orgId,
          conversationId: input.conversationId,
          ticketNumber,
          category: input.category,
          summary: input.summary,
          orderId: input.orderId,
          status: "open",
          requesterEmail: input.requesterEmail,
        })
        .returning({ ticketNumber: supportTicket.ticketNumber });
    });
    const created = inserted[0];
    if (!created) throw new Error("ticket insert returned no row");
    return ticketResult(created.ticketNumber, input.category, false);
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const existing = await findOpenTicket(input.orgId, input.conversationId, input.category, input.orderId);
    if (!existing) throw error;
    return ticketResult(existing, input.category, true);
  }
}

function ticketResult(ticketNumber: string, category: string, alreadyExists: boolean): string {
  return JSON.stringify({
    ok: true,
    ticket_number: ticketNumber,
    category,
    status: "open",
    alreadyExists,
  });
}

async function nextTicketNumber(tx: TenantTransaction, orgId: string): Promise<string> {
  const rows = await tx
    .insert(orgCounter)
    .values({ orgId, name: "ticket", value: 1 })
    .onConflictDoUpdate({
      target: [orgCounter.orgId, orgCounter.name],
      set: { value: sql`${orgCounter.value} + 1` },
    })
    .returning({ value: orgCounter.value });
  const value = rows[0]?.value;
  if (!value || value < 1) throw new Error("ticket counter returned no value");
  return `TCK-${String(value).padStart(6, "0")}`;
}

async function findOpenTicket(
  orgId: string,
  conversationId: string,
  category: string,
  orderId: string | null,
): Promise<string | null> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ ticketNumber: supportTicket.ticketNumber })
      .from(supportTicket)
      .where(
        and(
          eq(supportTicket.conversationId, conversationId),
          eq(supportTicket.category, category),
          eq(supportTicket.status, "open"),
          orderId ? eq(supportTicket.orderId, orderId) : isNull(supportTicket.orderId),
        ),
      ),
  );
  return rows[0]?.ticketNumber ?? null;
}

async function customerProfile(
  orgId: string,
  customerId: string,
): Promise<{ guest: boolean; email: string | null } | null> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ guest: customer.guest, email: customer.email })
      .from(customer)
      .where(eq(customer.id, customerId)),
  );
  return rows[0] ?? null;
}

async function orderIdForCustomer(orgId: string, customerId: string, orderNumber: string): Promise<string | null> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ id: customerOrder.id })
      .from(customerOrder)
      .where(and(
        eq(customerOrder.customerId, customerId),
        sql`lower(${customerOrder.orderNumber}) = lower(${orderNumber})`,
      )),
  );
  return rows[0]?.id ?? null;
}

function readArgs(argumentsJson: string): { category: string; summary: string; orderNumber: string; email: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const category = typeof record.category === "string" ? record.category.trim() : "";
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  if (!category || category.length > 80 || !summary || summary.length > 500) return null;
  const orderNumber = typeof record.order_number === "string" ? record.order_number.trim() : "";
  const email = typeof record.email === "string" ? record.email.trim().toLowerCase() : "";
  return { category, summary, orderNumber, email };
}
