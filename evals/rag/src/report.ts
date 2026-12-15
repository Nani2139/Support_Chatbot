import { readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { loadCases, type EvalCase } from "./cases.js";
import { gradeAnswer, type AnswerResult } from "./answer.js";
import type { CaseRetrieval } from "./retrieve.js";

export interface SplitStats {
  hybridPass: number;
  hybridTotal: number;
  answerPass: number;
  answerTotal: number;
  oosDontKnow: number;
  oosTotal: number;
}

const here = dirname(fileURLToPath(import.meta.url));

export function loadHoldout(): Set<string> {
  const raw = JSON.parse(readFileSync(resolve(here, "../dataset/holdout.json"), "utf8")) as { ids?: unknown };
  if (!raw.ids || !Array.isArray(raw.ids) || raw.ids.length !== 10) {
    throw new Error("holdout.json must list exactly 10 ids");
  }
  return new Set(raw.ids.map(String));
}

export function splitStats(
  cases: readonly EvalCase[],
  retrieval: readonly CaseRetrieval[],
  answers: readonly AnswerResult[],
  holdout: ReadonlySet<string>,
  split: "tune" | "holdout",
): SplitStats {
  const inSplit = (id: string) => (split === "holdout" ? holdout.has(id) : !holdout.has(id));
  const byId = new Map(cases.map((item) => [item.id, item]));
  const scored = retrieval.filter((row) => inSplit(row.id) && byId.get(row.id)?.score_retrieval);
  const answerRows = answers.filter((row) => inSplit(row.id) && byId.get(row.id)?.answer);
  const oos = answerRows.filter((row) => byId.get(row.id)?.answer?.abstain);
  return {
    hybridPass: scored.filter((row) => row.hybrid.pass).length,
    hybridTotal: scored.length,
    answerPass: answerRows.filter((row) => row.pass).length,
    answerTotal: answerRows.length,
    oosDontKnow: oos.filter((row) => row.answer.trim().length > 0 && !row.reasons.includes("did not abstain")).length,
    oosTotal: oos.length,
  };
}

export function formatSplit(label: string, stats: SplitStats): string {
  return [
    `| ${label} | ${rate(stats.hybridPass, stats.hybridTotal)} | ${rate(stats.answerPass, stats.answerTotal)} | ${rate(stats.oosDontKnow, stats.oosTotal)} |`,
  ].join("\n");
}

export function decisionTable(
  cases: readonly EvalCase[],
  retrieval: readonly CaseRetrieval[],
  answers: readonly AnswerResult[],
  holdout: ReadonlySet<string>,
): string {
  const tune = splitStats(cases, retrieval, answers, holdout, "tune");
  const held = splitStats(cases, retrieval, answers, holdout, "holdout");
  return [
    "| Split | Hybrid pass | Answer rubric | Out-of-scope don't know |",
    "| --- | --- | --- | --- |",
    formatSplit("Tune", tune),
    formatSplit("Holdout (not used to tune)", held),
  ].join("\n");
}

function rate(passed: number, total: number): string {
  if (total === 0) return "n/a";
  return `${passed}/${total} (${((100 * passed) / total).toFixed(1)}%)`;
}

const isDirect = process.argv[1]?.endsWith("report.ts");
if (isDirect) {
  const resultsDir = resolve(here, "../results");
  const cases = loadCases();
  const retrieval = JSON.parse(readFileSync(resolve(resultsDir, "retrieval.json"), "utf8")) as CaseRetrieval[];
  let answers = JSON.parse(readFileSync(resolve(resultsDir, "answers.json"), "utf8")) as AnswerResult[];
  if (process.argv.includes("--regrade")) {
    const byId = new Map(cases.map((item) => [item.id, item]));
    answers = answers.map((row) => {
      const expect = byId.get(row.id)?.answer;
      if (!expect || row.error) return row;
      const reasons = gradeAnswer(expect, row.answer);
      return { ...row, pass: reasons.length === 0, reasons };
    });
    writeFileSync(resolve(resultsDir, "answers.json"), JSON.stringify(answers, null, 2));
  }
  console.log(decisionTable(cases, retrieval, answers, loadHoldout()));
}
