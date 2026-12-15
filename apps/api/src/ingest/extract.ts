import { extractText } from "unpdf";
import { chunkPages, type TextChunk } from "./text.js";

export class IngestRejected extends Error {
  constructor(message: string) {
    super(message);
    this.name = "IngestRejected";
  }
}

export type UploadKind = "pdf" | "utf8";

export function inspectUpload(bytes: Buffer): UploadKind {
  if (bytes.length === 0) {
    throw new IngestRejected("The file is empty");
  }
  if (bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "pdf";
  if (bytes.includes(0)) {
    throw new IngestRejected("Upload must be a PDF or UTF-8 text file");
  }
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    if (!text.trim()) throw new IngestRejected("The file is empty");
    return "utf8";
  } catch (error) {
    if (error instanceof IngestRejected) throw error;
    throw new IngestRejected("Upload must be a PDF or UTF-8 text file");
  }
}

export async function extractChunks(bytes: Buffer, kind: UploadKind, filename = "Document"): Promise<TextChunk[]> {
  const pages = kind === "pdf" ? await pdfPages(bytes) : utf8Pages(bytes);
  const chunks = chunkPages(pages, filename);
  if (chunks.length === 0) throw new IngestRejected("The file has no text");
  return chunks;
}

function utf8Pages(bytes: Buffer): { pageNumber: null; text: string }[] {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes).trim();
  if (!text) throw new IngestRejected("The file has no text");
  return [{ pageNumber: null, text }];
}

async function pdfPages(bytes: Buffer): Promise<{ pageNumber: number; text: string }[]> {
  try {
    const extracted = await extractText(new Uint8Array(bytes), { mergePages: false });
    const pages = extracted.text
      .map((text, index) => ({ pageNumber: index + 1, text: text.trim() }))
      .filter((page) => page.text.length > 0);
    if (pages.length === 0) throw new IngestRejected("The PDF has no text");
    return pages;
  } catch (error) {
    if (error instanceof IngestRejected) throw error;
    throw new IngestRejected("The PDF could not be read");
  }
}
