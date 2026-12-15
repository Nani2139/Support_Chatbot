import { runCustomerTurn } from "./agent/customer-turn.js";
import { completeWithFallback } from "./agent/fallback-completion.js";
import { loadLlmConfig } from "./config/llm-config.js";
import { loadLocalEnv } from "./config/load-local-env.js";
import { GeminiChatClient } from "./llm/gemini-chat-client.js";
import { GeminiEmbeddingClient } from "./llm/gemini-embedding-client.js";
import { GroqChatClient } from "./llm/groq-chat-client.js";
import type { ChatMessage, EmbeddingClient } from "./llm/types.js";
import { l2Norm, dot } from "./llm/vector.js";
import { InMemoryOrderStatusLookup } from "./tools/in-memory-order-status.js";
import { createGetOrderStatusTool, GET_ORDER_STATUS } from "./tools/order-status.js";

const ORDER_NUMBER = "1001";
const TRACKING_CODE = "TRK-1001-7F3A";

function redact(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  const groqPrefix = ["gs", "k_"].join("");
  const geminiPrefix = ["AI", "za"].join("");
  return raw
    .replace(new RegExp(`${groqPrefix}[A-Za-z0-9]+`, "g"), "[redacted]")
    .replace(new RegExp(`${geminiPrefix}[0-9A-Za-z_-]+`, "g"), "[redacted]")
    .slice(0, 400);
}

function assertUnitVector(vector: readonly number[], dimensions: number): void {
  if (vector.length !== dimensions) {
    throw new Error(`Expected ${dimensions} dimensions, received ${vector.length}`);
  }
  const norm = l2Norm(vector);
  if (Math.abs(norm - 1) > 1e-3) {
    throw new Error(`Expected a unit vector, L2 norm was ${norm}`);
  }
}

async function verifyEmbeddings(embeddings: EmbeddingClient, dimensions: number): Promise<void> {
  const document = "Electronics returns are accepted within 30 days if the item is unopened.";
  const relatedQuery = "How long do I have to return a laptop?";
  const unrelatedQuery = "The monsoon season brings heavy rain to the coast.";

  const [documentVector] = await embeddings.embed({
    texts: [document],
    taskType: "RETRIEVAL_DOCUMENT",
  });
  const [relatedVector, unrelatedVector] = await embeddings.embed({
    texts: [relatedQuery, unrelatedQuery],
    taskType: "RETRIEVAL_QUERY",
  });
  if (!documentVector || !relatedVector || !unrelatedVector) {
    throw new Error("Embedding response was empty");
  }

  assertUnitVector(documentVector, dimensions);
  assertUnitVector(relatedVector, dimensions);
  assertUnitVector(unrelatedVector, dimensions);

  const relatedScore = dot(documentVector, relatedVector);
  const unrelatedScore = dot(documentVector, unrelatedVector);
  if (!(relatedScore > unrelatedScore)) {
    throw new Error(
      `Return-policy query did not outrank the unrelated sentence ` +
        `(related=${relatedScore.toFixed(4)} unrelated=${unrelatedScore.toFixed(4)})`,
    );
  }

  console.log(
    `embeddings: PASS dims=${dimensions} norm~1 ` +
      `related=${relatedScore.toFixed(4)} unrelated=${unrelatedScore.toFixed(4)}`,
  );
}

function assertTrackingCode(label: string, answer: string): void {
  if (!answer.includes(TRACKING_CODE)) {
    throw new Error(`${label} did not include the tracking code from the tool.\n${answer}`);
  }
}

function logToolActivity(messages: readonly ChatMessage[]): void {
  for (const message of messages) {
    if (message.role === "assistant") {
      for (const call of message.toolCalls) {
        console.log(`tool-call: name=${call.name} arguments=${call.argumentsJson}`);
      }
    }
    if (message.role === "tool") {
      console.log(`tool-result: ${message.content}`);
    }
  }
}

async function main(): Promise<void> {
  loadLocalEnv();
  const config = loadLlmConfig();
  console.log(
    `models: chat=${config.groqModel} fallback=${config.fallbackModel} embedding=${config.embeddingModel}`,
  );

  const embeddings = new GeminiEmbeddingClient({
    apiKey: config.geminiApiKey,
    model: config.embeddingModel,
    dimensions: config.embeddingDimensions,
  });
  const primary = new GroqChatClient({ apiKey: config.groqApiKey, model: config.groqModel });
  const fallback = new GeminiChatClient({ apiKey: config.geminiApiKey, model: config.fallbackModel });
  const orderStatus = createGetOrderStatusTool(
    new InMemoryOrderStatusLookup(
      new Map([
        [
          ORDER_NUMBER,
          { orderNumber: ORDER_NUMBER, status: "shipped", trackingCode: TRACKING_CODE },
        ],
      ]),
    ),
  );

  await verifyEmbeddings(embeddings, config.embeddingDimensions);

  const messages: ChatMessage[] = [
    {
      role: "system",
      content:
        "You are a customer support agent. For order status, call get_order_status. " +
        "Reply with the tracking code from the tool result exactly. Never invent one.",
    },
    {
      role: "user",
      content: `What is the status of order ${ORDER_NUMBER}? Include the tracking code from the tool.`,
    },
  ];

  const turn = await runCustomerTurn({
    primary,
    fallback,
    tools: [orderStatus],
    messages,
  });
  const calledOrderStatus = turn.transcriptBeforeAnswer.some(
    (message) =>
      message.role === "assistant" &&
      message.toolCalls.some((call) => call.name === GET_ORDER_STATUS),
  );
  if (!calledOrderStatus) {
    throw new Error("Chat model answered without calling get_order_status");
  }
  logToolActivity(turn.transcriptBeforeAnswer);
  assertTrackingCode("answer", turn.answer);
  console.log(
    `tool-calling: PASS tool=${GET_ORDER_STATUS} answeredBy=${turn.answeredBy}` +
      (turn.fallbackMode ? ` mode=${turn.fallbackMode}` : ""),
  );
  console.log(`answer: ${turn.answer.trim()}`);

  const fallbackTurn = await completeWithFallback({
    fallback,
    messages: turn.transcriptBeforeAnswer,
    tools: [orderStatus],
  });
  assertTrackingCode("fallback", fallbackTurn.answer);
  if (fallbackTurn.replayError) {
    console.log(`fallback replay rejected: ${redact(new Error(fallbackTurn.replayError))}`);
  }
  console.log(`fallback: PASS model=${config.fallbackModel} mode=${fallbackTurn.mode}`);
  console.log(`fallback-answer: ${fallbackTurn.answer.trim()}`);
  console.log("verify: PASS");
}

main().catch((error: unknown) => {
  console.error(`verify: FAIL ${redact(error)}`);
  process.exitCode = 1;
});
