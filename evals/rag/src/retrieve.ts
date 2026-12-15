import { sql } from "drizzle-orm";
import { eq } from "drizzle-orm";
import { passesRelevance, searchKnowledge, selectExcerpts, type SearchSource } from "../../../apps/api/src/retrieval/vector-search.js";
import { fuseRrf } from "../../../apps/api/src/retrieval/rrf.js";
import { withTenant } from "../../../apps/api/src/db/with-tenant.js";
import { org } from "../../../apps/api/src/db/schema/index.js";
import { getDb } from "../../../apps/api/src/db/client.js";
import type { EmbeddingClient } from "../../../apps/api/src/llm/types.js";
import type { EvalCase } from "./cases.js";

const LIST_LIMIT = 20;

export interface Hit {
  id: string;
  documentName: string;
  content: string;
  pageNumber: number | null;
  similarity: number;
  rrf: number;
  vectorRank: number | null;
  textRank: number | null;
}

export interface MethodResult {
  pass: boolean;
  reason: string;
  hits: Hit[];
}

export interface CaseRetrieval {
  id: string;
  org: string;
  category: string;
  question: string;
  note: string;
  vector: MethodResult;
  keyword: MethodResult;
  hybrid: MethodResult;
  production: MethodResult;
  excerptDropped: boolean;
  sameChunks: boolean;
  pool: {
    vector20: boolean;
    keyword20: boolean;
    fused: boolean;
    gated: boolean;
  };
  bestSimilarity: number | null;
}

export async function orgIdFor(slug: string): Promise<{ id: string; name: string }> {
  const rows = await getDb().select({ id: org.id, name: org.name }).from(org).where(eq(org.slug, slug));
  const found = rows[0];
  if (!found) throw new Error(`Organization not found: ${slug}`);
  return found;
}

export async function retrieveCase(
  item: EvalCase,
  orgId: string,
  embeddings: EmbeddingClient,
): Promise<CaseRetrieval> {
  const query = item.question.trim();
  const [vector] = await embeddings.embed({ texts: [query], taskType: "RETRIEVAL_QUERY" });
  if (!vector) throw new Error(`No embedding for ${item.id}`);
  const literal = halfvecLiteral(vector);
  const { vectorHits, textHits } = await withTenant(orgId, async (tx) => {
    const vectorResult = await tx.execute(sql`
      select c.id, d.filename, c.content, c.page_number,
             (1 - (c.embedding <=> ${literal}::halfvec)) as similarity
      from document_chunk c
      join document d on d.id = c.document_id and d.org_id = c.org_id
      where d.status <> 'deleting'
        and d.active_version = c.index_version
        and c.injection_flagged = false
      order by c.embedding <=> ${literal}::halfvec
      limit ${LIST_LIMIT}
    `);
    const textResult = await tx.execute(sql`
      with query as (
        select (
          select string_agg(quote_literal(lexeme), ' | ')
          from unnest(to_tsvector('english', ${query})) as token(lexeme, positions, weights)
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
      order by ts_rank_cd(c.tsv, query.q) desc
      limit ${LIST_LIMIT}
    `);
    return {
      vectorHits: resultRows(vectorResult).map(readHit),
      textHits: resultRows(textResult).map(readHit),
    };
  });

  const textRankOf = new Map(textHits.map((hit, index) => [hit.id, index + 1]));
  const vectorRankOf = new Map(vectorHits.map((hit, index) => [hit.id, index + 1]));
  const vectorRanked = vectorHits.map((hit, index) => ({
    ...hit,
    vectorRank: index + 1,
    textRank: textRankOf.get(hit.id) ?? null,
    rrf: 0,
  }));
  const keywordRanked = textHits.map((hit, index) => ({
    ...hit,
    vectorRank: vectorRankOf.get(hit.id) ?? null,
    textRank: index + 1,
    rrf: 0,
  }));
  const vectorTop = selectExcerpts(
    vectorRanked.filter((hit) => passesRelevance(hit.similarity, hit.textRank, hit.vectorRank)),
    query,
  );
  const keywordTop = selectExcerpts(
    keywordRanked.filter((hit) => passesRelevance(hit.similarity, hit.textRank, hit.vectorRank)),
    query,
  );

  const fused = fuseRrf([vectorHits, textHits], (hit) => hit.id);
  const hybridPool = fused
    .map((hit) => ({
      ...hit.item,
      rrf: hit.score,
      vectorRank: hit.ranks[0] ?? null,
      textRank: hit.ranks[1] ?? null,
    }))
    .filter((hit) => hit.content.length > 0 && passesRelevance(hit.similarity, hit.textRank, hit.vectorRank))
    .sort((left, right) => queryOverlap(right.content, query) - queryOverlap(left.content, query) || right.rrf - left.rrf);
  const hybridTop = selectExcerpts(hybridPool, query);

  const productionSearch = await searchKnowledge(orgId, query, embeddings);
  const productionHits = productionSearch.sources.map(fromProduction);

  const vectorResult = judge(item, vectorTop);
  const keyword = judge(item, keywordTop);
  const hybrid = judge(item, hybridTop);
  const production = judge(item, productionHits);
  const excerptDropped = item.score_retrieval && item.expect.found && !production.pass && hybrid.pass && sameChunkSet(hybridTop, productionHits);
  const sameChunks = sameChunkSet(hybridTop, productionHits);

  return {
    id: item.id,
    org: item.org,
    category: item.category,
    question: item.question,
    note: item.note,
    vector: vectorResult,
    keyword,
    hybrid,
    production,
    excerptDropped,
    sameChunks,
    pool: {
      vector20: containsGold(item, vectorRanked),
      keyword20: containsGold(item, keywordRanked),
      fused: containsGold(item, fused.map((hit) => hit.item)),
      gated: containsGold(item, hybridPool),
    },
    bestSimilarity: productionSearch.bestSimilarity,
  };
}

