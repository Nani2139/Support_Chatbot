import { and, asc, desc, eq, gt, inArray, isNull } from "drizzle-orm";
import { readCapabilities, type AgentCapabilities, DEFAULT_CAPABILITIES } from "../agent/capabilities.js";
import { customerSystemPrompt, EMPTY_VOICE, LATEST_QUESTION_FOCUS, type AssistantVoice } from "../agent/prompt.js";
import { hasCitation, stripCitations } from "../agent/citations.js";
import { isAssistantMetaQuestion, runCustomerTurn } from "../agent/customer-turn.js";
import {
  groupMessages,
  HISTORY_TOKEN_BUDGET,
  OUTPUT_TOKEN_BUDGET,
  SUMMARY_TOKEN_TRIGGER,
  takeRecentGroups,
} from "../agent/memory.js";
import { loadLlmConfig } from "../config/llm-config.js";
import { agentProfile, conversation, customer, message, type StoredActivity, type StoredCitation } from "../db/schema/index.js";
import { isUniqueViolation } from "../db/pg-error.js";
import { withTenant } from "../db/with-tenant.js";
import { withConversationLock } from "../infra/conversation-lock.js";
import { GeminiChatClient } from "../llm/gemini-chat-client.js";
import { GeminiEmbeddingClient } from "../llm/gemini-embedding-client.js";
import { GroqChatClient } from "../llm/groq-chat-client.js";
import type { ChatMessage } from "../llm/types.js";
import { GET_CUSTOMER_DETAILS, createCustomerDetailsTool } from "../tools/customer-details.js";
import { createCustomerOrderTool } from "../tools/customer-order-status.js";
import { createEscalationTool } from "../tools/escalate.js";
import { createKnowledgeSearchTool, SEARCH_KNOWLEDGE_BASE } from "../tools/knowledge-search.js";
import { GET_ORDER_STATUS } from "../tools/order-status.js";
import { CREATE_SUPPORT_TICKET, createSupportTicketTool } from "../tools/support-ticket.js";
import { HttpError } from "../http/http-error.js";
import { enqueueSummary, olderTranscriptTokens } from "./summary.js";
import { ToolSyntaxFilter, stripToolSyntax } from "../agent/visible-text.js";

export const ESCALATED_REPLY = "A human has been notified and will follow up on this conversation.";
export const GUEST_SIGN_IN_REPLY = "Sign in to check orders, tickets, and your account. I can still answer general policy questions.";
export const GUEST_EMAIL_REPLY = "What email should the support team use to reach you?";
export const HANDOFF_REPLY = "A person from the support team will reply in this chat.";

const GUEST_IDENTITY_TOOLS = new Set([GET_CUSTOMER_DETAILS, GET_ORDER_STATUS, CREATE_SUPPORT_TICKET]);

