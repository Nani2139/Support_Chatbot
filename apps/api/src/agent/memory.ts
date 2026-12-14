import type { ChatMessage } from "../llm/types.js";

export const HISTORY_TOKEN_BUDGET = 1_500;
export const SUMMARY_TOKEN_TRIGGER = 3_000;
export const OUTPUT_TOKEN_BUDGET = 700;

export function estimateTokens(text: string): number {
  return Math.ceil(text.length / 4);
}

export interface MemoryGroup {
  messages: ChatMessage[];
  tokens: number;
}

export function groupMessages(messages: readonly ChatMessage[]): MemoryGroup[] {
  const groups: MemoryGroup[] = [];
  for (let index = 0; index < messages.length; index += 1) {
    const current = messages[index];
    if (!current) continue;
    if (current.role === "assistant" && current.toolCalls.length > 0) {
      const bundled: ChatMessage[] = [current];
      let tokens = estimateTokens(current.content ?? "");
      for (const call of current.toolCalls) tokens += estimateTokens(call.name) + estimateTokens(call.argumentsJson);
      while (messages[index + 1]?.role === "tool") {
        index += 1;
        const tool = messages[index];
        if (!tool || tool.role !== "tool") break;
        bundled.push(tool);
        tokens += estimateTokens(tool.content);
      }
      groups.push({ messages: bundled, tokens });
      continue;
    }
    const text =
      current.role === "assistant" ? (current.content ?? "") : current.role === "tool" ? current.content : current.content;
    groups.push({ messages: [current], tokens: estimateTokens(text) });
  }
  return groups;
}

export function takeRecentGroups(groups: readonly MemoryGroup[], budget: number): MemoryGroup[] {
  const selected: MemoryGroup[] = [];
  let used = 0;
  for (let index = groups.length - 1; index >= 0; index -= 1) {
    const group = groups[index];
    if (!group) continue;
    if (selected.length > 0 && used + group.tokens > budget) break;
    selected.push(group);
    used += group.tokens;
  }
  return selected.reverse();
}
