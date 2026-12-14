import { and, asc, desc, eq, gt } from "drizzle-orm";
import { customerSystemPrompt } from "../agent/prompt.js";
import { runCustomerTurn } from "../agent/customer-turn.js";
import {
  groupMessages,
  HISTORY_TOKEN_BUDGET,
  OUTPUT_TOKEN_BUDGET,
  SUMMARY_TOKEN_TRIGGER,
  takeRecentGroups,
} from "../agent/memory.js";
import { loadLlmConfig } from "../config/llm-config.js";
import { agentProfile, conversation, message } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import { withConversationLock } from "../infra/conversation-lock.js";
import { GeminiChatClient } from "../llm/gemini-chat-client.js";
import { GeminiEmbeddingClient } from "../llm/gemini-embedding-client.js";
import { GroqChatClient } from "../llm/groq-chat-client.js";
import type { ChatMessage } from "../llm/types.js";
import { createCustomerDetailsTool } from "../tools/customer-details.js";
import { createCustomerOrderTool } from "../tools/customer-order-status.js";
import { createEscalationTool } from "../tools/escalate.js";
import { createKnowledgeSearchTool, SEARCH_KNOWLEDGE_BASE } from "../tools/knowledge-search.js";
import { GET_ORDER_STATUS } from "../tools/order-status.js";
import { CREATE_SUPPORT_TICKET, createSupportTicketTool } from "../tools/support-ticket.js";
import { HttpError } from "../http/http-error.js";
import { enqueueSummary, olderTranscriptTokens } from "./summary.js";

export const ESCALATED_REPLY = "A human has been notified and will follow up on this conversation.";

export interface CitedSource {
  label: string;
  content: string;
  pageNumber: number | null;
}

export interface CitedOrder {
  orderNumber: string;
  status: string;
}

export interface CitedTicket {
  ticketNumber: string;
  category: string;
  alreadyExists: boolean;
}

export interface CustomerReply {
  answer: string;
  sources: CitedSource[];
  orders: CitedOrder[];
  tickets: CitedTicket[];
}

export type ChatEvent =
  | { event: "token"; data: { text: string } }
  | { event: "tool_start"; data: { name: string } }
  | { event: "tool_end"; data: { name: string; ok: boolean; result: unknown } }
  | { event: "citations"; data: { sources: CitedSource[] } }
  | { event: "done"; data: CustomerReply }
  | { event: "error"; data: { message: string } };

export async function sendCustomerMessage(input: {
  orgId: string;
  customerId: string;
  conversationId: string;
  clientMessageId: string;
  content: string;
  redisUrl: string;
  onEvent?: (event: ChatEvent) => void;
}): Promise<CustomerReply> {
  const state = await conversationState(input.orgId, input.customerId, input.conversationId);
  return withConversationLock(input.redisUrl, input.conversationId, async () => {
    const stored = await storedReply(input.orgId, input.conversationId, input.clientMessageId);
    if (stored) {
      publish(input.onEvent, stored, true);
      return stored;
    }
    if (state.status === "escalated") {
      const reply = emptyReply(ESCALATED_REPLY);
      await storeReply(input, reply.answer);
      publish(input.onEvent, reply, true);
      return reply;
    }

    const history = await recentMessages(input.orgId, input.conversationId, state.summaryUntilSeq);
    const llm = loadLlmConfig();
    const embeddings = new GeminiEmbeddingClient({
      apiKey: llm.geminiApiKey,
      model: llm.embeddingModel,
      dimensions: llm.embeddingDimensions,
    });
    const tools = [
      createKnowledgeSearchTool({ orgId: input.orgId, embeddings }),
      createCustomerDetailsTool({ orgId: input.orgId, customerId: input.customerId }),
      createCustomerOrderTool({ orgId: input.orgId, customerId: input.customerId }),
      createSupportTicketTool({
        orgId: input.orgId,
        customerId: input.customerId,
        conversationId: input.conversationId,
      }),
      createEscalationTool({ orgId: input.orgId, conversationId: input.conversationId }),
    ];
    const messages: ChatMessage[] = [
      { role: "system", content: customerSystemPrompt(state.instructions) },
      ...(state.summary ? [{ role: "system" as const, content: `Earlier conversation summary: ${state.summary}` }] : []),
      ...history.messages,
      { role: "user", content: input.content },
    ];
    let holdTokens = false;
    const turn = await runCustomerTurn({
      primary: new GroqChatClient({ apiKey: llm.groqApiKey, model: llm.groqModel }),
      fallback: new GeminiChatClient({ apiKey: llm.geminiApiKey, model: llm.fallbackModel }),
      tools,
      messages,
      outputTokens: OUTPUT_TOKEN_BUDGET,
      onToken: (text) => {
        if (!holdTokens) input.onEvent?.({ event: "token", data: { text } });
      },
      onTool: (event) => {
        if (event.phase === "start") {
          input.onEvent?.({ event: "tool_start", data: { name: event.name } });
          return;
        }
        const result = parseJson(event.result ?? "");
        if (result?.alreadyExists === true || result?.found === false) holdTokens = true;
        input.onEvent?.({
          event: "tool_end",
          data: { name: event.name, ok: toolOk(event.result), result: result ?? event.result },
        });
      },
    });
    const tickets = ticketsFromTranscript(turn.transcriptBeforeAnswer);
    const answer = existingTicketReply(
      unknownKnowledgeReply(normalizeAnswer(turn.answer), turn.transcriptBeforeAnswer),
      tickets,
    );
    if (holdTokens) input.onEvent?.({ event: "token", data: { text: answer } });
    const reply: CustomerReply = {
      answer,
      sources: sourcesFromTranscript(turn.transcriptBeforeAnswer),
      orders: ordersFromTranscript(turn.transcriptBeforeAnswer),
      tickets,
    };
    await storeReply(input, reply.answer);
    publish(input.onEvent, reply, false);
    const olderTokens = olderTranscriptTokens([
      ...history.messages,
      { role: "user", content: input.content },
      { role: "assistant", content: reply.answer, toolCalls: [] },
    ]);
    if (olderTokens >= SUMMARY_TOKEN_TRIGGER) {
      await enqueueSummary(input.redisUrl, {
        orgId: input.orgId,
        conversationId: input.conversationId,
      }).catch(() => undefined);
    }
    return reply;
  });
}

