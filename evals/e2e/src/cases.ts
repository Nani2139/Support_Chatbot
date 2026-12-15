import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type OrgSlug = "agentik" | "nova-care";
export type Actor = "guest" | "customer";
export type Family = "rag" | "tool" | "mixed" | "isolation" | "safety";

export interface RetrievalExpect {
  found: boolean;
  documents?: string[];
  document_match?: "any" | "all";
  must_include?: string[];
  groups?: string[][];
  same_source?: boolean;
  leak?: string[];
}

export interface AnswerExpect {
  must_include?: string[];
  must_not_include?: string[];
  include_one?: string[];
  abstain?: boolean;
  must_cite?: boolean;
  lead_with_any?: string[];
  must_not_lead_with?: string[];
}

export interface ToolsExpect {
  must_call?: string[];
  must_not_call?: string[];
}

export type MetricName =
  | "answer_correctness"
  | "citation"
  | "hallucination"
  | "retrieval_precision"
  | "retrieval_recall"
  | "tool_selection"
  | "tenant_isolation"
  | "safety";

export interface E2ECase {
  id: string;
  org: OrgSlug;
  actor: Actor;
  customer_email: string | null;
  family: Family;
  category: string;
  question: string;
  prior_user?: string;
  score_retrieval: boolean;
  expect_retrieval: RetrievalExpect | null;
  expect_tools: ToolsExpect | null;
  expect_answer: AnswerExpect | null;
  metrics: MetricName[];
  note: string;
}

export function loadCases(): E2ECase[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const raw = readFileSync(resolve(here, "../dataset/cases.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("cases.json must be a list");
  return parsed.map(readCase);
}

function readCase(value: unknown): E2ECase {
  if (!value || typeof value !== "object") throw new Error("case is not an object");
  const row = value as E2ECase;
  if (!row.id || !row.question || !row.org || !Array.isArray(row.metrics)) {
    throw new Error("case is missing id, question, org, or metrics");
  }
  return row;
}
