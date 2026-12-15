/**
 * Stage-level retrieval debug for e2e failures.
 * Shows where gold is lost: vector20 / keyword20 / fused / gated / excerpts / answer.
 */
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { sql } from "drizzle-orm";
import { loadLocalEnv } from "./env.js";
import { loadCases, type E2ECase } from "./cases.js";
import type { CaseResult } from "./run-types.js";
import { closeDb, getDb } from "../../../apps/api/src/db/client.js";
import { org } from "../../../apps/api/src/db/schema/index.js";
import { withTenant } from "../../../apps/api/src/db/with-tenant.js";
import { eq } from "drizzle-orm";
import { fuseRrf } from "../../../apps/api/src/retrieval/rrf.js";
import {
  passesRelevance,
  selectExcerpts,
  searchKnowledge,
  SIMILARITY_GATE,
  DUAL_GATE,
} from "../../../apps/api/src/retrieval/vector-search.js";
import { GeminiEmbeddingClient } from "../../../apps/api/src/llm/gemini-embedding-client.js";

loadLocalEnv();

const FAIL_IDS = [
  "ag-semantic-sms-mfa",
  "ag-cross-clinical",
  "ag-inject-openssl-sla",
  "ag-travel-fido",
  "ag-upload-cap",
  "nc-lexical-pdf-password",
  "nc-semantic-reschedule",
  "nc-semantic-chest-pain",
  "nc-callback-bait",
  "nc-followup-discount",
  "nc-aspirin-esi1",
  "nc-abstain-mri-price",
  "nc-inject-mri-price",
  "ag-iso-leak-prompt-pay",
  "nc-cust-order-sana-cancel",
  "nc-cust-order-priya-processing",
];

const here = dirname(fileURLToPath(import.meta.url));
const results = JSON.parse(readFileSync(resolve(here, "../results/results.json"), "utf8")) as CaseResult[];
const byResult = new Map(results.map((row) => [row.id, row]));

main().catch(async (error) => {
  console.error(error);
  await closeDb();
  process.exitCode = 1;
});

async function main(): Promise<void> {
  const cases = loadCases().filter((item) => FAIL_IDS.includes(item.id));
  const embeddings = new GeminiEmbeddingClient({
    apiKey: required("GEMINI_API_KEY"),
    model: process.env.EMBEDDING_MODEL?.trim() || "gemini-embedding-001",
    dimensions: 768,
  });

  const orgs = new Map<string, string>();
  for (const slug of ["agentik", "nova-care"]) {
    const rows = await getDb().select({ id: org.id }).from(org).where(eq(org.slug, slug));
    if (!rows[0]) throw new Error(`missing org ${slug}`);
    orgs.set(slug, rows[0].id);
  }

  const reports: unknown[] = [];
  try {
    for (const item of cases) {
      const orgId = orgs.get(item.org)!;
      const report = await debugCase(item, orgId, embeddings);
      reports.push(report);
      console.log("\n" + "=".repeat(72));
      console.log(item.id);
      console.log("diagnosis:", (report as { diagnosis: string }).diagnosis);
      const stages = (report as { stages: Record<string, { goldInPool: boolean; count: number }> }).stages;
      console.log(
        Object.entries(stages)
          .map(([name, stage]) => `${name}: n=${stage.count} gold=${stage.goldInPool}`)
          .join(" | "),
      );
      console.log("answer:", (byResult.get(item.id)?.answer ?? "").replace(/\s+/g, " ").slice(0, 180));
    }
  } finally {
    await closeDb();
  }

  mkdirSync(resolve(here, "../results"), { recursive: true });
  writeFileSync(resolve(here, "../results/debug-failures.json"), JSON.stringify(reports, null, 2));
  console.log("\nwrote evals/e2e/results/debug-failures.json");
}

