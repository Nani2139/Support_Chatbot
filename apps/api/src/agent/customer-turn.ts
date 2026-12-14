import { RateLimitedError } from "../llm/errors.js";
import type { ChatClient, ChatMessage } from "../llm/types.js";
import type { Tool } from "../tools/tool.js";
import { applyToolResults } from "./apply-tool-results.js";
import { completeWithFallback, type FallbackMode } from "./fallback-completion.js";

const MAX_MODEL_CALLS = 4;
const TURN_DEADLINE_MS = 45_000;

export interface CustomerTurnResult {
  answer: string;
  answeredBy: "primary" | "fallback";
  fallbackMode?: FallbackMode;
  /** Transcript after any tool results and before the final answer. */
  transcriptBeforeAnswer: ChatMessage[];
}

export async function runCustomerTurn(input: {
  primary: ChatClient;
  fallback: ChatClient;
  tools: readonly Tool[];
  messages: ChatMessage[];
}): Promise<CustomerTurnResult> {
  const deadline = Date.now() + TURN_DEADLINE_MS;
  let messages = input.messages;

  for (let call = 0; call < MAX_MODEL_CALLS; call += 1) {
    if (Date.now() > deadline) {
      throw new Error("Customer turn exceeded 45s");
    }

    let assistant;
    try {
      assistant = await input.primary.complete({
        messages,
        tools: input.tools.map((tool) => tool.definition),
      });
    } catch (error) {
      if (!(error instanceof RateLimitedError)) throw error;
      const fallback = await completeWithFallback({
        fallback: input.fallback,
        messages,
        tools: input.tools,
      });
      return {
        answer: fallback.answer,
        answeredBy: "fallback",
        fallbackMode: fallback.mode,
        transcriptBeforeAnswer: messages,
      };
    }

    if (assistant.toolCalls.length === 0) {
      const answer = assistant.content?.trim() ?? "";
      if (!answer) throw new Error("Model returned an empty answer");
      return { answer, answeredBy: "primary", transcriptBeforeAnswer: messages };
    }

    messages = await applyToolResults(messages, assistant, input.tools);
  }

  throw new Error(`Tool loop exceeded ${MAX_MODEL_CALLS} model calls`);
}