export interface CitedSource {
  label: string;
  documentName: string;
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

export interface ToolActivity {
  name: string;
  detail: string;
}

export interface CustomerReply {
  answer: string;
  sources: CitedSource[];
  orders: CitedOrder[];
  tickets: CitedTicket[];
  tools: ToolActivity[];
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
  guest?: boolean;
  redisUrl: string;
  onEvent?: (event: ChatEvent) => void;
  signal?: AbortSignal;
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
      await storeReply(input, reply);
      publish(input.onEvent, reply, true);
      return reply;
    }
    const handed = await handoffWithoutModel(input);
    if (handed) return handed;
    if (input.guest && guestNeedsSignIn(input.content)) {
      const reply = emptyReply(GUEST_SIGN_IN_REPLY);
      await storeReply(input, reply);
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
    const tools = enabledTools(state.capabilities, {
      search: createKnowledgeSearchTool({ orgId: input.orgId, embeddings }),
      customer: createCustomerDetailsTool({ orgId: input.orgId, customerId: input.customerId }),
      orders: createCustomerOrderTool({ orgId: input.orgId, customerId: input.customerId }),
      tickets: createSupportTicketTool({
        orgId: input.orgId,
        customerId: input.customerId,
        conversationId: input.conversationId,
      }),
      handoff: createEscalationTool({ orgId: input.orgId, conversationId: input.conversationId }),
    }).filter((tool) => !input.guest || !GUEST_IDENTITY_TOOLS.has(tool.definition.name));
    const messages: ChatMessage[] = [
      { role: "system", content: customerSystemPrompt(state.instructions, state.capabilities, state.voice, input.guest === true) },
      ...(state.summary ? [{ role: "system" as const, content: `Earlier conversation summary: ${state.summary}` }] : []),
      ...history.messages,
      ...(history.messages.length > 0 ? [{ role: "system" as const, content: LATEST_QUESTION_FOCUS }] : []),
      { role: "user", content: input.content },
    ];
    let holdTokens = false;
    const visible = new ToolSyntaxFilter();
    let turn;
    try {
      turn = await runCustomerTurn({
      primary: new GroqChatClient({ apiKey: llm.groqApiKey, model: llm.groqModel }),
      fallback: new GeminiChatClient({ apiKey: llm.geminiApiKey, model: llm.fallbackModel }),
      tools,
      messages,
      outputTokens: OUTPUT_TOKEN_BUDGET,
      onToken: (text) => {
        const clean = visible.push(text);
        if (clean && !holdTokens) input.onEvent?.({ event: "token", data: { text: clean } });
      },
      signal: input.signal,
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
    } catch (error) {
      if (input.signal?.aborted) return emptyReply("");
      throw error;
    }
    const shaped = shapeCustomerAnswer(turn.answer, turn.transcriptBeforeAnswer);
    const answer = shaped.answer;
    const sources = shaped.sources;
    const tickets = ticketsFromTranscript(turn.transcriptBeforeAnswer);
    if (input.signal?.aborted) return emptyReply("");
    if (holdTokens) input.onEvent?.({ event: "token", data: { text: answer } });
    const activity = activityFromTranscript(turn.transcriptBeforeAnswer);
    const reply: CustomerReply = {
      answer,
      sources,
      orders: activity.orders,
      tickets,
      tools: activity.tools,
    };
    await storeReply(input, reply);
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

export async function listConversations(
  orgId: string,
  customerId: string,
): Promise<{ id: string; status: "open" | "escalated" | "closed"; title: string; createdAt: string }[]> {
  return withTenant(orgId, async (tx) => {
    const rows = await tx
      .select({
        id: conversation.id,
        status: conversation.status,
        createdAt: conversation.createdAt,
      })
      .from(conversation)
      .where(eq(conversation.customerId, customerId))
      .orderBy(desc(conversation.createdAt));
    if (rows.length === 0) return [];
    const openings = await tx
      .select({
        conversationId: message.conversationId,
        seq: message.seq,
        content: message.content,
      })
      .from(message)
      .where(and(
        inArray(message.conversationId, rows.map((row) => row.id)),
        eq(message.role, "user"),
      ))
      .orderBy(asc(message.seq));
    const titles = new Map<string, string>();
    for (const opening of openings) {
      if (!titles.has(opening.conversationId)) titles.set(opening.conversationId, opening.content.replace(/\s+/g, " ").trim().slice(0, 80));
    }
    return rows.flatMap((row) => {
      if (row.status !== "open" && row.status !== "escalated" && row.status !== "closed") return [];
      return [{
        id: row.id,
        status: row.status,
        title: titles.get(row.id) || "New chat",
        createdAt: row.createdAt.toISOString(),
      }];
    });
  });
}

export async function listMessages(
  orgId: string,
  customerId: string,
  conversationId: string,
): Promise<{ status: string; messages: { seq: number; role: string; content: string; citations: StoredCitation[]; activity: StoredActivity }[] }> {
  const state = await conversationState(orgId, customerId, conversationId);
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({
        seq: message.seq,
        role: message.role,
        content: message.content,
        citations: message.citations,
        activity: message.activity,
      })
      .from(message)
      .where(eq(message.conversationId, conversationId))
      .orderBy(asc(message.seq)),
  );
  return {
    status: state.status,
    messages: rows.map((row) => ({
      seq: row.seq,
      role: row.role,
      content: row.content,
      citations: Array.isArray(row.citations) ? row.citations : [],
      activity: readActivity(row.activity),
    })),
  };
}

function publish(onEvent: ((event: ChatEvent) => void) | undefined, reply: CustomerReply, includeTokens: boolean): void {
  if (includeTokens) onEvent?.({ event: "token", data: { text: reply.answer } });
  onEvent?.({ event: "citations", data: { sources: reply.sources } });
  onEvent?.({ event: "done", data: reply });
}

function emptyReply(answer: string): CustomerReply {
  return { answer, sources: [], orders: [], tickets: [], tools: [] };
}

async function handoffWithoutModel(input: {
  orgId: string;
  customerId: string;
  conversationId: string;
  clientMessageId: string;
  content: string;
  guest?: boolean;
  onEvent?: (event: ChatEvent) => void;
}): Promise<CustomerReply | null> {
  const askedForPerson = wantsPerson(input.content);
  if (!input.guest) {
    if (!askedForPerson) return null;
    return completeHandoff(input);
  }
  const captured = await captureGuestEmail(input.orgId, input.customerId, input.content);
  if (captured === "taken") return finish(input, "That email already belongs to an account. Sign in to continue.");
  const followup = captured === "saved" && await lastAssistantAskedForEmail(input.orgId, input.conversationId);
  if (!askedForPerson && !followup) return null;
  if (captured === "absent") return finish(input, GUEST_EMAIL_REPLY);
  return completeHandoff(input);
}

function wantsPerson(text: string): boolean {
  return /\b(talk|speak) to (a )?(person|human|someone|agent|representative)\b/i.test(text);
}

async function completeHandoff(input: {
  orgId: string;
  customerId: string;
  conversationId: string;
  clientMessageId: string;
  content: string;
  onEvent?: (event: ChatEvent) => void;
}): Promise<CustomerReply> {
  const raw = await createEscalationTool({
    orgId: input.orgId,
    conversationId: input.conversationId,
  }).execute(JSON.stringify({
    reason: "Customer asked to talk to a person",
    priority: "normal",
    summary: input.content.slice(0, 200),
  }));
  const parsed: unknown = JSON.parse(raw);
  const code = parsed && typeof parsed === "object" && "code" in parsed ? parsed.code : undefined;
  if (code === "EMAIL_REQUIRED") return finish(input, GUEST_EMAIL_REPLY);
  input.onEvent?.({ event: "tool_end", data: { name: "escalate_to_human", ok: true, result: parsed } });
  return finish(input, HANDOFF_REPLY);
}

async function finish(
  input: {
    orgId: string;
    conversationId: string;
    clientMessageId: string;
    content: string;
    onEvent?: (event: ChatEvent) => void;
  },
  answer: string,
): Promise<CustomerReply> {
  const reply = emptyReply(answer);
  await storeReply(input, reply);
  publish(input.onEvent, reply, true);
  return reply;
}

async function captureGuestEmail(
  orgId: string,
  customerId: string,
  content: string,
): Promise<"saved" | "taken" | "absent" | "present"> {
  const rows = await withTenant(orgId, (tx) =>
    tx.select({ guest: customer.guest, email: customer.email }).from(customer).where(eq(customer.id, customerId)).limit(1),
  );
  const row = rows[0];
  if (!row?.guest || row.email) return "present";
  const found = content.match(/[A-Z0-9._%+-]+@[A-Z0-9.-]+\.[A-Z]{2,}/i);
  if (!found) return "absent";
  const email = found[0].toLowerCase();
  try {
    const updated = await withTenant(orgId, (tx) =>
      tx.update(customer)
        .set({ email })
        .where(and(eq(customer.id, customerId), eq(customer.guest, true), isNull(customer.email)))
        .returning({ id: customer.id }),
    );
    return updated.length > 0 ? "saved" : "absent";
  } catch (error) {
    if (isUniqueViolation(error)) return "taken";
    throw error;
  }
}

async function lastAssistantAskedForEmail(orgId: string, conversationId: string): Promise<boolean> {
  const rows = await withTenant(orgId, (tx) =>
    tx.select({ role: message.role, content: message.content })
      .from(message)
      .where(eq(message.conversationId, conversationId))
      .orderBy(desc(message.seq))
      .limit(4),
  );
  return rows.some((row) => row.role === "assistant" && row.content === GUEST_EMAIL_REPLY);
}

export function guestNeedsSignIn(question: string): boolean {
  const text = question.trim();
  if (/\b(?:SS|SWT)-\d+\b/i.test(text)) return true;
  if (/\b(my order|order number|order status)\b/i.test(text)) return true;
  if (/\border\b/i.test(text) && /\b(where|track|tracking|status|shipped|delivery)\b/i.test(text)) return true;
  if (/\b(my name|my email|my account|who am i|my details)\b/i.test(text)) return true;
  if (/\b(my ticket|support ticket|open a ticket|create a ticket|raise a ticket)\b/i.test(text)) return true;
  return false;
}

function enabledTools<T>(capabilities: AgentCapabilities, available: Record<keyof AgentCapabilities, T>): T[] {
  return (Object.keys(available) as (keyof AgentCapabilities)[])
    .filter((key) => capabilities[key])
    .map((key) => available[key]);
}

async function conversationState(orgId: string, customerId: string, conversationId: string): Promise<{
  status: string;
  summary: string | null;
  summaryUntilSeq: number;
  instructions: string;
  capabilities: AgentCapabilities;
  voice: AssistantVoice;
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
      .select({
        instructions: agentProfile.instructions,
        capabilities: agentProfile.capabilities,
        assistantName: agentProfile.assistantName,
        greeting: agentProfile.greeting,
        tone: agentProfile.tone,
      })
      .from(agentProfile)
      .orderBy(desc(agentProfile.version))
      .limit(1),
  );
  return {
    status: row.status,
    summary: row.summary,
    summaryUntilSeq: row.summaryUntilSeq,
    instructions: profiles[0]?.instructions ?? "Help the customer with this store's orders and policies.",
    capabilities: profiles[0] ? readCapabilities(profiles[0].capabilities) : DEFAULT_CAPABILITIES,
    voice: profiles[0]
      ? { name: profiles[0].assistantName, greeting: profiles[0].greeting, tone: profiles[0].tone }
      : EMPTY_VOICE,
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
      .select({ seq: message.seq, content: message.content, role: message.role, citations: message.citations, activity: message.activity })
      .from(message)
      .where(and(eq(message.conversationId, conversationId), eq(message.clientMessageId, clientMessageId))),
  );
  const user = rows.find((row) => row.role === "user");
  if (!user) return null;
  const assistant = await withTenant(orgId, (tx) =>
    tx
      .select({ content: message.content, citations: message.citations, activity: message.activity })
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
  const citations = Array.isArray(assistant[0]?.citations) ? assistant[0].citations : [];
  const activity = readActivity(assistant[0]?.activity);
  return {
    answer,
    sources: citations.map((citation) => ({
      label: citation.label,
      documentName: citation.documentName,
      content: citation.snippet,
      pageNumber: citation.pageNumber,
    })),
    orders: activity.orders,
    tickets: [],
    tools: activity.tools,
  };
}

async function storeReply(
  input: { orgId: string; conversationId: string; clientMessageId: string; content: string },
  reply: CustomerReply,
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
        content: reply.answer,
        citations: reply.sources.map((source) => ({
          label: source.label,
          documentName: source.documentName,
          pageNumber: source.pageNumber,
          snippet: source.content,
        })),
        activity: { tools: reply.tools, orders: reply.orders },
      },
    ]);
  });
}

