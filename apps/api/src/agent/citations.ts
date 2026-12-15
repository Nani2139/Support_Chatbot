const CITATION = /\[(S\d+(?:\s*,\s*S\d+)*)\]/g;

export function hasCitation(answer: string): boolean {
  return /\[(?:S\d+)(?:\s*,\s*S\d+)*\]/.test(answer);
}

export function stripCitations(answer: string): string {
  return answer.replace(/\s*\[(?:S\d+)(?:\s*,\s*S\d+)*\]/g, "").replace(/[ \t]{2,}/g, " ").trim();
}

export function dropUnknownCitations(answer: string, labels: ReadonlySet<string>): string {
  return answer.replace(CITATION, (match, inner: string) => {
    const cited = inner.split(/\s*,\s*/);
    const known = cited.filter((label) => labels.has(label));
    if (known.length === 0) return "";
    if (known.length === cited.length) return match;
    return known.length === 1 ? `[${known[0]}]` : `[${known.join(", ")}]`;
  });
}

/** Holds a trailing "[" so a citation split across chunks is filtered once it closes. */
export class CitationStream {
  private pending = "";

  constructor(private readonly labels: ReadonlySet<string>) {}

  push(text: string): string {
    this.pending += text;
    const open = this.pending.lastIndexOf("[");
    const ready = open === -1 || this.pending.indexOf("]", open) !== -1 ? this.pending : this.pending.slice(0, open);
    this.pending = ready === this.pending ? "" : this.pending.slice(open);
    return dropUnknownCitations(ready, this.labels);
  }

  flush(): string {
    const rest = dropUnknownCitations(this.pending, this.labels);
    this.pending = "";
    return rest;
  }
}
