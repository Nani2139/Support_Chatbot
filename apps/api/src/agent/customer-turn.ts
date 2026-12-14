import { RateLimitedError } from "../llm/errors.js";
import type { AssistantMessage, ChatClient, ChatMessage, ChatRequest } from "../llm/types.js";
import type { Tool } from "../tools/tool.js";
import { applyToolResults } from "./apply-tool-results.js";
import { CitationStream, dropUnknownCitations } from "./citations.js";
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
  outputTokens?: number;
  onToken?: (text: string) => void;
  onTool?: (event: { phase: "start" | "end"; name: string; result?: string }) => void;
}): Promise<CustomerTurnResult> {
  const deadline = Date.now() + TURN_DEADLINE_MS;
  let messages = input.messages;
  let streamed = false;

  for (let call = 0; call < MAX_MODEL_CALLS; call += 1) {
    if (Date.now() > deadline) {
      throw new Error("Customer turn exceeded 45s");
    }

    const labels = citationLabels(messages);
    const request: ChatRequest = {
      messages,
      tools: input.tools.map((tool) => tool.definition),
      ...(input.outputTokens ? { maxCompletionTokens: input.outputTokens } : {}),
    };
    let assistant: AssistantMessage;
    try {
      assistant = await completePrimary(input.primary, request, labels, input.onToken, () => {
        streamed = true;
      });
    } catch (error) {
      if (!(error instanceof RateLimitedError) || streamed) throw error;
      const fallback = await completeWithFallback({
        fallback: input.fallback,
        messages,
        tools: input.tools,
        onTool: input.onTool,
      });
      const answer = dropUnknownCitations(fallback.answer, labels);
      input.onToken?.(answer);
      return {
        answer,
        answeredBy: "fallback",
        fallbackMode: fallback.mode,
        transcriptBeforeAnswer: messages,
      };
    }

    if (assistant.toolCalls.length === 0) {
      const answer = dropUnknownCitations(assistant.content?.trim() ?? "", citationLabels(messages));
      if (!answer) throw new Error("Model returned an empty answer");
      return { answer, answeredBy: "primary", transcriptBeforeAnswer: messages };
    }

    messages = await applyToolResults(messages, assistant, input.tools, input.onTool);
  }

  throw new Error(`Tool loop exceeded ${MAX_MODEL_CALLS} model calls`);
}

async function completePrimary(
  primary: ChatClient,
  request: ChatRequest,
  labels: ReadonlySet<string>,
  onToken: ((text: string) => void) | undefined,
  markStreamed: () => void,
): Promise<AssistantMessage> {
  if (!onToken || !primary.stream) return primary.complete(request);
  const filter = new CitationStream(labels);
  const assistant = await primary.stream(request, (text) => {
    const visible = filter.push(text);
    if (!visible) return;
    markStreamed();
    onToken(visible);
  });
  if (assistant.toolCalls.length === 0) {
    const tail = filter.flush();
    if (tail) {
      markStreamed();
      onToken(tail);
    }
  }
  return assistant;
}

function citationLabels(messages: readonly ChatMessage[]): Set<string> {
  const labels = new Set<string>();
  for (const message of messages) {
    if (message.role !== "tool") continue;
    const match = message.content.matchAll(/"label"\s*:\s*"(S\d+)"/g);
    for (const found of match) {
      const label = found[1];
      if (label) labels.add(label);
    }
  }
  return labels;
}
