import { isEmptyCompletion } from "../llm/empty-completion.js";
import { ToolTranscriptRejectedError } from "../llm/errors.js";
import type { AssistantMessage, ChatClient, ChatMessage, ChatRequest } from "../llm/types.js";
import type { Tool } from "../tools/tool.js";
import { applyToolResults } from "./apply-tool-results.js";
import { toPlainToolContext } from "./plain-tool-context.js";

export type FallbackMode = "replay" | "plain-context";

export interface FallbackCompletion {
  answer: string;
  mode: FallbackMode;
  transcript: ChatMessage[];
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
  signal?: AbortSignal;
}): Promise<FallbackCompletion> {
  const definitions = input.tools.map((tool) => tool.definition);
  let first: AssistantMessage;
  try {
    first = await completeOnce(input.fallback, {
      messages: [...input.messages],
      tools: definitions,
      signal: input.signal,
    });
  } catch (error) {
    if (!(error instanceof ToolTranscriptRejectedError)) throw error;
    const message = await completeOnce(input.fallback, {
      messages: toPlainToolContext(input.messages),
      signal: input.signal,
    });
    return {
      answer: requireAnswer(message),
      mode: "plain-context",
      transcript: [...input.messages],
      replayError: error.message,
    };
  }
  if (first.toolCalls.length === 0) {
    return { answer: requireAnswer(first), mode: "replay", transcript: [...input.messages] };
  }
  const transcript = await applyToolResults(input.messages, first, input.tools, input.onTool);
  try {
    const second = await completeOnce(input.fallback, {
      messages: transcript,
      tools: definitions,
      signal: input.signal,
    });
    return { answer: requireAnswer(second), mode: "replay", transcript };
  } catch (error) {
    if (!(error instanceof ToolTranscriptRejectedError)) throw error;
    const message = await completeOnce(input.fallback, {
      messages: toPlainToolContext(transcript),
      signal: input.signal,
    });
    return {
      answer: requireAnswer(message),
      mode: "plain-context",
      transcript,
      replayError: error.message,
    };
  }
}

/** One retry when the model returns no text and no tool call. */
async function completeOnce(client: ChatClient, request: ChatRequest): Promise<AssistantMessage> {
  const first = await client.complete(request);
  if (!isEmptyCompletion(first)) return first;
  return client.complete(request);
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
