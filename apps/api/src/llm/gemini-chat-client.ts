import { APIError, OpenAI } from "openai";
import { ToolTranscriptRejectedError } from "./errors.js";
import type { AssistantMessage, ChatClient, ChatMessage, ChatRequest, ToolCall, ToolDefinition } from "./types.js";

interface SignedFunctionCall {
  id?: string;
  type?: string;
  function?: { name?: string; arguments?: string };
  extra_content?: { google?: { thought_signature?: string } };
}

const GEMINI_OPENAI_BASE_URL = "https://generativelanguage.googleapis.com/v1beta/openai/";
const MAX_COMPLETION_TOKENS = 512;

export class GeminiChatClient implements ChatClient {
  private readonly client: OpenAI;

  constructor(
    private readonly options: {
      apiKey: string;
      model: string;
    },
  ) {
    this.client = new OpenAI({
      apiKey: options.apiKey,
      baseURL: GEMINI_OPENAI_BASE_URL,
      maxRetries: 0,
    });
  }

  async complete(request: ChatRequest): Promise<AssistantMessage> {
    try {
      const completion = await this.client.chat.completions.create({
        model: this.options.model,
        messages: request.messages.map(toGeminiMessage),
        ...(request.tools?.length
          ? { tools: request.tools.map(toGeminiTool), tool_choice: "auto" as const }
          : {}),
        max_completion_tokens: request.maxCompletionTokens ?? MAX_COMPLETION_TOKENS,
      }, { signal: request.signal });
      const message = completion.choices[0]?.message;
      if (!message) {
        throw new Error("Gemini returned no message");
      }
      return {
        role: "assistant",
        content: message.content,
        toolCalls: readGeminiToolCalls(message.tool_calls),
      };
    } catch (error) {
      if (error instanceof APIError && (error.status === 400 || error.status === 422)) {
        throw new ToolTranscriptRejectedError(error.message);
      }
      throw error;
    }
  }
}

/** Reads a Gemini function call, including the thought signature required on replay. */
export function readGeminiToolCalls(toolCalls: readonly unknown[] | null | undefined): ToolCall[] {
  if (!toolCalls) return [];
  const calls: ToolCall[] = [];
  for (const call of toolCalls) {
    if (!call || typeof call !== "object") continue;
    const row = call as SignedFunctionCall;
    if (row.type !== "function" || !row.function?.name) continue;
    const signature = row.extra_content?.google?.thought_signature;
    calls.push({
      id: row.id ?? "",
      name: row.function.name,
      argumentsJson: row.function.arguments ?? "",
      ...(typeof signature === "string" && signature.length > 0 ? { thoughtSignature: signature } : {}),
    });
  }
  return calls;
}

/** Wire shape for one Gemini tool call. Unsigned calls omit extra_content. */
export function geminiWireToolCall(call: ToolCall): {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
  extra_content?: { google: { thought_signature: string } };
} {
  return {
    id: call.id,
    type: "function",
    function: { name: call.name, arguments: call.argumentsJson },
    ...(call.thoughtSignature
      ? { extra_content: { google: { thought_signature: call.thoughtSignature } } }
      : {}),
  };
}

function toGeminiMessage(message: ChatMessage): OpenAI.Chat.ChatCompletionMessageParam {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };
    case "user":
      return { role: "user", content: message.content };
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
    case "assistant": {
      const assistant: OpenAI.Chat.ChatCompletionAssistantMessageParam = {
        role: "assistant",
        content: message.content,
      };
      if (message.toolCalls.length > 0) {
        assistant.tool_calls = message.toolCalls.map(geminiWireToolCall) as NonNullable<
          OpenAI.Chat.ChatCompletionAssistantMessageParam["tool_calls"]
        >;
      }
      return assistant;
    }
  }
}

function toGeminiTool(tool: ToolDefinition): OpenAI.Chat.ChatCompletionFunctionTool {
  return {
    type: "function",
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
      strict: tool.strict,
    },
  };
}