export async function createConversation(orgId: string, customerId: string): Promise<{ id: string; status: "open" }> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .insert(conversation)
      .values({ orgId, customerId, status: "open" })
      .returning({ id: conversation.id, status: conversation.status }),
  );
  const row = rows[0];
  if (!row || row.status !== "open") throw new Error("conversation insert returned no row");
  return { id: row.id, status: "open" };
}

export async function listMessages(
  orgId: string,
  customerId: string,
  conversationId: string,
): Promise<{ seq: number; role: string; content: string }[]> {
  await conversationState(orgId, customerId, conversationId);
  return withTenant(orgId, (tx) =>
    tx
      .select({ seq: message.seq, role: message.role, content: message.content })
      .from(message)
      .where(eq(message.conversationId, conversationId))
      .orderBy(asc(message.seq)),
  );
}

function publish(onEvent: ((event: ChatEvent) => void) | undefined, reply: CustomerReply, includeTokens: boolean): void {
  if (includeTokens) onEvent?.({ event: "token", data: { text: reply.answer } });
  onEvent?.({ event: "citations", data: { sources: reply.sources } });
  onEvent?.({ event: "done", data: reply });
}

function emptyReply(answer: string): CustomerReply {
  return { answer, sources: [], orders: [], tickets: [] };
}

async function conversationState(orgId: string, customerId: string, conversationId: string): Promise<{
  status: string;
  summary: string | null;
  summaryUntilSeq: number;
  instructions: string;
}> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({
        status: conversation.status,
        summary: conversation.summary,
        summaryUntilSeq: conversation.summaryUntilSeq,
      })
      .from(conversation)
      .where(and(eq(conversation.id, conversationId), eq(conversation.customerId, customerId))),
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, "Conversation not found");
  const profiles = await withTenant(orgId, (tx) =>
    tx
      .select({ instructions: agentProfile.instructions })
      .from(agentProfile)
      .orderBy(desc(agentProfile.version))
      .limit(1),
  );
  return {
    status: row.status,
    summary: row.summary,
    summaryUntilSeq: row.summaryUntilSeq,
    instructions: profiles[0]?.instructions ?? "Help the customer with this store's orders and policies.",
  };
}

async function recentMessages(
  orgId: string,
  conversationId: string,
  summaryUntilSeq: number,
): Promise<{ messages: ChatMessage[]; olderTokens: number }> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ role: message.role, content: message.content, seq: message.seq })
      .from(message)
      .where(and(eq(message.conversationId, conversationId), gt(message.seq, summaryUntilSeq)))
      .orderBy(desc(message.seq))
      .limit(80),
  );
  const chat = rows
    .reverse()
    .filter((row) => row.role === "user" || row.role === "assistant")
    .map((row) =>
      row.role === "user"
        ? { role: "user" as const, content: row.content }
        : { role: "assistant" as const, content: row.content, toolCalls: [] },
    );
  const groups = groupMessages(chat);
  const recent = takeRecentGroups(groups, HISTORY_TOKEN_BUDGET);
  const olderTokens = groups.slice(0, groups.length - recent.length).reduce((sum, group) => sum + group.tokens, 0);
  return { messages: recent.flatMap((group) => group.messages), olderTokens };
}