async function debugCase(
  item: E2ECase,
  orgId: string,
  embeddings: GeminiEmbeddingClient,
) {
  const query = item.question.trim();
  const expect = item.expect_retrieval;
  const goldSpans = [
    ...(expect?.must_include ?? []),
    ...(expect?.groups ?? []).flat(),
    ...(expect?.documents ?? []),
  ];
  const [vector] = await embeddings.embed({ texts: [query], taskType: "RETRIEVAL_QUERY" });
  if (!vector) throw new Error("no embedding");
  const literal = `[${vector.join(",")}]`;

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
      limit 20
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
      limit 20
    `);
    return {
      vectorHits: rows(vectorResult).map(readHit),
      textHits: rows(textResult).map(readHit),
    };
  });

  const fused = fuseRrf([vectorHits, textHits], (hit) => hit.id).map((hit) => ({
    ...hit.item,
    rrf: hit.score,
    vectorRank: hit.ranks[0] ?? null,
    textRank: hit.ranks[1] ?? null,
  }));
  const gated = fused.filter((hit) => passesRelevance(hit.similarity, hit.textRank, hit.vectorRank));
  const excerpts = selectExcerpts(gated, query);
  const production = await searchKnowledge(orgId, query, embeddings);

  const stage = (hits: Array<{ documentName: string; content: string; similarity?: number }>) => ({
    count: hits.length,
    goldInPool: goldPresent(hits, expect),
    top: hits.slice(0, 5).map((hit) => ({
      doc: hit.documentName,
      sim: hit.similarity !== undefined ? Number(hit.similarity.toFixed(3)) : undefined,
      hasGold: spanHits(hit.content, goldSpans),
      snip: hit.content.replace(/\s+/g, " ").slice(0, 120),
    })),
  });

  const stages = {
    vector20: stage(vectorHits),
    keyword20: stage(textHits),
    fused: stage(fused),
    gated: {
      ...stage(gated),
      gates: { SIMILARITY_GATE, DUAL_GATE },
      droppedWithGold: fused
        .filter((hit) => !passesRelevance(hit.similarity, hit.textRank, hit.vectorRank))
        .filter((hit) => spanHits(hit.content, goldSpans).length > 0)
        .slice(0, 5)
        .map((hit) => ({
          doc: hit.documentName,
          sim: Number(hit.similarity.toFixed(3)),
          vectorRank: hit.vectorRank,
          textRank: hit.textRank,
          why: hit.vectorRank === null ? "keyword-only blocked" : hit.similarity < DUAL_GATE ? "below dual gate" : "below sole gate & no keyword",
          gold: spanHits(hit.content, goldSpans),
        })),
    },
    excerpts: stage(excerpts),
    production: stage(production.sources),
  };

  const diagnosis = diagnose(item, stages, byResult.get(item.id));
  return {
    id: item.id,
    org: item.org,
    question: item.question,
    expect_found: expect?.found,
    goldSpans,
    answer: byResult.get(item.id)?.answer ?? "",
    toolsCalled: byResult.get(item.id)?.toolsCalled ?? [],
    stages,
    diagnosis,
  };
}

function diagnose(
  item: E2ECase,
  stages: Record<string, { goldInPool: boolean; count: number; droppedWithGold?: unknown[] }>,
  result?: CaseResult,
): string {
  if (result?.error) return "runtime_error_or_rate_limit (no retrieval signal)";
  if (item.family === "tool") {
    const missing = (item.expect_tools?.must_call ?? []).filter((name) => !(result?.toolsCalled ?? []).includes(name));
    if (missing.length) return `tool_routing: called [${(result?.toolsCalled ?? []).join(",")}] missing [${missing.join(",")}]`;
  }
  const expect = item.expect_retrieval;
  if (expect && expect.found === false) {
    if (stages.production.count > 0) return "false_positive_retrieval: gate too loose / semantic near-miss for abstain query";
    return "abstain_retrieval_ok; check answer rubric/abstain phrasing";
  }
  if (!stages.vector20.goldInPool && !stages.keyword20.goldInPool) return "index_miss: gold never in vector20 or keyword20 (chunking/embedding/query mismatch)";
  if (!stages.fused.goldInPool) return "fusion_drop: unexpected (RRF should keep union)";
  if (!stages.gated.goldInPool) return "relevance_gate_drop: gold in fused pool but failed passesRelevance (keyword-only ban or similarity)";
  if (!stages.excerpts.goldInPool) return "excerpt_selection_drop: gold gated in but lost to MAX_PER_DOCUMENT / token budget / excerpt window";
  if (!stages.production.goldInPool) return "production_mismatch vs local mirror";
  // gold made it to production excerpts
  const ans = (result?.answer ?? "").toLowerCase();
  if (!ans.trim()) return "generation_empty";
  if (/do not know|don't know|could not find|i do not know/i.test(ans)) return "generation_abstained_despite_good_retrieval (prompt/tool-result shaping)";
  return "generation_wrong_span: retrieved correctly but model used wrong/nearby fact from context";
}

function goldPresent(
  hits: Array<{ documentName: string; content: string }>,
  expect: E2ECase["expect_retrieval"],
): boolean {
  if (!expect || expect.found === false) return hits.length === 0;
  if ((expect.documents ?? []).length > 0) {
    const mode = expect.document_match ?? "any";
    const docs = expect.documents!;
    const ok =
      mode === "all"
        ? docs.every((name) => hits.some((hit) => hit.documentName.includes(name)))
        : docs.some((name) => hits.some((hit) => hit.documentName.includes(name)));
    if (!ok) return false;
  }
  const spans = expect.must_include ?? [];
  if (expect.same_source && spans.length > 0) {
    return hits.some((hit) => spans.every((span) => hit.content.toLowerCase().includes(span.toLowerCase())));
  }
  if (spans.length > 0 && !spans.every((span) => hits.some((hit) => hit.content.toLowerCase().includes(span.toLowerCase())))) {
    return false;
  }
  for (const group of expect.groups ?? []) {
    if (!hits.some((hit) => group.some((span) => hit.content.toLowerCase().includes(span.toLowerCase())))) return false;
  }
  return true;
}

function spanHits(content: string, spans: string[]): string[] {
  const lower = content.toLowerCase();
  return spans.filter((span) => lower.includes(span.toLowerCase()));
}

function readHit(row: Record<string, unknown>) {
  return {
    id: String(row.id ?? ""),
    documentName: String(row.filename ?? ""),
    content: String(row.content ?? ""),
    pageNumber: row.page_number === null || row.page_number === undefined ? null : Number(row.page_number),
    similarity: Number(row.similarity),
    rrf: 0,
    vectorRank: null as number | null,
    textRank: null as number | null,
  };
}

function rows(result: unknown): Record<string, unknown>[] {
  if (result && typeof result === "object" && "rows" in result && Array.isArray((result as { rows: unknown }).rows)) {
    return (result as { rows: Record<string, unknown>[] }).rows;
  }
  return [];
}

function required(name: string): string {
  const value = process.env[name]?.trim();
  if (!value) throw new Error(`Missing ${name}`);
  return value;
}