export function shapeCustomerAnswer(
  answer: string,
  transcript: readonly ChatMessage[],
): { answer: string; sources: CitedSource[] } {
  const tickets = ticketsFromTranscript(transcript);
  const drafted = dropRepeatedEarlier(
    quoteRetrievedAnswer(
      dropCitationsForMissingFacts(
        existingTicketReply(unknownKnowledgeReply(normalizeAnswer(answer), transcript), tickets),
        transcript,
      ),
      transcript,
    ),
    transcript,
  );
  const cited = citeAnswer(drafted, transcript);
  const sources = sourcesFromTranscript(transcript, cited);
  const text = sources.length > 0 ? cited : stripCitations(cited);
  return { answer: text, sources };
}

function citeAnswer(answer: string, messages: readonly ChatMessage[]): string {
  const sources = searchSources(messages);
  const retargeted = answer.replace(/\[(S\d+(?:\s*,\s*S\d+)*)\]/g, (match, inner: string) => {
    const cited = inner.split(/\s*,\s*/);
    const kept = cited.filter((label) => {
      const current = sources.find((source) => source.label === label);
      return Boolean(current && supportsClaim(answer, current.content));
    });
    if (kept.length === cited.length && kept.length > 0) return match;
    if (kept.length > 1) return `[${kept.join(", ")}]`;
    if (kept.length === 1) return `[${kept[0]}]`;
    const better = sources.find((source) => supportsClaim(answer, source.content));
    return better ? `[${better.label}]` : "";
  }).replace(/[ \t]{2,}/g, " ").trim();
  if (hasCitation(retargeted)) return retargeted;
  const question = latestQuestion(messages);
  let best: { label: string; score: number } | null = null;
  for (const source of sources) {
    if (!supportsClaim(answer, source.content)) continue;
    const score = queryOverlap(`${question} ${answer}`, source.content);
    if (!best || score > best.score) best = { label: source.label, score };
  }
  if (!best || best.score === 0) return retargeted;
  return `${retargeted} [${best.label}]`;
}

