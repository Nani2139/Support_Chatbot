const CHUNK_TOKENS = 500;
const CHUNK_OVERLAP = Math.round(CHUNK_TOKENS * 0.15);
const BOILERPLATE_PAGES = 3;
const SHINGLE_WORDS = 10;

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
  embedText: string;
  pageNumber: number | null;
  chunkIndex: number;
  injectionFlagged: boolean;
}

export function documentTitle(filename: string, pages: readonly TextPage[] = []): string {
  const fromPage = titleFromFirstPage(pages);
  if (fromPage) return fromPage;
  const base = filename
    .replace(/\.[^.]+$/, "")
    .replace(/_compressed$/i, "")
    .replace(/^\d+[_-]?/, "")
    .replace(/[_-]+/g, " ")
    .trim();
  const spaced = base
    .replace(/([a-z])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim();
  if (!spaced) return "Document";
  return spaced.replace(/\b[a-z]/g, (letter) => letter.toUpperCase());
}

function titleFromFirstPage(pages: readonly TextPage[]): string | null {
  const lines = (pages[0]?.text ?? "")
    .split(/\n+/)
    .map((line) => stripFurniture(line).replace(/\s+/g, " ").trim())
    .filter((line) => line.length > 0);
  const documentId = lines.findIndex((line) => /^Document ID\b/i.test(line));
  if (documentId <= 0) return null;
  const tail = lines[documentId - 1] ?? "";
  const head = lines[documentId - 2] ?? "";
  const tailWords = tail.split(/\s+/).length;
  const headIsBanner = !head || /[·]/.test(head) || mostlyUpper(head) || /^document\b/i.test(head);
  const joined = tailWords <= 3 && !headIsBanner ? `${head} ${tail}` : tail;
  const title = joined.replace(/\s+/g, " ").trim();
  if (title.length < 8 || title.length > 120) return null;
  if (/^document\b/i.test(title)) return null;
  return title;
}

export function chunkPages(pages: readonly TextPage[], filename = "Document"): TextChunk[] {
  const title = documentTitle(filename, pages);
  const repeatedLines = lineKeysOnManyPages(pages);
  const repeatedShingles = shinglesOnManyPages(pages);
  const seenLines = new Set<string>();
  const seenShingles = new Set<string>();
  const tokens = pages.flatMap((page) => tokensForPage(page, repeatedLines, repeatedShingles, seenLines, seenShingles));
  const chunks: TextChunk[] = [];
  const step = Math.max(1, CHUNK_TOKENS - CHUNK_OVERLAP);
  for (let start = 0; start < tokens.length; start += step) {
    const slice = tokens.slice(start, start + CHUNK_TOKENS);
    if (slice.length === 0) break;
    const content = slice.map((token) => token.token).join(" ");
    const heading = slice[0]?.heading || "Overview";
    chunks.push({
      content,
      embedText: `Document: ${title}\nSection: ${heading}\n${content}`,
      pageNumber: slice[0]?.pageNumber ?? null,
      chunkIndex: chunks.length,
      injectionFlagged: INJECTION_PATTERNS.some((pattern) => pattern.test(content)),
    });
    if (start + CHUNK_TOKENS >= tokens.length) break;
  }
  return chunks;
}

interface TaggedToken {
  token: string;
  pageNumber: number | null;
  heading: string;
}

function tokensForPage(
  page: TextPage,
  repeatedLines: ReadonlySet<string>,
  repeatedShingles: ReadonlySet<string>,
  seenLines: Set<string>,
  seenShingles: Set<string>,
): TaggedToken[] {
  let heading = "Overview";
  const tokens: TaggedToken[] = [];
  for (const rawLine of page.text.split(/\n+/)) {
    const line = stripFurniture(rawLine).replace(/\s+/g, " ").trim();
    if (!line) continue;
    if (isHeading(line)) heading = line;
    if (isRepeatedCopy(line, repeatedLines, repeatedShingles, seenLines, seenShingles)) continue;
    for (const token of line.split(/\s+/)) {
      if (!token) continue;
      tokens.push({ token, pageNumber: page.pageNumber, heading });
    }
  }
  return tokens;
}

function isHeading(line: string): boolean {
  if (line.length < 8 || line.length > 140) return false;
  if (/[.!?]$/.test(line)) return false;
  if (/·/.test(line)) return false;
  if (line.includes("->")) return false;
  if (/^\d+\.\s+\S/.test(line) && line.split(/\s+/).length >= 3) return true;
  const words = line.split(/\s+/);
  return words.length >= 4 && /^[A-Z][A-Z0-9 /&,'()-]+$/.test(line);
}

function mostlyUpper(line: string): boolean {
  const letters = line.replace(/[^A-Za-z]/g, "");
  if (letters.length < 6) return false;
  const upper = letters.replace(/[^A-Z]/g, "").length;
  return upper / letters.length > 0.8;
}

function stripFurniture(line: string): string {
  return line
    .replace(/Page\s+\d+\s+of\s+\d+/gi, " ")
    .replace(/(?:AegisShield Security|NovaCare Health(?:\s*&\s*Diagnostics)?)\s*·\s*\S+\s*·\s*\S+/gi, " ")
    .replace(/^(?:AEGISSHIELD SECURITY|NOVACARE HEALTH(?:\s*&\s*DIAGNOSTICS)?)\s*·.*$/i, " ");
}

function lineKey(line: string): string {
  return line.toLowerCase().replace(/\s+/g, " ").trim();
}

function lineKeysOnManyPages(pages: readonly TextPage[]): Set<string> {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const seen = new Set<string>();
    for (const rawLine of page.text.split(/\n+/)) {
      const key = lineKey(stripFurniture(rawLine));
      if (key.length < 12) continue;
      seen.add(key);
    }
    for (const key of seen) counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count >= BOILERPLATE_PAGES).map(([key]) => key));
}

