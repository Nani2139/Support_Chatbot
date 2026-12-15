import type { AssistantMessage } from "./types.js";

/** A completion the customer cannot use: no text and no tool call. */
export function isEmptyCompletion(message: AssistantMessage): boolean {
  return message.toolCalls.length === 0 && (message.content?.trim() ?? "") === "";
}