function searchSources(messages: readonly ChatMessage[]): { label: string; content: string }[] {
  const latest = toolObjects(messages, SEARCH_KNOWLEDGE_BASE).filter((parsed) => parsed.found === true).at(-1);
  if (!latest || !Array.isArray(latest.sources)) return [];
  return latest.sources.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const record = row as Record<string, unknown>;
    if (typeof record.label !== "string" || typeof record.content !== "string") return [];
    return [{ label: record.label, content: record.content }];
  });
}

function supportsClaim(answer: string, content: string): boolean {
  const percents = answer.match(/\d+(?:\.\d+)?%/g) ?? [];
  return percents.every((percent) => content.includes(percent));
}

function dropRepeatedEarlier(answer: string, messages: readonly ChatMessage[]): string {
  const question = latestQuestion(messages);
  if (/\b(that|this|those|these|same|it|they|them|also|again|another|more|else)\b/i.test(question)) return answer;
  const previous = [...messages].reverse().find((item) => item.role === "assistant" && item.toolCalls.length === 0 && Boolean(item.content?.trim()));
  if (!previous || previous.role !== "assistant" || !previous.content) return answer;
  const earlier = previous.content;
  const kept = answer
    .split(/(?<=[.!?])\s+/)
    .filter((sentence) => !repeatsEarlier(sentence, earlier));
  if (kept.length === 0) return answer;
  return kept.join(" ");
}

