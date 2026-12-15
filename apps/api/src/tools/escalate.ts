import { and, eq } from "drizzle-orm";
import { conversation, customer, escalation } from "../db/schema/index.js";
import { isUniqueViolation } from "../db/pg-error.js";
import { withTenant } from "../db/with-tenant.js";
import type { Tool } from "./tool.js";

export const ESCALATE_TO_HUMAN = "escalate_to_human";

const PRIORITIES = new Set(["low", "normal", "high"]);

export function createEscalationTool(scope: { orgId: string; conversationId: string }): Tool {
  return {
    definition: {
      name: ESCALATE_TO_HUMAN,
      description:
        "Hand this conversation to a human. Use this when the customer asks for a person or the issue cannot be resolved here.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          reason: { type: "string" },
          priority: { type: "string", enum: ["low", "normal", "high"] },
          summary: { type: "string" },
        },
        required: ["reason", "priority", "summary"],
      },
    },
    async execute(argumentsJson: string): Promise<string> {
      const args = readArgs(argumentsJson);
      if (!args) return JSON.stringify({ ok: false, code: "INVALID_ARGUMENTS", retryable: true });
      if (await guestNeedsEmail(scope.orgId, scope.conversationId)) {
        return JSON.stringify({ ok: false, code: "EMAIL_REQUIRED", retryable: false });
      }
      const existing = await openEscalation(scope.orgId, scope.conversationId);
      if (existing) {
        await markEscalated(scope.orgId, scope.conversationId);
        return JSON.stringify({ ok: true, id: existing, priority: args.priority, status: "open", alreadyExists: true });
      }
      try {
        const inserted = await withTenant(scope.orgId, async (tx) => {
          const rows = await tx
            .insert(escalation)
            .values({
              orgId: scope.orgId,
              conversationId: scope.conversationId,
              reason: args.reason,
              priority: args.priority,
              summary: args.summary,
              status: "open",
            })
            .returning({ id: escalation.id });
          await tx
            .update(conversation)
            .set({ status: "escalated" })
            .where(eq(conversation.id, scope.conversationId));
          return rows;
        });
        const id = inserted[0]?.id;
        if (!id) throw new Error("escalation insert returned no row");
        return JSON.stringify({ ok: true, id, priority: args.priority, status: "open", alreadyExists: false });
      } catch (error) {
        if (!isUniqueViolation(error)) throw error;
        const id = await openEscalation(scope.orgId, scope.conversationId);
        if (!id) throw error;
        await markEscalated(scope.orgId, scope.conversationId);
        return JSON.stringify({ ok: true, id, priority: args.priority, status: "open", alreadyExists: true });
      }
    },
  };
}

async function guestNeedsEmail(orgId: string, conversationId: string): Promise<boolean> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ guest: customer.guest, email: customer.email })
      .from(conversation)
      .innerJoin(customer, eq(conversation.customerId, customer.id))
      .where(eq(conversation.id, conversationId))
      .limit(1),
  );
  const row = rows[0];
  return Boolean(row?.guest && !row.email);
}

async function openEscalation(orgId: string, conversationId: string): Promise<string | null> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ id: escalation.id })
      .from(escalation)
      .where(and(eq(escalation.conversationId, conversationId), eq(escalation.status, "open"))),
  );
  return rows[0]?.id ?? null;
}

async function markEscalated(orgId: string, conversationId: string): Promise<void> {
  await withTenant(orgId, (tx) =>
    tx.update(conversation).set({ status: "escalated" }).where(eq(conversation.id, conversationId)),
  );
}

function readArgs(argumentsJson: string): { reason: string; priority: "low" | "normal" | "high"; summary: string } | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object") return null;
  const record = parsed as Record<string, unknown>;
  const reason = typeof record.reason === "string" ? record.reason.trim() : "";
  const summary = typeof record.summary === "string" ? record.summary.trim() : "";
  const priority = typeof record.priority === "string" ? record.priority.trim() : "";
  if (!reason || !summary || !PRIORITIES.has(priority)) return null;
  return { reason, summary, priority: priority as "low" | "normal" | "high" };
}
