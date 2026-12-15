import { eq } from "drizzle-orm";
import { searchKnowledge } from "../../../apps/api/src/retrieval/vector-search.js";
import { org } from "../../../apps/api/src/db/schema/index.js";
import { getDb } from "../../../apps/api/src/db/client.js";
import type { EmbeddingClient } from "../../../apps/api/src/llm/types.js";
import type { RetrievalHit } from "./grade.js";

export async function orgIdFor(slug: string): Promise<{ id: string; name: string }> {
  const rows = await getDb().select({ id: org.id, name: org.name }).from(org).where(eq(org.slug, slug));
  const found = rows[0];
  if (!found) throw new Error(`Organization not found: ${slug}`);
  return found;
}

export async function retrieveProduction(
  orgId: string,
  question: string,
  embeddings: EmbeddingClient,
): Promise<RetrievalHit[]> {
  const result = await searchKnowledge(orgId, question, embeddings);
  if (!result.found) return [];
  return result.sources.map((source) => ({
    documentName: source.documentName,
    content: source.content,
  }));
}

export function hitsFromChatSources(
  sources: Array<{ documentName?: string; document_name?: string; content: string }>,
): RetrievalHit[] {
  return sources
    .filter((source) => source.content?.trim())
    .map((source) => ({
      documentName: source.documentName ?? source.document_name ?? "Help document",
      content: source.content,
    }));
}
