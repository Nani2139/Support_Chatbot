import { randomUUID } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin, requireStaff, staffPrincipal } from "../../auth/access.js";
import type { ServerConfig } from "../../config/server-config.js";
import { conversation, customer, customerOrder, escalation, message, supportTicket } from "../../db/schema/index.js";
import { withTenant, type TenantTransaction } from "../../db/with-tenant.js";
import { HttpError } from "../http-error.js";
import { jsonSchema } from "../json-schema.js";
import { parseInput } from "../parse-body.js";

const escalationParams = z.object({ escalationId: z.uuid() });
const replyRequest = z.object({ content: z.string().trim().min(1).max(4000) });

export const RETURNED_TO_ASSISTANT = "A support agent returned this conversation to the assistant.";

export function registerSupportRoutes(app: FastifyInstance, config: ServerConfig): void {
  app.get(
    "/v1/tickets",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["support"],
        summary: "List support tickets for the caller's organization.",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const tickets = await withTenant(principal.orgId, (tx) =>
        tx
          .select({
            id: supportTicket.id,
            ticketNumber: supportTicket.ticketNumber,
            conversationId: supportTicket.conversationId,
            category: supportTicket.category,
            summary: supportTicket.summary,
            status: supportTicket.status,
            requesterEmail: supportTicket.requesterEmail,
            orderNumber: customerOrder.orderNumber,
          })
          .from(supportTicket)
          .leftJoin(customerOrder, eq(supportTicket.orderId, customerOrder.id))
          .orderBy(desc(supportTicket.createdAt)),
      );
      return { tickets };
    },
  );

  app.get(
    "/v1/escalations",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["support"],
        summary: "List escalations for the caller's organization.",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const escalations = await withTenant(principal.orgId, (tx) =>
        tx
          .select({
            id: escalation.id,
            conversationId: escalation.conversationId,
            reason: escalation.reason,
            priority: escalation.priority,
            summary: escalation.summary,
            status: escalation.status,
            createdAt: escalation.createdAt,
            customerName: customer.name,
            customerEmail: customer.email,
            guest: customer.guest,
          })
          .from(escalation)
          .innerJoin(conversation, eq(escalation.conversationId, conversation.id))
          .innerJoin(customer, eq(conversation.customerId, customer.id))
          .orderBy(desc(escalation.createdAt)),
      );
      return {
        escalations: escalations.map((row) => ({
          id: row.id,
          conversationId: row.conversationId,
          reason: row.reason,
          priority: row.priority,
          summary: row.summary,
          status: row.status,
          createdAt: row.createdAt.toISOString(),
          customerName: row.guest ? "Guest" : row.customerName,
          customerEmail: row.customerEmail,
        })),
      };
    },
  );

  app.get(
    "/v1/escalations/:escalationId",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["support"],
        summary: "Read one escalation and its conversation.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(escalationParams),
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const params = parseInput(escalationParams, request.params);
      const detail = await withTenant(principal.orgId, async (tx) => {
        const rows = await tx
          .select({
            id: escalation.id,
            conversationId: escalation.conversationId,
            reason: escalation.reason,
            priority: escalation.priority,
            summary: escalation.summary,
            status: escalation.status,
            createdAt: escalation.createdAt,
            customerName: customer.name,
            customerEmail: customer.email,
            guest: customer.guest,
          })
          .from(escalation)
          .innerJoin(conversation, eq(escalation.conversationId, conversation.id))
          .innerJoin(customer, eq(conversation.customerId, customer.id))
          .where(eq(escalation.id, params.escalationId));
        const row = rows[0];
        if (!row) return null;
        const transcript = await tx
          .select({ seq: message.seq, role: message.role, content: message.content, createdAt: message.createdAt })
          .from(message)
          .where(eq(message.conversationId, row.conversationId))
          .orderBy(message.seq);
        return { row, transcript };
      });
      if (!detail) throw new HttpError(404, "Escalation not found");
      const row = detail.row;
      return {
        id: row.id,
        conversationId: row.conversationId,
        reason: row.reason,
        priority: row.priority,
        summary: row.summary,
        status: row.status,
        createdAt: row.createdAt.toISOString(),
        customerName: row.guest ? "Guest" : row.customerName,
        customerEmail: row.customerEmail,
        messages: detail.transcript.map((item) => ({
          seq: item.seq,
          role: item.role,
          content: item.content,
          createdAt: item.createdAt.toISOString(),
        })),
      };
    },
  );

  app.post(
    "/v1/escalations/:escalationId/reply",
    {
      preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
      schema: {
        tags: ["support"],
        summary: "Reply in an escalated conversation as the support team. Admin only.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(escalationParams),
        body: jsonSchema(replyRequest),
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const params = parseInput(escalationParams, request.params);
      const body = parseInput(replyRequest, request.body);
      const saved = await withTenant(principal.orgId, async (tx) => {
        const rows = await tx
          .select({ id: escalation.id, conversationId: escalation.conversationId, status: escalation.status })
          .from(escalation)
          .where(eq(escalation.id, params.escalationId))
          .for("update");
        const row = rows[0];
        if (!row || row.status !== "open") throw new HttpError(404, "Escalation not found");
        const stored = await appendConversationMessage(tx, principal.orgId, row.conversationId, "human-agent", body.content, `staff-reply:${randomUUID()}`);
        return { ...stored, escalationId: row.id, conversationId: row.conversationId };
      });
      request.log.info({ escalationId: saved.escalationId, conversationId: saved.conversationId }, "support reply stored");
      return { seq: saved.seq, role: "human-agent" as const, content: saved.content };
    },
  );

  app.post(
    "/v1/escalations/:escalationId/resolve",
    {
      preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
      schema: {
        tags: ["support"],
        summary: "Close an escalation and return the conversation to the agent. Admin only.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(escalationParams),
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const params = parseInput(escalationParams, request.params);
      const resolved = await withTenant(principal.orgId, async (tx) => {
        const rows = await tx
          .select({ id: escalation.id, conversationId: escalation.conversationId, status: escalation.status })
          .from(escalation)
          .where(eq(escalation.id, params.escalationId))
          .for("update");
        const row = rows[0];
        if (!row || row.status !== "open") throw new HttpError(404, "Escalation not found");
        await appendConversationMessage(
          tx,
          principal.orgId,
          row.conversationId,
          "system",
          RETURNED_TO_ASSISTANT,
          `staff-resolve:${row.id}`,
        );
        await tx.update(escalation).set({ status: "closed" }).where(eq(escalation.id, row.id));
        await tx
          .update(conversation)
          .set({ status: "open" })
          .where(and(eq(conversation.id, row.conversationId), eq(conversation.status, "escalated")));
        return { id: row.id, conversationId: row.conversationId, status: "closed" as const };
      });
      request.log.info({ escalationId: resolved.id, conversationId: resolved.conversationId }, "escalation resolved");
      return resolved;
    },
  );
}

async function appendConversationMessage(
  tx: TenantTransaction,
  orgId: string,
  conversationId: string,
  role: "human-agent" | "system",
  content: string,
  clientMessageId: string,
): Promise<{ seq: number; content: string }> {
  const existing = await tx
    .select({ seq: message.seq, content: message.content })
    .from(message)
    .where(and(eq(message.conversationId, conversationId), eq(message.clientMessageId, clientMessageId)))
    .limit(1);
  if (existing[0]) return existing[0];
  const latest = await tx
    .select({ seq: message.seq })
    .from(message)
    .where(eq(message.conversationId, conversationId))
    .orderBy(desc(message.seq))
    .limit(1);
  const seq = (latest[0]?.seq ?? 0) + 1;
  await tx.insert(message).values({
    orgId,
    conversationId,
    seq,
    clientMessageId,
    role,
    content,
  });
  return { seq, content };
}
