import { isEmptyCompletion } from "../llm/empty-completion.js";
import { RateLimitedError } from "../llm/errors.js";
import type { AssistantMessage, ChatClient, ChatMessage, ChatRequest } from "../llm/types.js";
import type { Tool } from "../tools/tool.js";
import { applyToolResults } from "./apply-tool-results.js";
import { CitationStream, dropUnknownCitations, hasCitation } from "./citations.js";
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
  signal?: AbortSignal;
}): Promise<CustomerTurnResult> {
  const deadline = Date.now() + TURN_DEADLINE_MS;
  let messages = input.messages;
  let streamed = false;
  const tools = input.tools;
  let nudged = false;

  for (let call = 0; call < MAX_MODEL_CALLS; call += 1) {
    if (Date.now() > deadline) {
      throw new Error("Customer turn exceeded 45s");
    }

    const labels = citationLabels(messages);
    const request: ChatRequest = {
      messages,
      tools: tools.map((tool) => tool.definition),
      ...(input.outputTokens ? { maxCompletionTokens: input.outputTokens } : {}),
      signal: input.signal,
    };
    let assistant: AssistantMessage;
    try {
      assistant = await completePrimary(input.primary, request, labels, input.onToken, () => {
        streamed = true;
      });
      if (isEmptyCompletion(assistant) && !streamed) {
        assistant = await completePrimary(input.primary, request, labels, input.onToken, () => {
          streamed = true;
        });
      }
    } catch (error) {
      if (!(error instanceof RateLimitedError) || streamed) throw error;
      return finishWithFallback(input, messages, tools, labels);
    }
    if (isEmptyCompletion(assistant)) {
      if (streamed) throw new Error("Model returned an empty answer");
      return finishWithFallback(input, messages, tools, labels);
    }

    if (assistant.toolCalls.length === 0) {
      const answer = dropUnknownCitations(assistant.content?.trim() ?? "", citationLabels(messages));
      if (!answer) throw new Error("Model returned an empty answer");
      // Citation guardrail, not tool selection. The model already chose whether to search.
      // If it retrieved a source and then refused or dodged that source, one follow-up
      // asks it to answer from the matching passage. This does not add or remove tools.
      const passage = matchingPassage(messages, latestUserText(messages));
      if (!nudged && call < MAX_MODEL_CALLS - 1 && passage && (refusedDespiteSources(answer) || avoidedTheSource(answer))) {
        nudged = true;
        messages = [
          ...messages,
          { role: "assistant", content: answer, toolCalls: [] },
          {
            role: "user",
            content: `The retrieved source answers the latest question. Use this passage and cite [S#]: "${passage}" Do not mention sign-in or a policy the customer did not ask about.`,
          },
        ];
        continue;
      }
      return { answer, answeredBy: "primary", transcriptBeforeAnswer: messages };
    }

    messages = await applyToolResults(messages, assistant, tools, input.onTool);
  }

  throw new Error(`Tool loop exceeded ${MAX_MODEL_CALLS} model calls`);
}

function latestUserText(messages: readonly ChatMessage[]): string {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role === "user") return message.content;
  }
  return "";
}

function avoidedTheSource(answer: string): boolean {
  return /\b(let me (?:look|check)|look that up|looking that up|sign in|i'll check|i will check|check your account)\b/i.test(answer);
}

function refusedDespiteSources(answer: string): boolean {
  if (hasCitation(answer)) return false;
  return /\b(do not know|don't know|do not have|don't have|could not find|cannot find|not sure)\b/i.test(answer);
}

function matchingPassage(messages: readonly ChatMessage[], question: string): string | null {
  const source = messages
    .filter((message) => message.role === "tool")
    .map((message) => message.content)
    .join("\n");
  if (!/"found"\s*:\s*true/.test(source)) return null;
  const stop = new Set(["what", "how", "long", "this", "that", "with", "from", "your", "about", "mentioned", "document"]);
  const terms = question.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3 && !stop.has(term));
  const lower = source.toLowerCase();
  const at = terms
    .map((term) => lower.indexOf(term))
    .filter((index) => index >= 0)
    .sort((left, right) => right - left)[0];
  if (at === undefined || terms.filter((term) => lower.includes(term)).length < 2) return null;
  return source.slice(Math.max(0, at - 140), at + 220).replace(/\s+/g, " ").trim();
}

async function finishWithFallback(
  input: {
    fallback: ChatClient;
    onToken?: (text: string) => void;
    onTool?: (event: { phase: "start" | "end"; name: string; result?: string }) => void;
    signal?: AbortSignal;
  },
  messages: ChatMessage[],
  tools: readonly Tool[],
  labels: ReadonlySet<string>,
): Promise<CustomerTurnResult> {
  const fallback = await completeWithFallback({
    fallback: input.fallback,
    messages,
    tools,
    onTool: input.onTool,
    signal: input.signal,
  });
  const answer = dropUnknownCitations(fallback.answer, labels);
  input.onToken?.(answer);
  return {
    answer,
    answeredBy: "fallback",
    fallbackMode: fallback.mode,
    transcriptBeforeAnswer: fallback.transcript,
  };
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
