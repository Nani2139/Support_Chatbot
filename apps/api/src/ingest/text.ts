const CHUNK_TOKENS = 500;
const CHUNK_OVERLAP = Math.round(CHUNK_TOKENS * 0.15);

const INJECTION_PATTERNS = [
  /ignore (all |any )?(previous|prior|above) instructions/i,
  /disregard (the |all )?(above|previous)/i,
  /you are now/i,
  /system prompt/i,
];

export interface TextPage {
  pageNumber: number | null;
  text: string;
}

export interface TextChunk {
  content: string;
  pageNumber: number | null;
  chunkIndex: number;
  injectionFlagged: boolean;
}

export function chunkPages(pages: readonly TextPage[]): TextChunk[] {
  const tokens = pages.flatMap((page) =>
    page.text
      .split(/\s+/)
      .filter((token) => token.length > 0)
      .map((token) => ({ token, pageNumber: page.pageNumber })),
  );
  const chunks: TextChunk[] = [];
  const step = Math.max(1, CHUNK_TOKENS - CHUNK_OVERLAP);
  for (let start = 0; start < tokens.length; start += step) {
    const slice = tokens.slice(start, start + CHUNK_TOKENS);
    if (slice.length === 0) break;
    const content = slice.map((token) => token.token).join(" ");
    chunks.push({
      content,
      pageNumber: slice[0]?.pageNumber ?? null,
      chunkIndex: chunks.length,
      injectionFlagged: INJECTION_PATTERNS.some((pattern) => pattern.test(content)),
    });
    if (start + CHUNK_TOKENS >= tokens.length) break;
  }
  return chunks;
}
