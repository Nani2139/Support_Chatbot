const CITATION = /\[S(\d+)\]/g;

export function dropUnknownCitations(answer: string, labels: ReadonlySet<string>): string {
  return answer.replace(CITATION, (match, number: string) => (labels.has(`S${number}`) ? match : ""));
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
