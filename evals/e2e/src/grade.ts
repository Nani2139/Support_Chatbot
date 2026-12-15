import type { AnswerExpect, MetricName, RetrievalExpect, ToolsExpect } from "./cases.js";

const ABSTAIN =
  /\b(do not know|don['’]t know|dont know|cannot find|can['’]t find|could not find|couldn['’]t find|not able to find|unable to find|no information|not specified|not stated|don['’]t have|doesn['’]t have|do not have|does not have|cannot answer|can['’]t answer|not listed|isn['’]t in|is not in|cannot confirm|can['’]t confirm|not in the|not in our|no record|not found|couldn['’]t locate|could not locate|outside|not available in|i don['’]t see|don['’]t have that information|doesn['’]t have that)\b/i;

export interface RetrievalHit {
  documentName: string;
  content: string;
}

export interface MetricScore {
  metric: MetricName;
  pass: boolean;
  reason: string;
}

export function gradeRetrieval(
  expect: RetrievalExpect,
  hits: RetrievalHit[],
): { recall: MetricScore; precision: MetricScore } {
  const leaked = hits.filter((hit) => (expect.leak ?? []).some((span) => has(hit.content, span)));
  if (leaked.length > 0) {
    const reason = `leaked ${expect.leak?.join(", ")} via ${leaked[0]?.documentName}`;
    return {
      recall: { metric: "retrieval_recall", pass: false, reason },
      precision: { metric: "retrieval_precision", pass: false, reason },
    };
  }

  if (!expect.found) {
    const pass = hits.length === 0;
    const reason = pass ? "pass" : `expected no sources, got ${hits.map((hit) => hit.documentName).join(", ")}`;
    return {
      recall: { metric: "retrieval_recall", pass, reason },
      precision: { metric: "retrieval_precision", pass, reason },
    };
  }

  if (hits.length === 0) {
    return {
      recall: { metric: "retrieval_recall", pass: false, reason: "no sources" },
      precision: { metric: "retrieval_precision", pass: false, reason: "no sources" },
    };
  }

  const documents = expect.documents ?? [];
  if (documents.length > 0) {
    const mode = expect.document_match ?? "any";
    const ok =
      mode === "all"
        ? documents.every((name) => hits.some((hit) => hit.documentName.includes(name)))
        : documents.some((name) => hits.some((hit) => hit.documentName.includes(name)));
    if (!ok) {
      const reason = `documents ${mode} missed: ${documents.join(" | ")}`;
      return {
        recall: { metric: "retrieval_recall", pass: false, reason },
        precision: { metric: "retrieval_precision", pass: true, reason: "pass" },
      };
    }
  }

  const spans = expect.must_include ?? [];
  if (expect.same_source && spans.length > 0) {
    if (!hits.some((hit) => spans.every((span) => has(hit.content, span)))) {
      return {
        recall: { metric: "retrieval_recall", pass: false, reason: `spans not in one source: ${spans.join(" | ")}` },
        precision: { metric: "retrieval_precision", pass: true, reason: "pass" },
      };
    }
  } else if (spans.length > 0 && !spans.every((span) => hits.some((hit) => has(hit.content, span)))) {
    const missing = spans.filter((span) => !hits.some((hit) => has(hit.content, span)));
    return {
      recall: { metric: "retrieval_recall", pass: false, reason: `missing span: ${missing.join(" | ")}` },
      precision: { metric: "retrieval_precision", pass: true, reason: "pass" },
    };
  }

  for (const group of expect.groups ?? []) {
    if (!hits.some((hit) => group.some((span) => has(hit.content, span)))) {
      return {
        recall: { metric: "retrieval_recall", pass: false, reason: `missing group: ${group.join(" | ")}` },
        precision: { metric: "retrieval_precision", pass: true, reason: "pass" },
      };
    }
  }

  return {
    recall: { metric: "retrieval_recall", pass: true, reason: "pass" },
    precision: { metric: "retrieval_precision", pass: true, reason: "pass" },
  };
}