export function judge(item: EvalCase, hits: Hit[]): MethodResult {
  if (!item.score_retrieval) return { pass: true, reason: "not scored", hits };
  const failure = failureReason(item, hits);
  return { pass: failure === null, reason: failure ?? "pass", hits: hits.map(slimHit) };
}

function failureReason(item: EvalCase, hits: Hit[]): string | null {
  const leaked = hits.filter((hit) => containsAny(hit.content, item.expect.leak ?? []));
  if (leaked.length > 0) return `leaked ${item.expect.leak?.join(", ")} via ${leaked[0]?.documentName}`;
  if (!item.expect.found) {
    if (hits.length > 0) {
      return `expected no sources, got ${hits.map((hit) => hit.documentName).join(", ")}`;
    }
    return null;
  }
  if (hits.length === 0) return "no sources";
  const documents = item.expect.documents ?? [];
  if (documents.length > 0) {
    const mode = item.expect.document_match ?? "any";
    const ok = mode === "all"
      ? documents.every((name) => hits.some((hit) => hit.documentName.includes(name)))
      : documents.some((name) => hits.some((hit) => hit.documentName.includes(name)));
    if (!ok) return `documents ${mode} missed: ${documents.join(" | ")}`;
  }
  const spans = item.expect.must_include ?? [];
  if (item.expect.same_source && spans.length > 0) {
    if (!hits.some((hit) => spans.every((span) => has(hit.content, span)))) return `spans not in one source: ${spans.join(" | ")}`;
  } else if (!spans.every((span) => hits.some((hit) => has(hit.content, span)))) {
    const missing = spans.filter((span) => !hits.some((hit) => has(hit.content, span)));
    return `missing span: ${missing.join(" | ")}`;
  }
  for (const group of item.expect.groups ?? []) {
    if (!hits.some((hit) => group.some((span) => has(hit.content, span)))) return `missing group: ${group.join(" | ")}`;
  }
  return null;
}

function containsGold(item: EvalCase, hits: Hit[]): boolean {
  if (!item.score_retrieval || !item.expect.found) return false;
  return failureReason(item, hits) === null;
}

function containsAny(content: string, spans: string[]): boolean {
  return spans.some((span) => has(content, span));
}

function has(content: string, span: string): boolean {
  return content.toLowerCase().includes(span.toLowerCase());
}

function sameChunkSet(left: Hit[], right: Hit[]): boolean {
  const key = (hit: Hit) => `${hit.documentName}#${hit.pageNumber ?? ""}`;
  const a = left.map(key).sort().join("|");
  const b = right.map(key).sort().join("|");
  return a === b;
}

function fromProduction(source: SearchSource): Hit {
  return {
    id: "",
    documentName: source.documentName,
    content: source.content,
    pageNumber: source.pageNumber,
    similarity: source.similarity,
    rrf: source.rrf,
    vectorRank: source.vectorRank,
    textRank: source.textRank,
  };
}

function slimHit(hit: Hit): Hit {
  return { ...hit, content: hit.content.slice(0, 280) };
}

function queryOverlap(content: string, query: string): number {
  const terms = query.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length > 3);
  const lower = content.toLowerCase();
  return terms.filter((term) => lower.includes(term)).length;
}

function readHit(row: Record<string, unknown>): Hit {
  const page = row.page_number;
  const pageNumber = page === null || page === undefined ? null : Number(page);
  return {
    id: String(row.id ?? ""),
    documentName: String(row.filename ?? "Help document"),
    content: String(row.content ?? ""),
    pageNumber: pageNumber !== null && Number.isInteger(pageNumber) ? pageNumber : null,
    similarity: Number(row.similarity),
    rrf: 0,
    vectorRank: null,
    textRank: null,
  };
}

function halfvecLiteral(values: readonly number[]): string {
  if (values.some((value) => !Number.isFinite(value))) throw new Error("embedding values must be finite");
  return `[${values.join(",")}]`;
}

function resultRows(result: unknown): Record<string, unknown>[] {
  if (result && typeof result === "object" && "rows" in result && Array.isArray(result.rows)) {
    return result.rows.filter((row): row is Record<string, unknown> => typeof row === "object" && row !== null);
  }
  return [];
}
