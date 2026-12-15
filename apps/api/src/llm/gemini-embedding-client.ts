import { GoogleGenAI } from "@google/genai";
import { RateLimitedError } from "./errors.js";
import type { EmbeddingClient, EmbeddingRequest } from "./types.js";
import { l2Normalize } from "./vector.js";

export class GeminiEmbeddingClient implements EmbeddingClient {
  private readonly ai: GoogleGenAI;

  constructor(
    private readonly options: {
      apiKey: string;
      model: string;
      dimensions: number;
    },
  ) {
    this.ai = new GoogleGenAI({ apiKey: options.apiKey });
  }

  async embed(request: EmbeddingRequest): Promise<number[][]> {
    let response;
    try {
      response = await this.ai.models.embedContent({
        model: this.options.model,
        contents: request.texts,
        config: {
          taskType: request.taskType,
          outputDimensionality: this.options.dimensions,
        },
      });
    } catch (error) {
      if (isEmbeddingRateLimit(error)) throw new RateLimitedError("Embedding limit reached");
      throw error;
    }
    const embeddings = response.embeddings ?? [];
    if (embeddings.length !== request.texts.length) {
      throw new Error(`Expected ${request.texts.length} embeddings, received ${embeddings.length}`);
    }
    return embeddings.map((embedding, index) => {
      const values = embedding.values;
      if (!values?.length) {
        throw new Error(`Embedding ${index} was empty`);
      }
      if (values.length !== this.options.dimensions) {
        throw new Error(
          `Embedding ${index} has ${values.length} dimensions, expected ${this.options.dimensions}`,
        );
      }
      return l2Normalize(values);
    });
  }
}

function isEmbeddingRateLimit(error: unknown): boolean {
  if (typeof error === "object" && error !== null && "status" in error && (error as { status: unknown }).status === 429) {
    return true;
  }
  const message = error instanceof Error ? error.message : "";
  return message.includes("Quota exceeded") || message.includes("RESOURCE_EXHAUSTED") || message.includes('"code":429');
}
