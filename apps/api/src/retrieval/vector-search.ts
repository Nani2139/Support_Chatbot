import { sql } from "drizzle-orm";
import { withTenant } from "../db/with-tenant.js";
import type { EmbeddingClient } from "../llm/types.js";
import { fuseRrf } from "./rrf.js";
import {
  expandKeywordQuery,
  focusHitsForQuery,
  passesRelevance,
  rareTokenOverlap,
  shouldForceNotFound,
} from "./relevance.js";

export {
  DUAL_GATE,
  passesRelevance,
  SIMILARITY_GATE,
  VECTOR_TOP_GATE,
  VECTOR_TOP_RANK,
} from "./relevance.js";

const LIST_LIMIT = 20;
const MAX_EXCERPTS = 5;
const MAX_PER_DOCUMENT = 2;
const SOURCE_TOKEN_BUDGET = 1200;
const SOURCE_TOKENS = 400;
const SIBLING_EXPAND_TOP = 8;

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
  documentId: string;
  chunkIndex: number;
  documentName: string;
  content: string;
  pageNumber: number | null;
  similarity: number;
}

interface RankedHit {
  id: string;
  documentId: string;
  chunkIndex: number;
  documentName: string;
  content: string;
  pageNumber: number | null;
  similarity: number;
  rrf: number;
  vectorRank: number | null;
  textRank: number | null;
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
  const keywordQuery = expandKeywordQuery(trimmed);
  const scope = kbId ? sql`and d.kb_id = ${kbId}::uuid` : sql``;
  const { vectorHits, textHits } = await withTenant(orgId, async (tx) => {
    const vectorResult = await tx.execute(sql`
      select c.id, c.document_id, c.chunk_index, d.filename, c.content, c.page_number,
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
          from unnest(to_tsvector('english', ${keywordQuery})) as token(lexeme, positions, weights)
        )::tsquery as q
      )
      select c.id, c.document_id, c.chunk_index, d.filename, c.content, c.page_number,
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
  const gated = fused
    .map((hit) => ({
      id: hit.item.id,
      documentId: hit.item.documentId,
      chunkIndex: hit.item.chunkIndex,
      documentName: hit.item.documentName,
      content: hit.item.content,
      pageNumber: hit.item.pageNumber,
      similarity: hit.item.similarity,
      rrf: hit.score,
      vectorRank: hit.ranks[0] ?? null,
      textRank: hit.ranks[1] ?? null,
    }))
    .filter((hit) =>
      hit.content.length > 0
      && passesRelevance(hit.similarity, hit.textRank, hit.vectorRank, {
        content: hit.content,
        query: trimmed,
      }));
  const ranked = focusHitsForQuery(trimmed, gated).sort(
    (left, right) =>
      rareTokenOverlap(right.content, trimmed) - rareTokenOverlap(left.content, trimmed)
      || queryOverlap(right.content, trimmed) - queryOverlap(left.content, trimmed)
      || right.rrf - left.rrf,
  );

  const expanded = await expandSiblingChunks(orgId, ranked.slice(0, SIBLING_EXPAND_TOP), kbId);
  const withSiblings = mergeExpanded(ranked, expanded);
  const sources = selectExcerpts(withSiblings, trimmed).map((hit, index) => ({
    label: `S${index + 1}`,
    documentName: hit.documentName,
    content: hit.content,
    pageNumber: hit.pageNumber,
    similarity: hit.similarity,
    rrf: hit.rrf,
    vectorRank: hit.vectorRank,
    textRank: hit.textRank,
  }));

  if (shouldForceNotFound(trimmed, sources)) {
    return { found: false, bestSimilarity, sources: [] };
  }

  return { found: sources.length > 0, bestSimilarity, sources };
}

export function selectExcerpts<T extends { documentName: string; content: string }>(
  ranked: readonly T[],
  query: string,
): T[] {
  const picked: T[] = [];
  const perDocument = new Map<string, number>();
  let used = 0;
  // First pass: prefer hits that carry rare query tokens so multi-fact / lexical rows survive.
  const ordered = [...ranked].sort(
    (left, right) =>
      rareTokenOverlap(right.content, query) - rareTokenOverlap(left.content, query)
      || queryOverlap(right.content, query) - queryOverlap(left.content, query),
  );
  for (const hit of ordered) {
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

async function expandSiblingChunks(
  orgId: string,
  hits: readonly RankedHit[],
  kbId?: string,
): Promise<Map<string, string>> {
  const pairs = hits.flatMap((hit) => [
    { documentId: hit.documentId, chunkIndex: hit.chunkIndex - 1 },
    { documentId: hit.documentId, chunkIndex: hit.chunkIndex + 1 },
  ]).filter((pair) => pair.chunkIndex >= 0);
  if (pairs.length === 0) return new Map();

  const documentIds = [...new Set(pairs.map((pair) => pair.documentId))];
  const indexes = [...new Set(pairs.map((pair) => pair.chunkIndex))];
  const scope = kbId ? sql`and d.kb_id = ${kbId}::uuid` : sql``;

  const rows = await withTenant(orgId, async (tx) => {
    const result = await tx.execute(sql`
      select c.document_id, c.chunk_index, c.content
      from document_chunk c
      join document d on d.id = c.document_id and d.org_id = c.org_id
      where d.status <> 'deleting'
        and d.active_version = c.index_version
        and c.injection_flagged = false
        and c.document_id in (${sql.join(documentIds.map((id) => sql`${id}::uuid`), sql`, `)})
        and c.chunk_index in (${sql.join(indexes.map((index) => sql`${index}`), sql`, `)})
        ${scope}
    `);
    return resultRows(result);
  });

  const byKey = new Map<string, string>();
  for (const row of rows) {
    const documentId = String(row.document_id ?? "");
    const chunkIndex = Number(row.chunk_index);
    const content = String(row.content ?? "");
    if (!documentId || !Number.isInteger(chunkIndex) || !content) continue;
    byKey.set(`${documentId}:${chunkIndex}`, content);
  }
  return byKey;
}

function mergeExpanded(ranked: RankedHit[], siblings: Map<string, string>): RankedHit[] {
  return ranked.map((hit) => {
    const before = siblings.get(`${hit.documentId}:${hit.chunkIndex - 1}`) ?? "";
    const after = siblings.get(`${hit.documentId}:${hit.chunkIndex + 1}`) ?? "";
    if (!before && !after) return hit;
    const merged = [before, hit.content, after].filter((part) => part.length > 0).join("\n");
    // Cap merged size so one doc cannot dominate the budget.
    const tokens = merged.split(/\s+/).filter((token) => token.length > 0);
    const content = tokens.length > SOURCE_TOKENS * 2
      ? tokens.slice(0, SOURCE_TOKENS * 2).join(" ")
      : merged;
    return { ...hit, content };
  });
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
    documentId: String(row.document_id ?? ""),
    chunkIndex: Number(row.chunk_index ?? 0),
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
  // Include keyword-expansion aliases so SMS_OTP / FIDO2 windows win over title pages.
  const terms = [...new Set(
    expandKeywordQuery(query)
      .toLowerCase()
      .split(/[^a-z0-9_]+/)
      .filter((term) => term.length > 2 && !EXCERPT_STOP.has(term)),
  )];
  if (terms.length === 0) return tokens.slice(0, maxTokens).join(" ");
  const lower = tokens.map((token) => token.toLowerCase().replace(/[^a-z0-9_-]/g, ""));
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
        // Lexical aliases (sms_otp, fido2) outweigh generic overlap.
        score += (term.includes("_") || term.length >= 5 ? 3 : 1) / Math.max(1, frequency.get(term) ?? 1);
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