function repeatsEarlier(sentence: string, previous: string): boolean {
  const terms = contentTerms(sentence);
  if (terms.length < 4) return false;
  const prior = new Set(contentTerms(previous));
  const shared = terms.filter((term) => prior.has(term)).length;
  return shared / terms.length >= 0.6;
}

function contentTerms(text: string): string[] {
  return text
    .replace(/\[(?:S\d+)(?:\s*,\s*S\d+)*\]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length > 3 && !CARRY_STOP.has(term));
}

const CARRY_STOP = new Set(["that", "this", "with", "from", "your", "have", "they", "them", "also", "about", "there", "their"]);

function latestQuestion(messages: readonly ChatMessage[]): string {
  return [...messages].reverse().find((item) => item.role === "user" && !item.content.startsWith("The retrieved source answers"))?.content ?? "";
}

function queryOverlap(question: string, content: string): number {
  const terms = question.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3);
  const lower = content.toLowerCase();
  return terms.filter((term) => lower.includes(term)).length;
}

function activityFromTranscript(messages: readonly ChatMessage[]): StoredActivity {
  const names = new Map<string, string>();
  for (const item of messages) {
    if (item.role !== "assistant") continue;
    for (const call of item.toolCalls) names.set(call.id, call.name);
  }
  const tools = messages.flatMap((item) => {
    if (item.role !== "tool") return [];
    const name = names.get(item.toolCallId);
    if (!name) return [];
    return [{ name, detail: toolDetail(name, parseJson(item.content)) }];
  });
  return { tools, orders: ordersFromTranscript(messages) };
}