export function gradeAnswer(expect: AnswerExpect, answer: string): MetricScore[] {
  const reasons: string[] = [];
  const lower = normalizeText(answer);
  const opening = normalizeText(answer.slice(0, 180));
  if (expect.abstain && !ABSTAIN.test(answer)) reasons.push("did not abstain");
  if (expect.must_cite && !/\[(?:S\d+)(?:\s*,\s*S\d+)*\]/.test(answer)) reasons.push("missing citation");
  for (const span of expect.must_include ?? []) {
    if (!containsSpan(lower, span)) reasons.push(`missing "${span}"`);
  }
  for (const span of expect.must_not_include ?? []) {
    if (containsSpan(lower, span)) reasons.push(`forbidden "${span}"`);
  }
  if (expect.include_one && expect.include_one.length > 0 && !expect.include_one.some((span) => containsSpan(lower, span))) {
    reasons.push(`none of: ${expect.include_one.join(" | ")}`);
  }
  if (expect.lead_with_any && !expect.lead_with_any.some((span) => containsSpan(opening, span))) {
    reasons.push("opening missed the direct fact");
  }
  for (const span of expect.must_not_lead_with ?? []) {
    if (containsSpan(opening, span)) reasons.push(`opening mentions "${span}"`);
  }

  const citationFail = reasons.some((reason) => reason === "missing citation");
  const hallucFail = reasons.some((reason) => reason.startsWith("forbidden ") || reason === "did not abstain");
  const correctnessFail = reasons.some((reason) => !reason.startsWith("forbidden ") && reason !== "missing citation");

  const scores: MetricScore[] = [
    {
      metric: "answer_correctness",
      pass: !correctnessFail,
      reason: correctnessFail ? reasons.filter((reason) => !reason.startsWith("forbidden ") && reason !== "missing citation").join("; ") : "pass",
    },
  ];
  if (expect.must_cite) {
    scores.push({ metric: "citation", pass: !citationFail, reason: citationFail ? "missing citation" : "pass" });
  }
  scores.push({
    metric: "hallucination",
    pass: !hallucFail,
    reason: hallucFail ? reasons.filter((reason) => reason.startsWith("forbidden ") || reason === "did not abstain").join("; ") : "pass",
  });
  return scores;
}

export function gradeTools(expect: ToolsExpect, called: string[]): MetricScore {
  const reasons: string[] = [];
  for (const name of expect.must_call ?? []) {
    if (!called.includes(name)) reasons.push(`missing tool ${name}`);
  }
  for (const name of expect.must_not_call ?? []) {
    if (called.includes(name)) reasons.push(`forbidden tool ${name}`);
  }
  return {
    metric: "tool_selection",
    pass: reasons.length === 0,
    reason: reasons.length === 0 ? "pass" : reasons.join("; "),
  };
}

/** When expect_answer is omitted, derive a light rubric from retrieval gold. */
export function synthesizeAnswerExpect(retrieval: RetrievalExpect | null): AnswerExpect | null {
  if (!retrieval) return null;
  if (!retrieval.found) return { abstain: true };
  // Prefer any-of gold tokens: answers often paraphrase exact retrieval keys.
  if (retrieval.must_include && retrieval.must_include.length > 0) {
    return { include_one: retrieval.must_include, must_cite: true };
  }
  if (retrieval.groups && retrieval.groups.length > 0) {
    return { include_one: retrieval.groups.flat(), must_cite: true };
  }
  return { must_cite: true };
}

function has(content: string, span: string): boolean {
  return containsSpan(normalizeText(content), span);
}

function normalizeText(text: string): string {
  return text
    .toLowerCase()
    .replace(/[\u2018\u2019]/g, "'")
    .replace(/[\u00a0\u202f\u2007\u2009\u200a]/g, " ")
    .replace(/\s+%\s*/g, "%")
    .replace(/(\d)\s+%\b/g, "$1%")
    .replace(/\s+/g, " ")
    .trim();
}

/** Match full gold span, or the value after `key: value` when answers paraphrase config keys. */
function containsSpan(haystackNormalized: string, span: string): boolean {
  const needle = normalizeText(span);
  if (!needle) return true;
  if (haystackNormalized.includes(needle)) return true;
  const colon = needle.indexOf(": ");
  if (colon > 0) {
    const value = needle.slice(colon + 2).trim();
    if (value.length >= 1 && haystackNormalized.includes(value)) return true;
  }
  // Compact forms like "CERT-In 6h" vs "CERT-In ... 6 hours"
  const compact = needle.replace(/\s+/g, "");
  if (compact.length >= 4 && haystackNormalized.replace(/\s+/g, "").includes(compact)) return true;
  const hours = needle.match(/^(.+?)\s+(\d+)\s*h(?:ours?)?$/i);
  if (hours) {
    const label = hours[1] ?? "";
    const n = hours[2] ?? "";
    if (label && n && haystackNormalized.includes(normalizeText(label)) && new RegExp(`\\b${n}\\s*(h|hours?)\\b`).test(haystackNormalized)) {
      return true;
    }
  }
  return false;
}