async function storedReply(
  orgId: string,
  conversationId: string,
  clientMessageId: string,
): Promise<CustomerReply | null> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ seq: message.seq, content: message.content, role: message.role })
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.clientMessageId, clientMessageId))),
  );
  const user = rows.find((row) => row.role === "user");
  if (!user) return null;
  const assistant = await withTenant(orgId, (tx) =>
    tx
      .select({ content: message.content })
      .from(message)
      .where(
        and(
          eq(message.conversationId, conversationId),
          eq(message.seq, user.seq + 1),
          eq(message.role, "assistant"),
        ),
      ),
  );
  const answer = assistant[0]?.content;
  if (!answer) return null;
  return emptyReply(answer);
}

async function storeReply(
  input: { orgId: string; conversationId: string; clientMessageId: string; content: string },
  answer: string,
): Promise<void> {
  await withTenant(input.orgId, async (tx) => {
    await tx
      .select({ id: conversation.id })
      .from(conversation)
      .where(eq(conversation.id, input.conversationId))
      .for("update");
    const existing = await tx
      .select({ seq: message.seq })
      .from(message)
      .where(
        and(
          eq(message.conversationId, input.conversationId),
          eq(message.clientMessageId, input.clientMessageId),
        ),
      );
    if (existing.length > 0) return;
    const latest = await tx
      .select({ seq: message.seq })
      .from(message)
      .where(eq(message.conversationId, input.conversationId))
      .orderBy(desc(message.seq))
      .limit(1);
    const seq = (latest[0]?.seq ?? 0) + 1;
    await tx.insert(message).values([
      {
        orgId: input.orgId,
        conversationId: input.conversationId,
        seq,
        clientMessageId: input.clientMessageId,
        role: "user",
        content: input.content,
      },
      {
        orgId: input.orgId,
        conversationId: input.conversationId,
        seq: seq + 1,
        clientMessageId: `${input.clientMessageId}:assistant`,
        role: "assistant",
        content: answer,
      },
    ]);
  });
}

function sourcesFromTranscript(messages: readonly ChatMessage[]): CitedSource[] {
  return toolObjects(messages, SEARCH_KNOWLEDGE_BASE).flatMap((parsed) => {
    const rows = parsed.sources;
    if (!Array.isArray(rows)) return [];
    return rows.flatMap((row) => {
      if (!row || typeof row !== "object") return [];
      const record = row as Record<string, unknown>;
      if (typeof record.label !== "string" || typeof record.content !== "string") return [];
      return [{
        label: record.label,
        content: record.content,
        pageNumber: typeof record.page_number === "number" ? record.page_number : null,
      }];
    });
  });
}

function ordersFromTranscript(messages: readonly ChatMessage[]): CitedOrder[] {
  return toolObjects(messages, GET_ORDER_STATUS).flatMap((parsed) => {
    if (parsed.ok !== true || typeof parsed.order_number !== "string" || typeof parsed.status !== "string") return [];
    return [{ orderNumber: parsed.order_number, status: parsed.status }];
  });
}

function ticketsFromTranscript(messages: readonly ChatMessage[]): CitedTicket[] {
  return toolObjects(messages, CREATE_SUPPORT_TICKET).flatMap((parsed) => {
    if (parsed.ok !== true || typeof parsed.ticket_number !== "string" || typeof parsed.category !== "string") {
      return [];
    }
    return [{
      ticketNumber: parsed.ticket_number,
      category: parsed.category,
      alreadyExists: parsed.alreadyExists === true,
    }];
  });
}

function normalizeAnswer(answer: string): string {
  return answer
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, "-")
    .replace(/【(S\d+)】/g, "[$1]")
    .replace(/\[S\d+(?:\s*,\s*S\d+)+\]/g, "");
}

function unknownKnowledgeReply(answer: string, messages: readonly ChatMessage[]): string {
  const searches = toolObjects(messages, SEARCH_KNOWLEDGE_BASE);
  if (searches.length === 0 || searches.some((parsed) => parsed.found === true)) return answer;
  if (/do not know|don't know|don't have|not in|cannot find|could not find|no information|isn't in/i.test(answer)) {
    return answer;
  }
  return "I do not know. I could not find that in the knowledge base.";
}

function existingTicketReply(answer: string, tickets: readonly CitedTicket[]): string {
  const existing = tickets.find((ticket) => ticket.alreadyExists);
  if (!existing || !/\bcreated\b/i.test(answer)) return answer;
  return `Ticket ${existing.ticketNumber} is already open. I did not open a new one.`;
}

function toolObjects(messages: readonly ChatMessage[], name: string): Record<string, unknown>[] {
  const names = new Map<string, string>();
  for (const item of messages) {
    if (item.role !== "assistant") continue;
    for (const call of item.toolCalls) names.set(call.id, call.name);
  }
  return messages.flatMap((item) => {
    if (item.role !== "tool" || names.get(item.toolCallId) !== name) return [];
    const parsed = parseJson(item.content);
    return parsed ? [parsed] : [];
  });
}

function toolOk(result: string | undefined): boolean {
  const parsed = parseJson(result ?? "");
  return parsed?.ok !== false;
}

function parseJson(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
