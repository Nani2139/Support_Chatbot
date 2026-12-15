import type { Family, MetricName, OrgSlug } from "./cases.js";
import type { MetricScore } from "./grade.js";

export interface CaseResult {
  id: string;
  org: OrgSlug;
  actor: string;
  family: Family;
  category: string;
  question: string;
  pass: boolean;
  scores: MetricScore[];
  answer: string;
  toolsCalled: string[];
  retrievalSource: "live_search" | "db_production" | "none";
  retrievalHitCount: number;
  error?: string;
  durationMs: number;
}

export interface ProgressFile {
  version: string;
  apiBase: string;
  startedAt: string;
  updatedAt: string;
  results: CaseResult[];
  completedIds: string[];
}

export type { MetricName };
