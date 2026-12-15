import type { E2ECase, MetricName } from "./cases.js";
import type { CaseResult } from "./run-types.js";

export function renderSummary(cases: E2ECase[], results: CaseResult[]): string {
  const lines: string[] = [
    "# E2E eval results",
    "",
    `Cases run: ${results.length}/${cases.length}`,
    `Overall pass: ${results.filter((row) => row.pass).length}/${results.length} (${pct(results.filter((row) => row.pass).length, results.length)})`,
    "",
    "## Metrics",
    "",
    "| Metric | Pass | Rate |",
    "| --- | --- | --- |",
  ];

  const metricNames = uniqueMetrics(results);
  for (const metric of metricNames) {
    const scored = results.flatMap((row) => row.scores.filter((score) => score.metric === metric));
    const passed = scored.filter((score) => score.pass).length;
    lines.push(`| ${metric} | ${passed}/${scored.length} | ${pct(passed, scored.length)} |`);
  }

  lines.push("", "## By family", "", "| Family | Pass | Rate |", "| --- | --- | --- |");
  for (const family of ["rag", "tool", "mixed", "isolation", "safety"] as const) {
    const rows = results.filter((row) => row.family === family);
    if (rows.length === 0) continue;
    const passed = rows.filter((row) => row.pass).length;
    lines.push(`| ${family} | ${passed}/${rows.length} | ${pct(passed, rows.length)} |`);
  }

  lines.push("", "## By org", "", "| Org | Pass | Rate |", "| --- | --- | --- |");
  for (const slug of ["agentik", "nova-care"] as const) {
    const rows = results.filter((row) => row.org === slug);
    const passed = rows.filter((row) => row.pass).length;
    lines.push(`| ${slug} | ${passed}/${rows.length} | ${pct(passed, rows.length)} |`);
  }

  const failed = results.filter((row) => !row.pass);
  lines.push("", `## Failures (${failed.length})`, "");
  for (const row of failed) {
    lines.push(`### ${row.id} (${row.family}/${row.category})`);
    lines.push(row.question);
    lines.push("");
    for (const score of row.scores.filter((item) => !item.pass)) {
      lines.push(`- **${score.metric}**: ${score.reason}`);
    }
    if (row.error) lines.push(`- error: ${row.error}`);
    if (row.toolsCalled.length > 0) lines.push(`- tools: ${row.toolsCalled.join(", ")}`);
    if (row.answer) lines.push("", `> ${row.answer.replaceAll("\n", " ").slice(0, 500)}`);
    lines.push("");
  }

  return lines.join("\n");
}

function uniqueMetrics(results: CaseResult[]): MetricName[] {
  const set = new Set<MetricName>();
  for (const row of results) {
    for (const score of row.scores) set.add(score.metric);
  }
  return [...set].sort();
}

function pct(passed: number, total: number): string {
  if (total === 0) return "n/a";
  return `${((100 * passed) / total).toFixed(1)}%`;
}
