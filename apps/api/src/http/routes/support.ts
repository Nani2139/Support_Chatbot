import { and, desc, eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin, requireStaff, staffPrincipal } from "../../auth/access.js";
import type { ServerConfig } from "../../config/server-config.js";
import { conversation, escalation, supportTicket } from "../../db/schema/index.js";
import { withTenant } from "../../db/with-tenant.js";
import { HttpError } from "../http-error.js";
import { jsonSchema } from "../json-schema.js";
import { parseInput } from "../parse-body.js";

const escalationParams = z.object({ escalationId: z.uuid() });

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
            status: supportTicket.status,
            requesterEmail: supportTicket.requesterEmail,
          })
          .from(supportTicket)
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
          })
          .from(escalation)
          .orderBy(desc(escalation.createdAt)),
      );
      return { escalations };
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
