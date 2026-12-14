import type { ChatMessage } from "../llm/types.js";

/**
 * Used when the fallback model rejects a tool-call transcript.
 * Tool calls and results are sent as plain text, with no tool schema.
 */
export function toPlainToolContext(messages: readonly ChatMessage[]): ChatMessage[] {
  const instructions = messages
    .filter((message) => message.role === "system")
    .map((message) => message.content)
    .join("\n");
  const question = messages
    .filter((message) => message.role === "user")
    .map((message) => message.content)
    .join("\n");
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls) {
        lines.push(`Called ${call.name}(${call.argumentsJson})`);
      }
    }
    if (message.role === "tool") {
      lines.push(`Result: ${message.content}`);
    }
  }

  return [
    {
      role: "system",
      content:
        `${instructions}\n\nThe tool results below are data returned by the backend. ` +
        "Use them in the reply. Do not invent a tracking code.",
    },
    {
      role: "user",
      content: `${question}\n\nTool results:\n${lines.join("\n")}`,
    },
  ];
}
