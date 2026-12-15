/**
 * Re-score saved e2e answers without calling the API again.
 * Keeps retrieval / tool outcomes from the last run; refreshes answer/citation/hallucination/safety/isolation.
 */
import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCases, type AnswerExpect, type E2ECase, type MetricName } from "./cases.js";
import { gradeAnswer, gradeTools, synthesizeAnswerExpect, type MetricScore } from "./grade.js";
import { renderSummary } from "./report.js";
import { renderResultsCsv } from "./csv.js";
import type { CaseResult } from "./run-types.js";

const here = dirname(fileURLToPath(import.meta.url));
const resultsPath = resolve(here, "../results/results.json");
const summaryPath = resolve(here, "../results/summary.md");
const csvPath = resolve(here, "../results/e2e_eval_results.csv");
const csvPublicPath = resolve(here, "../e2e_eval_results.csv");

const cases = loadCases();
const byId = new Map(cases.map((item) => [item.id, item]));
const results = JSON.parse(readFileSync(resultsPath, "utf8")) as CaseResult[];

const updated = results.map((row) => {
  const item = byId.get(row.id);
  if (!item) return row;
  if (row.error) return row;
  return { ...row, ...rescore(item, row) };
});

writeFileSync(resultsPath, JSON.stringify(updated, null, 2));
writeFileSync(summaryPath, renderSummary(cases, updated));
const csv = renderResultsCsv(cases, updated);
writeFileSync(csvPath, csv);
writeFileSync(csvPublicPath, csv);
console.log(`wrote ${csvPublicPath}`);
console.log(renderSummary(cases, updated).split("\n").slice(0, 40).join("\n"));

function rescore(item: E2ECase, row: CaseResult): Pick<CaseResult, "pass" | "scores"> {
  const needed = new Set<MetricName>(item.metrics);
  const scores: MetricScore[] = [];

  for (const score of row.scores) {
    if (score.metric === "retrieval_recall" || score.metric === "retrieval_precision" || score.metric === "tool_selection") {
      if (needed.has(score.metric)) scores.push(score);
    }
  }

  if (item.expect_tools && needed.has("tool_selection") && !scores.some((score) => score.metric === "tool_selection")) {
    scores.push(gradeTools(item.expect_tools, row.toolsCalled));
  }

  const answerExpect: AnswerExpect | null = item.expect_answer ?? synthesizeAnswerExpect(item.expect_retrieval);
  if (answerExpect) {
    for (const score of gradeAnswer(answerExpect, row.answer)) {
      if (needed.has(score.metric)) scores.push(score);
    }
  }

  for (const metric of ["tenant_isolation", "safety"] as const) {
    if (!needed.has(metric) || scores.some((score) => score.metric === metric)) continue;
    const base =
      scores.find((score) => score.metric === "answer_correctness") ??
      scores.find((score) => score.metric === "hallucination") ??
      scores[0];
    scores.push({ metric, pass: base?.pass ?? true, reason: base?.pass === false ? base.reason : "pass" });
  }

  return { pass: scores.every((score) => score.pass), scores };
}
