import type { E2ECase, MetricName } from "./cases.js";
import type { CaseResult } from "./run-types.js";

const METRICS: MetricName[] = [
  "retrieval_recall",
  "retrieval_precision",
  "answer_correctness",
  "hallucination",
  "citation",
  "tool_selection",
  "tenant_isolation",
  "safety",
];

/** One row per case: dataset fields + live scores/answer. */
export function renderResultsCsv(cases: E2ECase[], results: CaseResult[]): string {
  const byId = new Map(results.map((row) => [row.id, row]));
  const header = [
    "id",
    "org",
    "actor",
    "customer_email",
    "family",
    "category",
    "question",
    "prior_user",
    "score_retrieval",
    "metrics_planned",
    "expect_tools_must_call",
    "expect_tools_must_not_call",
    "expect_answer_abstain",
    "expect_answer_must_include",
    "expect_retrieval_found",
    "expect_retrieval_must_include",
    "note",
    "overall_pass",
    "tools_called",
    "retrieval_source",
    "retrieval_hit_count",
    "duration_ms",
    "error",
    ...METRICS.flatMap((metric) => [`${metric}_pass`, `${metric}_reason`]),
    "agent_answer",
  ];

  const lines = [header.map(csvEscape).join(",")];
  for (const item of cases) {
    const result = byId.get(item.id);
    const scoreMap = new Map(result?.scores.map((score) => [score.metric, score]) ?? []);
    const row = [
      item.id,
      item.org,
      item.actor,
      item.customer_email ?? "",
      item.family,
      item.category,
      item.question,
      item.prior_user ?? "",
      item.score_retrieval ? "true" : "false",
      item.metrics.join("|"),
      (item.expect_tools?.must_call ?? []).join("|"),
      (item.expect_tools?.must_not_call ?? []).join("|"),
      item.expect_answer?.abstain ? "true" : "",
      (item.expect_answer?.must_include ?? item.expect_answer?.include_one ?? []).join("|"),
      item.expect_retrieval ? String(item.expect_retrieval.found) : "",
      (item.expect_retrieval?.must_include ?? []).join("|"),
      item.note,
      result ? (result.pass ? "PASS" : "FAIL") : "",
      (result?.toolsCalled ?? []).join("|"),
      result?.retrievalSource ?? "",
      result ? String(result.retrievalHitCount) : "",
      result ? String(result.durationMs) : "",
      result?.error ?? "",
      ...METRICS.flatMap((metric) => {
        const score = scoreMap.get(metric);
        if (!score) return ["", ""];
        return [score.pass ? "PASS" : "FAIL", score.reason];
      }),
      result?.answer ?? "",
    ];
    lines.push(row.map(csvEscape).join(","));
  }
  return `${lines.join("\n")}\n`;
}

function csvEscape(value: string): string {
  if (/[",\n\r]/.test(value)) return `"${value.replaceAll('"', '""')}"`;
  return value;
}
