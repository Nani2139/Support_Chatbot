import { and, asc, eq, gt } from "drizzle-orm";
import { Queue } from "bullmq";
import { z } from "zod";
import { estimateTokens, groupMessages, SUMMARY_TOKEN_TRIGGER, takeRecentGroups } from "../agent/memory.js";
import { loadLlmConfig } from "../config/llm-config.js";
import { conversation, message } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import { GeminiChatClient } from "../llm/gemini-chat-client.js";
import type { ChatMessage } from "../llm/types.js";
import { SUMMARY_QUEUE } from "../queues.js";

export const summaryJobSchema = z.object({
  orgId: z.uuid(),
  conversationId: z.uuid(),
});

let queue: Queue | undefined;

export async function enqueueSummary(
  redisUrl: string,
  data: { orgId: string; conversationId: string },
): Promise<void> {
  const parsed = summaryJobSchema.parse(data);
  const summaryQueue = getSummaryQueue(redisUrl);
  const jobId = `summary-${parsed.conversationId}`;
  const existing = await summaryQueue.getJob(jobId);
  if (existing) {
    const state = await existing.getState();
    if (state === "active") return;
    try {
      await existing.remove();
    } catch {
      return;
    }
  }
  await summaryQueue.add("summary", parsed, {
    jobId,
    attempts: 3,
    backoff: { type: "exponential", delay: 2000 },
    removeOnComplete: 100,
  });
}

export async function closeSummaryQueue(): Promise<void> {
  const current = queue;
  queue = undefined;
  if (current) await current.close();
}

export async function processSummaryJob(data: { orgId: string; conversationId: string }): Promise<void> {
  const parsed = summaryJobSchema.parse(data);
  const loaded = await loadOlderTranscript(parsed.orgId, parsed.conversationId);
  if (!loaded || estimateTokens(loaded.transcript) < SUMMARY_TOKEN_TRIGGER) return;
  const llm = loadLlmConfig();
  const client = new GeminiChatClient({ apiKey: llm.geminiApiKey, model: llm.fallbackModel });
  const completion = await client.complete({
    maxCompletionTokens: 400,
    messages: [
      {
        role: "system",
        content:
          "Summarize this support conversation in under 200 words. Keep order numbers, ticket outcomes, and decisions. Do not invent facts.",
      },
      {
        role: "user",
        content: loaded.previousSummary
          ? `Previous summary:\n${loaded.previousSummary}\n\nNew messages:\n${loaded.transcript}`
          : loaded.transcript,
      },
    ],
  });
  const summary = completion.content?.trim();
  if (!summary) return;
  await withTenant(parsed.orgId, (tx) =>
    tx
      .update(conversation)
      .set({ summary, summaryUntilSeq: loaded.untilSeq })
      .where(and(eq(conversation.id, parsed.conversationId), eq(conversation.summaryUntilSeq, loaded.previousUntil))),
  );
}

async function loadOlderTranscript(
  orgId: string,
  conversationId: string,
): Promise<{ transcript: string; untilSeq: number; previousSummary: string | null; previousUntil: number } | null> {
  return withTenant(orgId, async (tx) => {
    const conversations = await tx
      .select({ summary: conversation.summary, summaryUntilSeq: conversation.summaryUntilSeq })
      .from(conversation)
      .where(eq(conversation.id, conversationId));
    const current = conversations[0];
    if (!current) return null;
    const rows = await tx
      .select({ seq: message.seq, role: message.role, content: message.content })
      .from(message)
      .where(and(eq(message.conversationId, conversationId), gt(message.seq, current.summaryUntilSeq)))
      .orderBy(asc(message.seq));
    const chat: Array<{ seq: number; message: ChatMessage }> = [];
    for (const row of rows) {
      if (row.role === "user") chat.push({ seq: row.seq, message: { role: "user", content: row.content } });
      if (row.role === "assistant") {
        chat.push({ seq: row.seq, message: { role: "assistant", content: row.content, toolCalls: [] } });
      }
    }
    const groups = groupMessages(chat.map((item) => item.message));
    const recent = takeRecentGroups(groups, 1_500);
    const olderCount = groups.length - recent.length;
    const older = chat.slice(0, olderCount);
    const untilSeq = older.at(-1)?.seq;
    if (!untilSeq) return null;
    const transcript = older
      .map((item) => `${item.message.role}: ${item.message.content ?? ""}`)
      .join("\n");
    return {
      transcript,
      untilSeq,
      previousSummary: current.summary,
      previousUntil: current.summaryUntilSeq,
    };
  });
}

function getSummaryQueue(redisUrl: string): Queue {
  queue ??= new Queue(SUMMARY_QUEUE, {
    connection: { url: redisUrl, maxRetriesPerRequest: null },
  });
  return queue;
}

export function olderTranscriptTokens(messages: readonly ChatMessage[]): number {
  const groups = groupMessages(messages);
  const recent = takeRecentGroups(groups, 1_500);
  return groups.slice(0, groups.length - recent.length).reduce((sum, group) => sum + group.tokens, 0);
}
