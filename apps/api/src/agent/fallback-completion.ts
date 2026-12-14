import { ToolTranscriptRejectedError } from "../llm/errors.js";
import type { AssistantMessage, ChatClient, ChatMessage, ToolDefinition } from "../llm/types.js";
import type { Tool } from "../tools/tool.js";
import { applyToolResults } from "./apply-tool-results.js";
import { toPlainToolContext } from "./plain-tool-context.js";

export type FallbackMode = "replay" | "plain-context";

export interface FallbackCompletion {
  answer: string;
  mode: FallbackMode;
  /** Set when the tool transcript was rejected and plain context was used. */
  replayError?: string;
}

/**
 * Finish a turn on the fallback model after the primary provider fails
 * before any customer-facing token. Replay the tool transcript first.
 * If that transcript is rejected, send the same tool results as plain text.
 */
export async function completeWithFallback(input: {
  fallback: ChatClient;
  messages: readonly ChatMessage[];
  tools: readonly Tool[];
  onTool?: (event: { phase: "start" | "end"; name: string; result?: string }) => void;
}): Promise<FallbackCompletion> {
  const definitions = input.tools.map((tool) => tool.definition);
  try {
    const answer = await answerFromReplay(input.fallback, input.messages, definitions, input.tools, input.onTool);
    return { answer, mode: "replay" };
  } catch (error) {
    if (!(error instanceof ToolTranscriptRejectedError)) throw error;
    const message = await input.fallback.complete({
      messages: toPlainToolContext(input.messages),
    });
    return {
      answer: requireAnswer(message),
      mode: "plain-context",
      replayError: error.message,
    };
  }
}

async function answerFromReplay(
  fallback: ChatClient,
  messages: readonly ChatMessage[],
  definitions: ToolDefinition[],
  tools: readonly Tool[],
  onTool?: (event: { phase: "start" | "end"; name: string; result?: string }) => void,
): Promise<string> {
  const first = await fallback.complete({ messages: [...messages], tools: definitions });
  if (first.toolCalls.length === 0) {
    return requireAnswer(first);
  }
  const second = await fallback.complete({
    messages: await applyToolResults(messages, first, tools, onTool),
    tools: definitions,
  });
  return requireAnswer(second);
}

function requireAnswer(message: AssistantMessage): string {
  if (message.toolCalls.length > 0) {
    throw new Error("Fallback model called a tool instead of answering");
  }
  const answer = message.content?.trim() ?? "";
  if (!answer) {
    throw new Error("Fallback model returned an empty answer");
  }
  return answer;
}
