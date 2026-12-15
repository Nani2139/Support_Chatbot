import assert from "node:assert/strict";
import { test } from "node:test";
import { runCustomerTurn } from "./customer-turn.js";
import { completeWithFallback } from "./fallback-completion.js";
import { RateLimitedError, ToolTranscriptRejectedError } from "../llm/errors.js";
import { geminiWireToolCall, readGeminiToolCalls } from "../llm/gemini-chat-client.js";
import type { AssistantMessage, ChatClient, ChatMessage, ChatRequest } from "../llm/types.js";
import { InMemoryOrderStatusLookup } from "../tools/in-memory-order-status.js";
import { createGetOrderStatusTool, GET_ORDER_STATUS } from "../tools/order-status.js";

const ORDER_NUMBER = "1001";
const TRACKING_CODE = "TRK-1001-7F3A";

const orderTool = createGetOrderStatusTool(
  new InMemoryOrderStatusLookup(
    new Map([[ORDER_NUMBER, { orderNumber: ORDER_NUMBER, status: "shipped", trackingCode: TRACKING_CODE }]]),
  ),
);

const question: ChatMessage[] = [
  {
    role: "system",
    content: "You are a support agent. Call get_order_status before stating an order status. Quote the tracking code exactly.",
  },
  { role: "user", content: `What is the status of order ${ORDER_NUMBER}?` },
];

class ScriptedChat implements ChatClient {
  readonly requests: ChatRequest[] = [];
  constructor(private readonly replies: AssistantMessage[]) {}

  async complete(request: ChatRequest): Promise<AssistantMessage> {
    this.requests.push(request);
    const next = this.replies.shift();
    if (!next) throw new Error("scripted client ran out of replies");
    return next;
  }
}

/** Behaves like Gemini: a tool result with no thought signature is rejected. */
class GeminiScript extends ScriptedChat {
  override async complete(request: ChatRequest): Promise<AssistantMessage> {
    const replayed = request.messages.some((message) => message.role === "tool");
    const missingSignature = request.messages.some(
      (message) =>
        message.role === "assistant" &&
        message.toolCalls.some((call) => !call.thoughtSignature),
    );
    if (replayed && missingSignature) {
      this.requests.push(request);
      throw new ToolTranscriptRejectedError("Function call is missing a thought_signature");
    }
    return super.complete(request);
  }
}

class RateLimitedChat implements ChatClient {
  calls = 0;
  async complete(): Promise<AssistantMessage> {
    this.calls += 1;
    throw new RateLimitedError("rate limit");
  }
}

function toolCall(signature?: string): AssistantMessage {
  return {
    role: "assistant",
    content: null,
    toolCalls: [{
      id: "call-1",
      name: GET_ORDER_STATUS,
      argumentsJson: JSON.stringify({ order_number: ORDER_NUMBER }),
      ...(signature ? { thoughtSignature: signature } : {}),
    }],
  };
}

function answer(text: string): AssistantMessage {
  return { role: "assistant", content: text, toolCalls: [] };
}

function empty(): AssistantMessage {
  return { role: "assistant", content: "", toolCalls: [] };
}

function formatTranscript(messages: readonly ChatMessage[], finalAnswer: string): string {
  const lines: string[] = [];
  for (const message of messages) {
    if (message.role === "system") continue;
    if (message.role === "user") lines.push(`user: ${message.content}`);
    if (message.role === "assistant") {
      for (const call of message.toolCalls) {
        const signature = call.thoughtSignature ? ` thought_signature=${call.thoughtSignature}` : "";
        lines.push(`assistant tool_call ${call.name} ${call.argumentsJson}${signature}`);
      }
    }
    if (message.role === "tool") lines.push(`tool ${message.toolCallId}: ${message.content}`);
  }
  lines.push(`assistant: ${finalAnswer}`);
  return lines.join("\n");
}

test("groq tool loop keeps the call and the tool result", async () => {
  const groq = new ScriptedChat([
    toolCall(),
    answer(`Order ${ORDER_NUMBER} is shipped. Tracking code ${TRACKING_CODE}.`),
  ]);
  const gemini = new ScriptedChat([]);
  const turn = await runCustomerTurn({
    primary: groq,
    fallback: gemini,
    tools: [orderTool],
    messages: question,
  });
  assert.equal(turn.answeredBy, "primary");
  assert.equal(gemini.requests.length, 0);
  assert.equal(groq.requests.length, 2);
  assert.match(turn.answer, new RegExp(TRACKING_CODE));
  const calls = turn.transcriptBeforeAnswer.filter((message) => message.role === "assistant");
  assert.equal(calls[0]?.role === "assistant" && calls[0].toolCalls[0]?.name, GET_ORDER_STATUS);
  const result = turn.transcriptBeforeAnswer.find((message) => message.role === "tool");
  assert.equal(result?.role === "tool" && result.content.includes(TRACKING_CODE), true);
  console.log(`groq transcript:\n${formatTranscript(turn.transcriptBeforeAnswer, turn.answer)}`);
});

