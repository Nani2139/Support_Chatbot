import { and, desc, eq } from "drizzle-orm";
import { customerSystemPrompt } from "../agent/prompt.js";
import { runCustomerTurn } from "../agent/customer-turn.js";
import { loadLlmConfig } from "../config/llm-config.js";
import { agentProfile, conversation, message } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import { withConversationLock } from "../infra/conversation-lock.js";
import { GeminiChatClient } from "../llm/gemini-chat-client.js";
import { GeminiEmbeddingClient } from "../llm/gemini-embedding-client.js";
import { GroqChatClient } from "../llm/groq-chat-client.js";
import type { ChatMessage } from "../llm/types.js";
import { createCustomerOrderTool } from "../tools/customer-order-status.js";
import { createKnowledgeSearchTool, SEARCH_KNOWLEDGE_BASE } from "../tools/knowledge-search.js";
import { GET_ORDER_STATUS } from "../tools/order-status.js";
import { HttpError } from "../http/http-error.js";

const HISTORY_LIMIT = 8;

export interface CitedSource {
  label: string;
  content: string;
  pageNumber: number | null;
}

export interface CitedOrder {
  orderNumber: string;
  status: string;
}

export interface CustomerReply {
  answer: string;
  sources: CitedSource[];
  orders: CitedOrder[];
}

export async function sendCustomerMessage(input: {
  orgId: string;
  customerId: string;
  conversationId: string;
  clientMessageId: string;
  content: string;
  redisUrl: string;
}): Promise<CustomerReply> {
  await assertConversation(input.orgId, input.customerId, input.conversationId);
  return withConversationLock(input.redisUrl, input.conversationId, async () => {
    const stored = await storedReply(input.orgId, input.conversationId, input.clientMessageId);
    if (stored) return stored;

    const instructions = await orgInstructions(input.orgId);
    const history = await recentMessages(input.orgId, input.conversationId);
    const llm = loadLlmConfig();
    const embeddings = new GeminiEmbeddingClient({
      apiKey: llm.geminiApiKey,
      model: llm.embeddingModel,
      dimensions: llm.embeddingDimensions,
    });
    const tools = [
      createKnowledgeSearchTool({ orgId: input.orgId, embeddings }),
      createCustomerOrderTool({ orgId: input.orgId, customerId: input.customerId }),
    ];
    const messages: ChatMessage[] = [
      { role: "system", content: customerSystemPrompt(instructions) },
      ...history,
      { role: "user", content: input.content },
    ];
    const turn = await runCustomerTurn({
      primary: new GroqChatClient({ apiKey: llm.groqApiKey, model: llm.groqModel }),
      fallback: new GeminiChatClient({ apiKey: llm.geminiApiKey, model: llm.fallbackModel }),
      tools,
      messages,
    });
    const reply: CustomerReply = {
      answer: turn.answer,
      sources: sourcesFromTranscript(turn.transcriptBeforeAnswer),
      orders: ordersFromTranscript(turn.transcriptBeforeAnswer),
    };
    await storeReply(input, reply.answer);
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

async function assertConversation(orgId: string, customerId: string, conversationId: string): Promise<void> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ id: conversation.id })
      .from(conversation)
      .where(and(eq(conversation.id, conversationId), eq(conversation.customerId, customerId))),
  );
  if (rows.length === 0) throw new HttpError(404, "Conversation not found");
}

async function orgInstructions(orgId: string): Promise<string> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ instructions: agentProfile.instructions })
      .from(agentProfile)
      .orderBy(desc(agentProfile.version))
      .limit(1),
  );
  return rows[0]?.instructions ?? "Help the customer with this store's orders and policies.";
}

async function recentMessages(orgId: string, conversationId: string): Promise<ChatMessage[]> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ role: message.role, content: message.content, seq: message.seq })
      .from(message)
      .where(eq(message.conversationId, conversationId))
      .orderBy(desc(message.seq))
      .limit(HISTORY_LIMIT),
  );
  return rows
    .reverse()
    .filter((row) => row.role === "user" || row.role === "assistant")
    .map((row) =>
      row.role === "user"
        ? { role: "user" as const, content: row.content }
        : { role: "assistant" as const, content: row.content, toolCalls: [] },
    );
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
  return { answer, sources: [], orders: [] };
}

async function storeReply(
  input: {
    orgId: string;
    conversationId: string;
    clientMessageId: string;
    content: string;
  },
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
  const names = toolNames(messages);
  const sources: CitedSource[] = [];
  for (const item of messages) {
    if (item.role !== "tool" || names.get(item.toolCallId) !== SEARCH_KNOWLEDGE_BASE) continue;
    const parsed = parseJson(item.content);
    const rows = parsed?.sources;
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      if (typeof record.label !== "string" || typeof record.content !== "string") continue;
      sources.push({
        label: record.label,
        content: record.content,
        pageNumber: typeof record.page_number === "number" ? record.page_number : null,
      });
    }
  }
  return sources;
}

function ordersFromTranscript(messages: readonly ChatMessage[]): CitedOrder[] {
  const names = toolNames(messages);
  const orders: CitedOrder[] = [];
  for (const item of messages) {
    if (item.role !== "tool" || names.get(item.toolCallId) !== GET_ORDER_STATUS) continue;
    const parsed = parseJson(item.content);
    if (!parsed || parsed.ok !== true) continue;
    if (typeof parsed.order_number !== "string" || typeof parsed.status !== "string") continue;
    orders.push({ orderNumber: parsed.order_number, status: parsed.status });
  }
  return orders;
}

function toolNames(messages: readonly ChatMessage[]): Map<string, string> {
  const names = new Map<string, string>();
  for (const item of messages) {
    if (item.role !== "assistant") continue;
    for (const call of item.toolCalls) names.set(call.id, call.name);
  }
  return names;
}

function parseJson(content: string): Record<string, unknown> | null {
  try {
    const parsed = JSON.parse(content) as unknown;
    return parsed && typeof parsed === "object" ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
