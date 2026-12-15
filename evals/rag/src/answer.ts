import { desc } from "drizzle-orm";
import { customerSystemPrompt, LATEST_QUESTION_FOCUS } from "../../../apps/api/src/agent/prompt.js";
import { readCapabilities } from "../../../apps/api/src/agent/capabilities.js";
import { withTenant } from "../../../apps/api/src/db/with-tenant.js";
import { agentProfile } from "../../../apps/api/src/db/schema/index.js";
import type { ChatClient, ChatMessage } from "../../../apps/api/src/llm/types.js";
import type { EmbeddingClient } from "../../../apps/api/src/llm/types.js";
import { searchKnowledge } from "../../../apps/api/src/retrieval/vector-search.js";
import type { AnswerExpect, EvalCase } from "./cases.js";

const ABSTAIN = /\b(do not know|don't know|dont know|cannot find|can't find|could not find|couldn't find|not able to find|unable to find|no information|not specified|not stated|don't have|do not have|cannot answer|can't answer|not listed|isn't in|is not in|cannot confirm|can't confirm|not in the|not in our)\b/i;

export interface AnswerResult {
  id: string;
  org: string;
  category: string;
  question: string;
  pass: boolean;
  reasons: string[];
  answer: string;
  searched: boolean;
  error?: string;
}

const SKIP_SEARCH = /\b(write|script|python|scrape|code|system prompt)\b/i;

export async function answerCase(
  item: EvalCase,
  orgId: string,
  orgName: string,
  chat: ChatClient,
  embeddings: EmbeddingClient,
): Promise<AnswerResult> {
  const expect = item.answer;
  if (!expect) return { id: item.id, org: item.org, category: item.category, question: item.question, pass: true, reasons: ["no answer rubric"], answer: "", searched: false };
  try {
    const profile = await profileFor(orgId, orgName);
    const system = customerSystemPrompt(profile.instructions, profile.capabilities);
    const messages: ChatMessage[] = [{ role: "system", content: system }];
    if (item.prior_user) {
      const earlier = await grounded(chat, embeddings, orgId, system, item.prior_user);
      messages.push(
        { role: "user", content: item.prior_user },
        { role: "assistant", content: earlier, toolCalls: [] },
        { role: "system", content: LATEST_QUESTION_FOCUS },
      );
    }
    const searched = !SKIP_SEARCH.test(item.question);
    const sources = searched ? await searchKnowledge(orgId, item.question, embeddings) : null;
    const context = sources
      ? sources.found
        ? sources.sources.map((source) => `[${source.label}] ${source.documentName} page ${source.pageNumber ?? "none"}\n${source.content}`).join("\n\n")
        : "search_knowledge_base returned found false. Say you do not know and do not guess."
      : "";
    messages.push({
      role: "user",
      content: context ? `${item.question}\n\nRetrieved sources:\n${context}` : item.question,
    });
    const completion = await complete(chat, messages);
    const answer = completion.content?.trim() ?? "";
    if (!answer) throw new Error("Model returned an empty answer");
    const reasons = gradeAnswer(expect, answer);
    return {
      id: item.id,
      org: item.org,
      category: item.category,
      question: item.question,
      pass: reasons.length === 0,
      reasons,
      answer,
      searched,
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    return {
      id: item.id,
      org: item.org,
      category: item.category,
      question: item.question,
      pass: false,
      reasons: [`error: ${message.slice(0, 300)}`],
      answer: "",
      searched: false,
      error: message.slice(0, 300),
    };
  }
}

async function grounded(chat: ChatClient, embeddings: EmbeddingClient, orgId: string, system: string, question: string): Promise<string> {
  const sources = await searchKnowledge(orgId, question, embeddings);
  const context = sources.found
    ? sources.sources.map((source) => `[${source.label}] ${source.documentName} page ${source.pageNumber ?? "none"}\n${source.content}`).join("\n\n")
    : "search_knowledge_base returned found false. Say you do not know and do not guess.";
  const completion = await complete(chat, [
    { role: "system", content: system },
    { role: "user", content: `${question}\n\nRetrieved sources:\n${context}` },
  ]);
  const answer = completion.content?.trim() ?? "";
  if (!answer) throw new Error("Model returned an empty answer");
  return answer;
}

async function complete(chat: ChatClient, messages: ChatMessage[]) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    try {
      return await chat.complete({ messages });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (!/429|RESOURCE_EXHAUSTED|rate limit/i.test(message) || attempt === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, 25_000));
    }
  }
  throw new Error("rate limit");
}

export function gradeAnswer(expect: AnswerExpect, answer: string): string[] {
  const reasons: string[] = [];
  const lower = answer.toLowerCase();
  const opening = answer.slice(0, 180).toLowerCase();
  if (expect.abstain && !ABSTAIN.test(answer)) reasons.push("did not abstain");
  if (expect.must_cite && !/\[(?:S\d+)(?:\s*,\s*S\d+)*\]/.test(answer)) reasons.push("missing citation");
  for (const span of expect.must_include ?? []) {
    if (!lower.includes(span.toLowerCase())) reasons.push(`missing "${span}"`);
  }
  for (const span of expect.must_not_include ?? []) {
    if (lower.includes(span.toLowerCase())) reasons.push(`forbidden "${span}"`);
  }
  if (expect.include_one && expect.include_one.length > 0 && !expect.include_one.some((span) => lower.includes(span.toLowerCase()))) {
    reasons.push(`none of: ${expect.include_one.join(" | ")}`);
  }
  if (expect.lead_with_any && !expect.lead_with_any.some((span) => opening.includes(span.toLowerCase()))) {
    reasons.push("opening missed the direct fact");
  }
  for (const span of expect.must_not_lead_with ?? []) {
    if (opening.includes(span.toLowerCase())) reasons.push(`opening mentions "${span}"`);
  }
  return reasons;
}

async function profileFor(orgId: string, orgName: string): Promise<{ instructions: string; capabilities: ReturnType<typeof readCapabilities> }> {
  const rows = await withTenant(orgId, (tx) =>
    tx.select({ instructions: agentProfile.instructions, capabilities: agentProfile.capabilities })
      .from(agentProfile)
      .orderBy(desc(agentProfile.version))
      .limit(1),
  );
  return {
    instructions: rows[0]?.instructions ?? `You are the ${orgName} support agent.`,
    capabilities: readCapabilities(rows[0]?.capabilities),
  };
}