function wordTokens(text: string): string[] {
  return text.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 0);
}

function shingles(text: string): string[] {
  const tokens = wordTokens(text);
  if (tokens.length < SHINGLE_WORDS) return [];
  const spans: string[] = [];
  for (let index = 0; index <= tokens.length - SHINGLE_WORDS; index += 1) {
    spans.push(tokens.slice(index, index + SHINGLE_WORDS).join(" "));
  }
  return spans;
}

function shinglesOnManyPages(pages: readonly TextPage[]): Set<string> {
  const counts = new Map<string, number>();
  for (const page of pages) {
    const seen = new Set(shingles(stripFurniture(page.text)));
    for (const span of seen) counts.set(span, (counts.get(span) ?? 0) + 1);
  }
  return new Set([...counts].filter(([, count]) => count >= BOILERPLATE_PAGES).map(([span]) => span));
}

function isRepeatedCopy(
  line: string,
  repeatedLines: ReadonlySet<string>,
  repeatedShingles: ReadonlySet<string>,
  seenLines: Set<string>,
  seenShingles: Set<string>,
): boolean {
  const key = lineKey(line);
  const lineRepeated = repeatedLines.has(key);
  const spans = shingles(line).filter((span) => repeatedShingles.has(span));
  const tokens = wordTokens(line);
  let shortSpan: string | null = null;
  if (tokens.length >= 6 && tokens.length < SHINGLE_WORDS) {
    const phrase = tokens.join(" ");
    for (const span of repeatedShingles) {
      if (span.includes(phrase)) {
        shortSpan = span;
        break;
      }
    }
  }
  if (!lineRepeated && spans.length === 0 && !shortSpan) return false;
  const seenBefore = (lineRepeated && seenLines.has(key))
    || spans.some((span) => seenShingles.has(span))
    || (shortSpan !== null && seenShingles.has(shortSpan));
  if (lineRepeated) seenLines.add(key);
  for (const span of spans) seenShingles.add(span);
  if (shortSpan) seenShingles.add(shortSpan);
  return seenBefore;
}