test("gemini tool loop replays its own thought signature", async () => {
  const gemini = new GeminiScript([
    toolCall("sig-gemini-1"),
    answer(`Order ${ORDER_NUMBER} is shipped. Tracking code ${TRACKING_CODE}.`),
  ]);
  const turn = await runCustomerTurn({
    primary: gemini,
    fallback: new ScriptedChat([]),
    tools: [orderTool],
    messages: question,
  });
  assert.equal(turn.answeredBy, "primary");
  const replay = gemini.requests[1];
  const assistant = replay?.messages.find((message) => message.role === "assistant" && message.toolCalls.length > 0);
  assert.equal(assistant?.role === "assistant" && assistant.toolCalls[0]?.thoughtSignature, "sig-gemini-1");
  assert.match(turn.answer, new RegExp(TRACKING_CODE));
  console.log(`gemini transcript:\n${formatTranscript(turn.transcriptBeforeAnswer, turn.answer)}`);
});

test("gemini flattens a tool transcript that has no thought signature", async () => {
  const gemini = new GeminiScript([
    toolCall(),
    answer(`Order ${ORDER_NUMBER} is shipped. Tracking code ${TRACKING_CODE}.`),
  ]);
  const fallback = await completeWithFallback({
    fallback: gemini,
    messages: question,
    tools: [orderTool],
  });
  assert.equal(fallback.mode, "plain-context");
  assert.match(fallback.replayError ?? "", /thought_signature/);
  assert.match(fallback.answer, new RegExp(TRACKING_CODE));
  const plain = gemini.requests.at(-1);
  assert.equal(plain?.messages.some((message) => message.role === "tool"), false);
  assert.match(plain?.messages.map((message) => message.role === "user" ? message.content : "").join("\n") ?? "", /TRK-1001-7F3A/);
});

test("gemini wire format round-trips the thought signature and omits it when absent", () => {
  const [call] = readGeminiToolCalls([{
    id: "call-1",
    type: "function",
    function: { name: GET_ORDER_STATUS, arguments: "{\"order_number\":\"1001\"}" },
    extra_content: { google: { thought_signature: "sig-abc" } },
  }]);
  assert.ok(call);
  assert.equal(call.thoughtSignature, "sig-abc");
  assert.equal(geminiWireToolCall(call).extra_content?.google.thought_signature, "sig-abc");
  const unsigned = geminiWireToolCall({ id: "call-2", name: GET_ORDER_STATUS, argumentsJson: "{}" });
  assert.equal(unsigned.extra_content, undefined);
});

test("an empty completion is retried once and then falls back", async () => {
  const groq = new ScriptedChat([empty(), empty()]);
  const gemini = new ScriptedChat([answer(`Order ${ORDER_NUMBER} is shipped. Tracking code ${TRACKING_CODE}.`)]);
  const turn = await runCustomerTurn({
    primary: groq,
    fallback: gemini,
    tools: [orderTool],
    messages: question,
  });
  assert.equal(groq.requests.length, 2);
  assert.equal(gemini.requests.length, 1);
  assert.equal(turn.answeredBy, "fallback");
  assert.match(turn.answer, new RegExp(TRACKING_CODE));
});

test("a second primary completion is used when the first one is empty", async () => {
  const groq = new ScriptedChat([
    empty(),
    answer(`Order ${ORDER_NUMBER} is shipped. Tracking code ${TRACKING_CODE}.`),
  ]);
  const gemini = new ScriptedChat([]);
  const turn = await runCustomerTurn({
    primary: groq,
    fallback: gemini,
    tools: [orderTool],
    messages: question,
  });
  assert.equal(turn.answeredBy, "primary");
  assert.equal(gemini.requests.length, 0);
  assert.equal(groq.requests.length, 2);
});

test("a rate limit on the primary falls back without an extra retry", async () => {
  const groq = new RateLimitedChat();
  const gemini = new ScriptedChat([answer(`Order ${ORDER_NUMBER} is shipped. Tracking code ${TRACKING_CODE}.`)]);
  const turn = await runCustomerTurn({
    primary: groq,
    fallback: gemini,
    tools: [orderTool],
    messages: [{ role: "user", content: "hello" }],
  });
  assert.equal(groq.calls, 1);
  assert.equal(turn.answeredBy, "fallback");
});