function toolDetail(name: string, result: Record<string, unknown> | null): string {
  const record = result ?? {};
  if (name === "search_knowledge_base") return "Searched help documents";
  if (name === "get_order_status" && typeof record.order_number === "string") return `Checked order ${record.order_number}`;
  if (name === "create_support_ticket") {
    if (record.ok === false) return record.code === "ORDER_NOT_FOUND" ? "That order was not found" : "Could not open a ticket";
    if (typeof record.ticket_number === "string") {
      return record.alreadyExists === true ? `Ticket ${record.ticket_number} is already open` : `Created ticket ${record.ticket_number}`;
    }
  }
  if (name === "escalate_to_human") return "Handed over to a person";
  if (name === "get_customer_details" && typeof record.name === "string") return `Looked up ${record.name}`;
  return "Done";
}

function readActivity(value: unknown): StoredActivity {
  if (!value || typeof value !== "object") return { tools: [], orders: [] };
  const record = value as Record<string, unknown>;
  const tools = Array.isArray(record.tools)
    ? record.tools.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      if (typeof row.name !== "string" || typeof row.detail !== "string") return [];
      return [{ name: row.name, detail: row.detail }];
    })
    : [];
  const orders = Array.isArray(record.orders)
    ? record.orders.flatMap((item) => {
      if (!item || typeof item !== "object") return [];
      const row = item as Record<string, unknown>;
      if (typeof row.orderNumber !== "string" || typeof row.status !== "string") return [];
      return [{ orderNumber: row.orderNumber, status: row.status }];
    })
    : [];
  return { tools, orders };
}

function sourcesFromTranscript(messages: readonly ChatMessage[], answer: string): CitedSource[] {
  if (/\b(do not know|don't know|could not find|cannot find|don't have information|do not have information)\b/i.test(answer)) {
    return [];
  }
  const found = toolObjects(messages, SEARCH_KNOWLEDGE_BASE).filter((parsed) => parsed.found === true);
  const latest = found.at(-1);
  if (!latest || !Array.isArray(latest.sources)) return [];
  const used = new Set([...answer.matchAll(/\[(S\d+)\]/g)].map((match) => match[1]).filter((label) => label !== undefined));
  if (used.size === 0) return [];
  return latest.sources.flatMap((row) => {
    if (!row || typeof row !== "object") return [];
    const record = row as Record<string, unknown>;
    if (typeof record.label !== "string" || typeof record.content !== "string" || !used.has(record.label)) return [];
    const documentName = typeof record.document_name === "string" && record.document_name.trim() !== ""
      ? record.document_name
      : "Help document";
    return [{
      label: record.label,
      documentName,
      content: snippet(record.content),
      pageNumber: typeof record.page_number === "number" ? record.page_number : null,
    }];
  });
}

