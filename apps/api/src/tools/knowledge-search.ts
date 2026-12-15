import type { EmbeddingClient } from "../llm/types.js";
import { searchKnowledge } from "../retrieval/vector-search.js";
import type { Tool } from "./tool.js";

export const SEARCH_KNOWLEDGE_BASE = "search_knowledge_base";

export function createKnowledgeSearchTool(scope: {
  orgId: string;
  embeddings: EmbeddingClient;
}): Tool {
  return {
    definition: {
      name: SEARCH_KNOWLEDGE_BASE,
      description:
        "Search this organization's uploaded documents. Call this for a factual question whose answer could be in those files, including policies, procedures, products, and people named in a document. Do not call this for your own name or capabilities, or for the customer's own order status. Pass the latest customer question as query.",
      strict: true,
      parameters: {
        type: "object",
        additionalProperties: false,
        properties: {
          query: { type: "string", description: "The customer's question, in their words." },
        },
        required: ["query"],
      },
    },
    async execute(argumentsJson: string): Promise<string> {
      const query = readQuery(argumentsJson);
      if (!query) {
        return JSON.stringify({ ok: false, code: "INVALID_ARGUMENTS", retryable: true });
      }
      const result = await searchKnowledge(scope.orgId, query, scope.embeddings);
      if (!result.found) {
        return JSON.stringify({ ok: true, found: false, sources: [] });
      }
      return JSON.stringify({
        ok: true,
        found: true,
        sources: result.sources.map((source) => ({
          label: source.label,
          document_name: source.documentName,
          content: source.content,
          page_number: source.pageNumber,
        })),
      });
    },
  };
}

function readQuery(argumentsJson: string): string | null {
  let parsed: unknown;
  try {
    parsed = JSON.parse(argumentsJson);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== "object" || !("query" in parsed)) return null;
  const query = parsed.query;
  return typeof query === "string" && query.trim().length > 0 ? query.trim() : null;
}
