export interface LlmConfig {
  groqApiKey: string;
  geminiApiKey: string;
  groqModel: string;
  fallbackModel: string;
  embeddingModel: string;
  embeddingDimensions: number;
}

const DEFAULT_GROQ_MODEL = "openai/gpt-oss-120b";
const DEFAULT_FALLBACK_MODEL = "gemini-3.5-flash-lite";
const DEFAULT_EMBEDDING_MODEL = "gemini-embedding-001";
const DEFAULT_EMBEDDING_DIMENSIONS = 768;

function required(env: NodeJS.ProcessEnv, name: string): string {
  const value = env[name]?.trim();
  if (!value) {
    throw new Error(`Missing ${name}`);
  }
  return value;
}

export function loadLlmConfig(env: NodeJS.ProcessEnv = process.env): LlmConfig {
  return {
    groqApiKey: required(env, "GROQ_API_KEY"),
    geminiApiKey: required(env, "GEMINI_API_KEY"),
    groqModel: env.GROQ_MODEL?.trim() || DEFAULT_GROQ_MODEL,
    fallbackModel: env.FALLBACK_MODEL?.trim() || DEFAULT_FALLBACK_MODEL,
    embeddingModel: env.EMBEDDING_MODEL?.trim() || DEFAULT_EMBEDDING_MODEL,
    embeddingDimensions: DEFAULT_EMBEDDING_DIMENSIONS,
  };
}
