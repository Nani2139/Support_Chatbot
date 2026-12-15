export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  strict?: boolean;
}

export interface ToolCall {
  id: string;
  name: string;
  argumentsJson: string;
  /**
   * Gemini attaches this to its own function call and rejects the next request
   * without it. Not customer-facing. Absent for Groq calls.
   */
  thoughtSignature?: string;
}

export interface SystemMessage {
  role: "system";
  content: string;
}

export interface UserMessage {
  role: "user";
  content: string;
}

export interface AssistantMessage {
  role: "assistant";
  content: string | null;
  toolCalls: ToolCall[];
  /**
   * Provider data required to continue a tool turn.
   * Groq reasoning models need the previous reasoning echoed back.
   * This is not customer-facing text.
   */
  continuation?: {
    reasoning: string;
  };
}

export interface ToolResultMessage {
  role: "tool";
  toolCallId: string;
  content: string;
}

export type ChatMessage = SystemMessage | UserMessage | AssistantMessage | ToolResultMessage;

export interface ChatRequest {
  messages: ChatMessage[];
  tools?: ToolDefinition[];
  maxCompletionTokens?: number;
  signal?: AbortSignal;
}

export interface ChatClient {
  complete(request: ChatRequest): Promise<AssistantMessage>;
  stream?(request: ChatRequest, onToken: (text: string) => void): Promise<AssistantMessage>;
}

export type EmbeddingTask = "RETRIEVAL_DOCUMENT" | "RETRIEVAL_QUERY";

export interface EmbeddingRequest {
  texts: string[];
  taskType: EmbeddingTask;
}

export interface EmbeddingClient {
  embed(request: EmbeddingRequest): Promise<number[][]>;
}
