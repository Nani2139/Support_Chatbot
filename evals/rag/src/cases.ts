import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type OrgSlug = "agentik" | "nova-care";

export interface RetrievalExpect {
  found: boolean;
  documents?: string[];
  document_match?: "any" | "all";
  must_include?: string[];
  /** Every inner list is OR. Every group must match somewhere in the hit set. */
  groups?: string[][];
  same_source?: boolean;
  /** If any retrieved text contains one of these, the case fails. */
  leak?: string[];
}

export interface AnswerExpect {
  must_include?: string[];
  must_not_include?: string[];
  include_one?: string[];
  abstain?: boolean;
  must_cite?: boolean;
  /** One of these must appear in the first 180 characters. */
  lead_with_any?: string[];
  /** None of these may appear in the first 180 characters. */
  must_not_lead_with?: string[];
}

export interface EvalCase {
  id: string;
  org: OrgSlug;
  category: string;
  question: string;
  prior_user?: string;
  score_retrieval: boolean;
  expect: RetrievalExpect;
  answer?: AnswerExpect;
  note: string;
}

export function loadCases(): EvalCase[] {
  const here = dirname(fileURLToPath(import.meta.url));
  const raw = readFileSync(resolve(here, "../dataset/cases.json"), "utf8");
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) throw new Error("cases.json must be a list");
  return parsed.map(readCase);
}

function readCase(value: unknown): EvalCase {
  if (!value || typeof value !== "object") throw new Error("case is not an object");
  const row = value as EvalCase;
  if (!row.id || !row.question || !row.expect) throw new Error("case is missing id, question, or expect");
  return row;
}
