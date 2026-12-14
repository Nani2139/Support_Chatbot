import type { AssistantMessage, ChatMessage } from "../llm/types.js";
import { executeToolCall, type Tool } from "../tools/tool.js";

export async function applyToolResults(
  messages: readonly ChatMessage[],
  assistant: AssistantMessage,
  tools: readonly Tool[],
  onTool?: (event: { phase: "start" | "end"; name: string; result?: string }) => void,
): Promise<ChatMessage[]> {
  const results: ChatMessage[] = [];
  for (const call of assistant.toolCalls) {
    onTool?.({ phase: "start", name: call.name });
    const content = await executeToolCall(call, tools);
    onTool?.({ phase: "end", name: call.name, result: content });
    results.push({
      role: "tool",
      toolCallId: call.id,
      content,
    });
  }
  return [...messages, assistant, ...results];
}
