import { randomUUID } from "node:crypto";
import { isEmptyCompletion } from "../llm/empty-completion.js";
import { RateLimitedError } from "../llm/errors.js";
import type { AssistantMessage, ChatClient, ChatMessage, ChatRequest } from "../llm/types.js";
import { GET_CUSTOMER_DETAILS } from "../tools/customer-details.js";
import { SEARCH_KNOWLEDGE_BASE } from "../tools/knowledge-search.js";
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
  const tools = isAssistantMetaQuestion(latestUserText(messages))
    ? input.tools.filter((tool) => tool.definition.name !== SEARCH_KNOWLEDGE_BASE)
    : input.tools;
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

    const userText = latestUserText(messages);
    const directed = directDocumentQuestion(assistant, userText, messages, tools);
    if (assistant.toolCalls.length === 0) {
      const answer = dropUnknownCitations(assistant.content?.trim() ?? "", citationLabels(messages));
      if (!answer) throw new Error("Model returned an empty answer");
      if (directed) {
        messages = await applyToolResults(messages, directed, tools, input.onTool);
        continue;
      }
      if (
        call === 0 &&
        tools.some((tool) => tool.definition.name === SEARCH_KNOWLEDGE_BASE) &&
        shouldSearchUploadedDocuments(userText, answer)
      ) {
        messages = await applyToolResults(
          messages,
          {
            role: "assistant",
            content: null,
            toolCalls: [{
              id: `search-${randomUUID()}`,
              name: SEARCH_KNOWLEDGE_BASE,
              argumentsJson: JSON.stringify({ query: userText }),
            }],
            continuation: assistant.continuation,
          },
          tools,
          input.onTool,
        );
        continue;
      }
      const passage = matchingPassage(messages, userText);
      if (!nudged && call < MAX_MODEL_CALLS - 1 && passage && (refusedDespiteSources(answer) || avoidedTheSource(answer))) {
        nudged = true;
        messages = [
          ...messages,
          { role: "assistant", content: answer, toolCalls: [] },
          {
            role: "user",
            content: `The retrieved source answers the latest question. Use this passage and cite [S#]: "${passage}" Do not mention sign-in, file size, the greeting, or a store policy the customer did not ask about.`,
          },
        ];
        continue;
      }
      return { answer, answeredBy: "primary", transcriptBeforeAnswer: messages };
    }

    messages = await applyToolResults(messages, directed ?? assistant, tools, input.onTool);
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

export function isAssistantMetaQuestion(question: string): boolean {
  return /\b(capabilit\w*|what can you|what do you (?:do|help)|who are you|your name|what are you|how can you help|what do you offer)\b/i.test(question);
}

function shouldSearchUploadedDocuments(question: string, answer: string): boolean {
  if (/\b(write|script|python|scrape|code)\b/i.test(question)) return false;
  if (isOwnOrderQuestion(question)) return false;
  if (isAssistantMetaQuestion(question)) return false;
  const aboutDocuments = /\?|\b(where|what|who|when|which|how|did|does|explain|describe|tell|experience|education|studied|resume|work)\b/i.test(question);
  const refused = /\b(sorry|not sure|can(?:not|'t|’t)|only help|do not know|don(?:'|’)t know)\b/i.test(answer);
  return aboutDocuments || refused;
}

function isOwnOrderQuestion(question: string): boolean {
  if (/\b(my order|order number|order status)\b/i.test(question)) return true;
  return /\border\b/i.test(question) && /\b(where|track|tracking|status|shipped|delivery)\b/i.test(question);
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
  const stop = new Set(["what", "how", "long", "this", "that", "with", "from", "your", "about", "mentioned", "document", "shopify"]);
  const terms = question.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3 && !stop.has(term));
  const lower = source.toLowerCase();
  const at = terms
    .map((term) => lower.indexOf(term))
    .filter((index) => index >= 0)
    .sort((left, right) => right - left)[0];
  if (at === undefined || terms.filter((term) => lower.includes(term)).length < 2) return null;
  return source.slice(Math.max(0, at - 140), at + 220).replace(/\s+/g, " ").trim();
}

function asksAboutSomeoneElse(question: string): boolean {
  return /\bwho(?:'s| is| was)\s+(?!me\b|my\b|i\b|this\b|that\b)/i.test(question);
}

function alreadySearched(messages: readonly ChatMessage[]): boolean {
  return messages.some((message) =>
    message.role === "assistant" && message.toolCalls.some((call) => call.name === SEARCH_KNOWLEDGE_BASE),
  );
}

function directDocumentQuestion(
  assistant: AssistantMessage,
  question: string,
  messages: readonly ChatMessage[],
  tools: readonly Tool[],
): AssistantMessage | null {
  if (!tools.some((tool) => tool.definition.name === SEARCH_KNOWLEDGE_BASE)) return null;
  if (alreadySearched(messages) || assistant.toolCalls.some((call) => call.name === SEARCH_KNOWLEDGE_BASE)) return null;
  if (!asksAboutSomeoneElse(question)) return null;
  if (!assistant.toolCalls.some((call) => call.name === GET_CUSTOMER_DETAILS) && assistant.toolCalls.length > 0) return null;
  return {
    role: "assistant",
    content: null,
    toolCalls: [
      ...assistant.toolCalls.filter((call) => call.name !== GET_CUSTOMER_DETAILS),
      {
        id: `search-${randomUUID()}`,
        name: SEARCH_KNOWLEDGE_BASE,
        argumentsJson: JSON.stringify({ query: question }),
      },
    ],
    continuation: assistant.continuation,
  };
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
