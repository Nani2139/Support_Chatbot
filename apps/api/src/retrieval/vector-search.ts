import { sql } from "drizzle-orm";
import { withTenant } from "../db/with-tenant.js";
import type { EmbeddingClient } from "../llm/types.js";
import { fuseRrf } from "./rrf.js";

const LIST_LIMIT = 20;
const SOURCE_LIMIT = 3;
// 10 relevant warranty questions scored 0.70–0.79. 10 unrelated questions scored 0.44–0.56.
export const SIMILARITY_GATE = 0.63;
const KEYWORD_GATE = 0.35;
const STRONG_KEYWORD_RANK = 3;
const SOURCE_TOKENS = 400;

export interface SearchSource {
  label: string;
  content: string;
  pageNumber: number | null;
  similarity: number;
  rrf: number;
  vectorRank: number | null;
  textRank: number | null;
}

export interface KnowledgeSearch {
  found: boolean;
  bestSimilarity: number | null;
  sources: SearchSource[];
}

interface Candidate {
  id: string;
  content: string;
  pageNumber: number | null;
  similarity: number;
}

export function passesRelevance(similarity: number, textRank: number | null): boolean {
  const gate = textRank !== null && textRank <= STRONG_KEYWORD_RANK ? KEYWORD_GATE : SIMILARITY_GATE;
  return similarity >= gate;
}

export async function searchKnowledge(
  orgId: string,
  query: string,
  embeddings: EmbeddingClient,
  kbId?: string,
): Promise<KnowledgeSearch> {
  const trimmed = query.trim();
  if (!trimmed) return { found: false, bestSimilarity: null, sources: [] };
  const [vector] = await embeddings.embed({
    texts: [trimmed],
    taskType: "RETRIEVAL_QUERY",
  });
  if (!vector) return { found: false, bestSimilarity: null, sources: [] };

  const literal = halfvecLiteral(vector);
  const scope = kbId ? sql`and d.kb_id = ${kbId}::uuid` : sql``;
  const { vectorHits, textHits } = await withTenant(orgId, async (tx) => {
    const vectorResult = await tx.execute(sql`
      select c.id, c.content, c.page_number,
             (1 - (c.embedding <=> ${literal}::halfvec)) as similarity
      from document_chunk c
      join document d on d.id = c.document_id and d.org_id = c.org_id
      where d.status <> 'deleting'
        and d.active_version = c.index_version
        and c.injection_flagged = false
        ${scope}
      order by c.embedding <=> ${literal}::halfvec
      limit ${LIST_LIMIT}
    `);
    const textResult = await tx.execute(sql`
      with query as (
        select (
          select string_agg(quote_literal(lexeme), ' | ')
          from unnest(to_tsvector('english', ${trimmed})) as token(lexeme, positions, weights)
        )::tsquery as q
      )
      select c.id, c.content, c.page_number,
             (1 - (c.embedding <=> ${literal}::halfvec)) as similarity
      from document_chunk c
      join document d on d.id = c.document_id and d.org_id = c.org_id
      cross join query
      where query.q is not null
        and d.status <> 'deleting'
        and d.active_version = c.index_version
        and c.injection_flagged = false
        and c.tsv @@ query.q
        ${scope}
      order by ts_rank_cd(c.tsv, query.q) desc
      limit ${LIST_LIMIT}
    `);
    return {
      vectorHits: resultRows(vectorResult).map(readCandidate),
      textHits: resultRows(textResult).map(readCandidate),
    };
  });

  const fused = fuseRrf([vectorHits, textHits], (hit) => hit.id);
  const bestSimilarity = fused.reduce<number | null>(
    (best, hit) => (best === null || hit.item.similarity > best ? hit.item.similarity : best),
    null,
  );
  const sources = fused
    .map((hit) => ({
      content: hit.item.content,
      pageNumber: hit.item.pageNumber,
      similarity: hit.item.similarity,
      rrf: hit.score,
      vectorRank: hit.ranks[0] ?? null,
      textRank: hit.ranks[1] ?? null,
    }))
    .filter((hit) => hit.content.length > 0 && passesRelevance(hit.similarity, hit.textRank))
    .slice(0, SOURCE_LIMIT)
    .map((hit, index) => ({
      label: `S${index + 1}`,
      content: truncateTokens(hit.content, SOURCE_TOKENS),
      pageNumber: hit.pageNumber,
      similarity: hit.similarity,
      rrf: hit.rrf,
      vectorRank: hit.vectorRank,
      textRank: hit.textRank,
    }));

  return { found: sources.length > 0, bestSimilarity, sources };
}

function readCandidate(row: Record<string, unknown>): Candidate {
  const page = row.page_number;
  const pageNumber = page === null || page === undefined ? null : Number(page);
  return {
    id: String(row.id ?? ""),
    content: String(row.content ?? ""),
    pageNumber: pageNumber !== null && Number.isInteger(pageNumber) ? pageNumber : null,
    similarity: Number(row.similarity),
  };
}

function halfvecLiteral(values: readonly number[]): string {
  if (values.some((value) => !Number.isFinite(value))) {
    throw new Error("embedding values must be finite");
  }
  return `[${values.join(",")}]`;
}

function truncateTokens(content: string, maxTokens: number): string {
  const tokens = content.split(/\s+/);
  if (tokens.length <= maxTokens) return content;
  return tokens.slice(0, maxTokens).join(" ");
}

function resultRows(result: unknown): Record<string, unknown>[] {
  if (result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)) {
    return result.rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
  }
  return [];
}