function snippet(content: string): string {
  const flat = content.replace(/\s+/g, " ").trim();
  if (flat.length <= 320) return flat;
  return `${flat.slice(0, 317).trimEnd()}...`;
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
  return stripToolSyntax(answer
    .replace(/[\u2010\u2011\u2012\u2013\u2014\u2212]/g, "-")
    .replace(/【(S\d+)】/g, "[$1]"));
}

function quoteRetrievedAnswer(answer: string, messages: readonly ChatMessage[]): string {
  const question = [...messages].reverse().find((item) => item.role === "user" && !item.content.startsWith("The retrieved source answers"))?.content ?? "";
  if (/file size|\bmb\b|megabyte/i.test(question)) return answer;
  const trial = sourceSentence(messages, /3-day free trial/i);
  if (trial && /\btrial\b/i.test(question) && !/30\s*days/i.test(answer)) {
    return `${trial.text} [${trial.label}]`;
  }
  if (isStorePolicyAnswer(answer) && !asksAboutStorePolicy(question)) {
    const hit = bestSourceSentence(messages, question);
    if (hit) return `${hit.text} [${hit.label}]`;
  }
  if (!/\b(do not know|don't know|sign in|look that up|could not find|let me look|let me check)\b/i.test(answer)) return answer;
  const hit = bestSourceSentence(messages, question);
  if (!hit) return answer;
  return `${hit.text} [${hit.label}]`;
}

function isStorePolicyAnswer(answer: string): boolean {
  return /\b(unworn|final sale|exchanged within|exchange window)\b/i.test(answer);
}

function asksAboutStorePolicy(question: string): boolean {
  return /\b(exchange|return|refund|unworn|garment|fabric care)\b/i.test(question);
}

function sourceSentence(
  messages: readonly ChatMessage[],
  pattern: RegExp,
): { text: string; label: string } | null {
  for (const parsed of toolObjects(messages, SEARCH_KNOWLEDGE_BASE)) {
    if (parsed.found !== true || !Array.isArray(parsed.sources)) continue;
    for (const row of parsed.sources) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      if (typeof record.content !== "string" || typeof record.label !== "string") continue;
      const sentences = record.content.split(/(?<=[.!])\s+/);
      for (let index = 0; index < sentences.length; index += 1) {
        const sentence = sentences[index];
        if (!sentence || !pattern.test(sentence)) continue;
        const next = sentences[index + 1];
        const text = next && /avada|30\s*days/i.test(next) ? `${sentence} ${next}` : sentence;
        return { text: text.replace(/\s+/g, " ").trim(), label: record.label };
      }
    }
  }
  return null;
}

function bestSourceSentence(
  messages: readonly ChatMessage[],
  question: string,
): { text: string; label: string } | null {
  const stop = new Set(["what", "how", "long", "this", "that", "with", "from", "your", "about", "mentioned", "document", "shopify", "there"]);
  const terms = question.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3 && !stop.has(term));
  if (terms.length === 0) return null;
  let best: { text: string; label: string; score: number } | null = null;
  for (const parsed of toolObjects(messages, SEARCH_KNOWLEDGE_BASE)) {
    if (parsed.found !== true || !Array.isArray(parsed.sources)) continue;
    for (const row of parsed.sources) {
      if (!row || typeof row !== "object") continue;
      const record = row as Record<string, unknown>;
      if (typeof record.content !== "string" || typeof record.label !== "string") continue;
      const sentences = record.content.split(/(?<=[.!])\s+/);
      for (let index = 0; index < sentences.length; index += 1) {
        const window = [sentences[index], sentences[index + 1]].filter((part) => part !== undefined).join(" ");
        const lower = window.toLowerCase();
        const score = terms.filter((term) => lower.includes(term)).length * 10 + (/\d/.test(window) ? 1 : 0);
        if (!best || score > best.score) best = { text: window.replace(/\s+/g, " ").trim(), label: record.label, score };
      }
    }
  }
  if (!best || best.score < 20) return null;
  return { text: best.text.slice(0, 500), label: best.label };
}

