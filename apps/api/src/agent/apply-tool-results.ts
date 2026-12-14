import type { AssistantMessage, ChatMessage } from "../llm/types.js";
import { executeToolCall, type Tool } from "../tools/tool.js";

export async function applyToolResults(
  messages: readonly ChatMessage[],
  assistant: AssistantMessage,
  tools: readonly Tool[],
): Promise<ChatMessage[]> {
  const results: ChatMessage[] = [];
  for (const call of assistant.toolCalls) {
    results.push({
      role: "tool",
      toolCallId: call.id,
      content: await executeToolCall(call, tools),
    });
  }
  return [...messages, assistant, ...results];
}
