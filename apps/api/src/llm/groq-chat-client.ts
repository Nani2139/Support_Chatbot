import { APIError, Groq } from "groq-sdk";
import { RateLimitedError } from "./errors.js";
import type { AssistantMessage, ChatClient, ChatMessage, ChatRequest, ToolDefinition } from "./types.js";

const MAX_COMPLETION_TOKENS = 1024;

export class GroqChatClient implements ChatClient {
  private readonly client: Groq;

  constructor(
    private readonly options: {
      apiKey: string;
      model: string;
    },
  ) {
    this.client = new Groq({ apiKey: options.apiKey, maxRetries: 0 });
  }

  async complete(request: ChatRequest): Promise<AssistantMessage> {
    try {
      const completion = await this.client.chat.completions.create({
        model: this.options.model,
        messages: request.messages.map(toGroqMessage),
        tools: request.tools?.map(toGroqTool),
        tool_choice: request.tools?.length ? "auto" : undefined,
        parallel_tool_calls: false,
        reasoning_effort: "low",
        include_reasoning: true,
        temperature: 0.6,
        max_completion_tokens: request.maxCompletionTokens ?? MAX_COMPLETION_TOKENS,
      }, { signal: request.signal });
      const message = completion.choices[0]?.message;
      if (!message) {
        throw new Error("Groq returned no message");
      }
      return {
        role: "assistant",
        content: message.content,
        toolCalls: (message.tool_calls ?? []).map((call) => ({
          id: call.id,
          name: call.function.name,
          argumentsJson: call.function.arguments,
        })),
        ...(message.reasoning ? { continuation: { reasoning: message.reasoning } } : {}),
      };
    } catch (error) {
      if (error instanceof APIError && error.status === 429) {
        throw new RateLimitedError(error.message);
      }
      throw error;
    }
  }

  async stream(request: ChatRequest, onToken: (text: string) => void): Promise<AssistantMessage> {
    try {
      const stream = await this.client.chat.completions.create({
        model: this.options.model,
        messages: request.messages.map(toGroqMessage),
        tools: request.tools?.map(toGroqTool),
        tool_choice: request.tools?.length ? "auto" : undefined,
        parallel_tool_calls: false,
        reasoning_effort: "low",
        include_reasoning: true,
        temperature: 0.6,
        max_completion_tokens: request.maxCompletionTokens ?? MAX_COMPLETION_TOKENS,
        stream: true,
      }, { signal: request.signal });
      let content = "";
      let reasoning = "";
      let sawTool = false;
      const calls = new Map<number, { id: string; name: string; argumentsJson: string }>();
      for await (const chunk of stream) {
        const delta = chunk.choices[0]?.delta;
        if (!delta) continue;
        if (delta.reasoning) reasoning += delta.reasoning;
        if (delta.tool_calls?.length) sawTool = true;
        if (delta.content) {
          content += delta.content;
          if (!sawTool) onToken(delta.content);
        }
        for (const call of delta.tool_calls ?? []) {
          const current = calls.get(call.index) ?? { id: "", name: "", argumentsJson: "" };
          if (call.id) current.id = call.id;
          if (call.function?.name) current.name += call.function.name;
          if (call.function?.arguments) current.argumentsJson += call.function.arguments;
          calls.set(call.index, current);
        }
      }
      return {
        role: "assistant",
        content,
        toolCalls: [...calls.entries()]
          .sort(([left], [right]) => left - right)
          .map(([, call]) => call),
        ...(reasoning ? { continuation: { reasoning } } : {}),
      };
    } catch (error) {
      if (error instanceof APIError && error.status === 429) {
        throw new RateLimitedError(error.message);
      }
      throw error;
    }
  }
}

function toGroqMessage(message: ChatMessage): Groq.Chat.ChatCompletionMessageParam {
  switch (message.role) {
    case "system":
      return { role: "system", content: message.content };
    case "user":
      return { role: "user", content: message.content };
    case "tool":
      return { role: "tool", tool_call_id: message.toolCallId, content: message.content };
    case "assistant": {
      const assistant: Groq.Chat.ChatCompletionAssistantMessageParam = {
        role: "assistant",
        content: message.content,
      };
      if (message.toolCalls.length > 0) {
        assistant.tool_calls = message.toolCalls.map((call) => ({
          id: call.id,
          type: "function",
          function: { name: call.name, arguments: call.argumentsJson },
        }));
      }
      if (message.continuation?.reasoning) {
        assistant.reasoning = message.continuation.reasoning;
      }
      return assistant;
    }
  }
}

function toGroqTool(tool: ToolDefinition): Groq.Chat.ChatCompletionTool {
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