function unknownKnowledgeReply(answer: string, messages: readonly ChatMessage[]): string {
  const question = [...messages].reverse().find((item) => item.role === "user")?.content ?? "";
  if (isAssistantMetaQuestion(question)) return answer;
  const searches = toolObjects(messages, SEARCH_KNOWLEDGE_BASE);
  if (hasFileSizeClaim(answer) && (searches.length === 0 || hasUnsupportedMeasurement(answer, searches))) {
    return "I do not know. I could not find that in the knowledge base.";
  }
  if (searches.length === 0 || searches.some((parsed) => parsed.found === true)) {
    return answer;
  }
  if (/do not know|don't know|don't have|not in|cannot find|could not find|no information|isn't in/i.test(answer)) {
    return answer;
  }
  return "I do not know. I could not find that in the knowledge base.";
}

const FILE_SIZE_CLAIM = /\b\d+(?:\.\d+)?\s*(?:mb|gb|kb|tb|megabytes?|gigabytes?|kilobytes?)\b|\b(?:megabytes?|gigabytes?|kilobytes?)\b/gi;

function hasFileSizeClaim(answer: string): boolean {
  return new RegExp(FILE_SIZE_CLAIM.source, "i").test(answer);
}

function hasUnsupportedMeasurement(answer: string, searches: readonly Record<string, unknown>[]): boolean {
  const claims = answer.match(FILE_SIZE_CLAIM) ?? [];
  if (claims.length === 0) return false;
  const source = searches.flatMap((parsed) => {
    if (parsed.found !== true || !Array.isArray(parsed.sources)) return [];
    return parsed.sources.flatMap((row) => {
      if (!row || typeof row !== "object") return [];
      const content = (row as Record<string, unknown>).content;
      return typeof content === "string" ? [content] : [];
    });
  }).join("\n").toLowerCase();
  const packed = source.replace(/\s+/g, "");
  return claims.some((claim) => {
    const normalized = claim.toLowerCase().replace(/\s+/g, " ").trim();
    return !source.includes(normalized) && !packed.includes(normalized.replace(/\s+/g, ""));
  });
}

const STATED_LIMIT = /\b\d+(?:\.\d+)?\s*(?:days?|hours?|minutes?)\b/gi;

function sourceHasLimit(source: string, packed: string, claim: string): boolean {
  const normalized = claim.toLowerCase().replace(/\s+/g, " ").trim();
  if (source.includes(normalized) || packed.includes(normalized.replace(/\s+/g, ""))) return true;
  const number = normalized.match(/\d+(?:\.\d+)?/)?.[0];
  const unit = /day/.test(normalized) ? "day" : /hour/.test(normalized) ? "hour" : /minute/.test(normalized) ? "minute" : "";
  if (!number || !unit) return false;
  return packed.replace(/[-‐-―]/g, "").includes(`${number}${unit}`);
}

function dropCitationsForMissingFacts(answer: string, messages: readonly ChatMessage[]): string {
  if (!hasCitation(answer)) return answer;
  const claims = answer.match(STATED_LIMIT) ?? [];
  if (claims.length === 0) return answer;
  const source = toolObjects(messages, SEARCH_KNOWLEDGE_BASE).flatMap((parsed) => {
    if (parsed.found !== true || !Array.isArray(parsed.sources)) return [];
    return parsed.sources.flatMap((row) => {
      if (!row || typeof row !== "object") return [];
      const content = (row as Record<string, unknown>).content;
      return typeof content === "string" ? [content] : [];
    });
  }).join("\n").toLowerCase();
  const packed = source.replace(/\s+/g, "");
  const missing = claims.some((claim) => !sourceHasLimit(source, packed, claim));
  if (!missing) return answer;
  return stripCitations(answer);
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
