import { sql } from "drizzle-orm";
import { withTenant } from "../db/with-tenant.js";
import type { EmbeddingClient } from "../llm/types.js";
import { fuseRrf } from "./rrf.js";

const LIST_LIMIT = 20;
// A vector hit stands on its own at 0.63. A hit in both lists may pass at 0.55.
// Keyword-only hits do not pass: a strong keyword rank used to lower the bar to 0.35.
export const SIMILARITY_GATE = 0.63;
export const DUAL_GATE = 0.55;
const MAX_EXCERPTS = 5;
const MAX_PER_DOCUMENT = 2;
const SOURCE_TOKEN_BUDGET = 1200;
const SOURCE_TOKENS = 400;

export interface SearchSource {
  label: string;
  documentName: string;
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
  documentName: string;
  content: string;
  pageNumber: number | null;
  similarity: number;
}

export function passesRelevance(
  similarity: number,
  textRank: number | null,
  vectorRank: number | null,
): boolean {
  if (vectorRank === null) return false;
  if (similarity >= SIMILARITY_GATE) return true;
  return textRank !== null && similarity >= DUAL_GATE;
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
      select c.id, d.filename, c.content, c.page_number,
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
      select c.id, d.filename, c.content, c.page_number,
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
  const ranked = fused
    .map((hit) => ({
      documentName: hit.item.documentName,
      content: hit.item.content,
      pageNumber: hit.item.pageNumber,
      similarity: hit.item.similarity,
      rrf: hit.score,
      vectorRank: hit.ranks[0] ?? null,
      textRank: hit.ranks[1] ?? null,
    }))
    .filter((hit) => hit.content.length > 0 && passesRelevance(hit.similarity, hit.textRank, hit.vectorRank))
    .sort((left, right) => queryOverlap(right.content, trimmed) - queryOverlap(left.content, trimmed) || right.rrf - left.rrf);
  const sources = selectExcerpts(ranked, trimmed).map((hit, index) => ({
    label: `S${index + 1}`,
    ...hit,
  }));

  return { found: sources.length > 0, bestSimilarity, sources };
}

export function selectExcerpts<T extends { documentName: string; content: string }>(
  ranked: readonly T[],
  query: string,
): T[] {
  const picked: T[] = [];
  const perDocument = new Map<string, number>();
  let used = 0;
  for (const hit of ranked) {
    if (picked.length >= MAX_EXCERPTS) break;
    const count = perDocument.get(hit.documentName) ?? 0;
    if (count >= MAX_PER_DOCUMENT) continue;
    const room = SOURCE_TOKEN_BUDGET - used;
    if (room < 40) break;
    const content = excerptAroundQuery(hit.content, query, Math.min(SOURCE_TOKENS, room));
    const tokens = content.split(/\s+/).filter((token) => token.length > 0).length;
    if (tokens === 0) continue;
    used += tokens;
    perDocument.set(hit.documentName, count + 1);
    picked.push({ ...hit, content });
  }
  return picked;
}

function queryOverlap(content: string, query: string): number {
  const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3);
  const lower = content.toLowerCase();
  return terms.filter((term) => lower.includes(term)).length;
}

function readCandidate(row: Record<string, unknown>): Candidate {
  const page = row.page_number;
  const pageNumber = page === null || page === undefined ? null : Number(page);
  return {
    id: String(row.id ?? ""),
    documentName: String(row.filename ?? "Help document"),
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

const EXCERPT_STOP = new Set([
  "what", "whats", "how", "long", "the", "is", "are", "was", "a", "an", "of", "to", "in", "on", "for",
  "and", "or", "mentioned", "document", "this", "that", "with", "from", "your", "you", "can", "does",
  "did", "when", "where", "which", "who", "into", "about", "have", "has", "allowed", "there",
]);

function excerptAroundQuery(content: string, query: string, maxTokens: number): string {
  const tokens = content.split(/\s+/).filter((token) => token.length > 0);
  if (tokens.length <= maxTokens) return content;
  const terms = [...new Set(
    query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 2 && !EXCERPT_STOP.has(term)),
  )];
  if (terms.length === 0) return tokens.slice(0, maxTokens).join(" ");
  const lower = tokens.map((token) => token.toLowerCase().replace(/[^a-z0-9-]/g, ""));
  const frequency = new Map(terms.map((term) => [term, lower.filter((word) => word.includes(term)).length]));
  let bestStart = 0;
  let bestScore = -1;
  const step = 25;
  for (let start = 0; start <= tokens.length - maxTokens; start += step) {
    const seen = new Set<string>();
    let score = 0;
    for (let index = start; index < start + maxTokens; index += 1) {
      const word = lower[index] ?? "";
      for (const term of terms) {
        if (seen.has(term) || !word.includes(term)) continue;
        seen.add(term);
        score += 1 / Math.max(1, frequency.get(term) ?? 1);
      }
    }
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  if (bestScore <= 0) return tokens.slice(0, maxTokens).join(" ");
  return tokens.slice(bestStart, bestStart + maxTokens).join(" ");
}

function resultRows(result: unknown): Record<string, unknown>[] {
  if (result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)) {
    return result.rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
  }
  return [];
}
