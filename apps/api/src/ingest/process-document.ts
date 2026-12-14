import { createHash } from "node:crypto";
import { UnrecoverableError } from "bullmq";
import { and, eq, inArray, sql } from "drizzle-orm";
import { loadLlmConfig } from "../config/llm-config.js";
import { document, documentChunk, documentFile } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import { GeminiEmbeddingClient } from "../llm/gemini-embedding-client.js";
import type { EmbeddingClient } from "../llm/types.js";
import { INGEST_ATTEMPTS, type IngestJobData } from "./enqueue.js";
import { extractChunks, IngestRejected, type UploadKind } from "./extract.js";
import { readUpload } from "./storage.js";

const EMBED_BATCH = 8;

let failAfterEmbeddingCount: number | null = null;
const failEveryAttemptFor = new Set<string>();

/** The next ingest throws once, after this many embeddings have been produced. */
export function failOnceAfterEmbeddingCount(count: number): void {
  if (count < 1) throw new Error("embedding failure count must be positive");
  failAfterEmbeddingCount = count;
}

/** Every attempt for this document throws before chunks are written. */
export function failEveryIngestAttempt(documentId: string): void {
  failEveryAttemptFor.add(documentId);
}

class IngestSkipped extends Error {
  constructor() {
    super("Ingest skipped");
    this.name = "IngestSkipped";
  }
}

export async function processIngestJob(job: {
  data: IngestJobData;
  attemptsMade: number;
  attempts?: number;
  uploadDir?: string;
}): Promise<void> {
  const attempts = job.attempts ?? INGEST_ATTEMPTS;
  try {
    await ingestDocument(job.data, job.uploadDir ?? (process.env.UPLOAD_DIR?.trim() || "data/uploads"));
  } catch (error) {
    if (error instanceof IngestSkipped) return;
    const lastAttempt = job.attemptsMade + 1 >= attempts;
    if (error instanceof IngestRejected || lastAttempt) {
      await markDocument(job.data, "failed", error instanceof Error ? error.message : "Ingest failed");
      if (error instanceof IngestRejected) throw new UnrecoverableError(error.message);
    } else {
      await markDocument(job.data, "pending", null);
    }
    throw error;
  }
}

async function ingestDocument(data: IngestJobData, uploadDir: string): Promise<void> {
  const claimed = await withTenant(data.orgId, (tx) =>
    tx
      .update(document)
      .set({ status: "processing", error: null, updatedAt: new Date() })
      .where(
        and(
          eq(document.id, data.documentId),
          eq(document.indexVersion, data.indexVersion),
          inArray(document.status, ["pending", "failed", "processing"]),
        ),
      )
      .returning({ id: document.id }),
  );
  if (claimed.length === 0) throw new IngestSkipped();
  if (failEveryAttemptFor.has(data.documentId)) {
    throw new Error("forced ingest failure");
  }

  const files = await withTenant(data.orgId, (tx) =>
    tx
      .select({ storageKey: documentFile.storageKey, mimeType: documentFile.mimeType })
      .from(documentFile)
      .where(eq(documentFile.documentId, data.documentId)),
  );
  const file = files[0];
  if (!file) throw new IngestRejected("The uploaded file is missing");

  const bytes = await readUpload(uploadDir, file.storageKey);
  const kind: UploadKind = file.mimeType === "application/pdf" ? "pdf" : "utf8";
  const chunks = await extractChunks(bytes, kind);
  const prepared = chunks.map((chunk) => ({
    ...chunk,
    contentHash: createHash("sha256").update(chunk.content).digest("hex"),
  }));

  const reused = await reusedEmbeddings(
    data.orgId,
    prepared.map((chunk) => chunk.contentHash),
  );
  const missing = prepared.filter((chunk) => !reused.has(chunk.contentHash));
  const embedded = await embedMissing(missing.map((chunk) => chunk.content));
  const vectors = prepared.map((chunk) => {
    const existing = reused.get(chunk.contentHash);
    if (existing) return existing;
    const vector = embedded.get(chunk.content);
    if (!vector) throw new Error(`Missing embedding for chunk ${chunk.chunkIndex}`);
    return vector;
  });

  await withTenant(data.orgId, async (tx) => {
    const locked = await tx
      .select({ indexVersion: document.indexVersion, status: document.status })
      .from(document)
      .where(eq(document.id, data.documentId))
      .for("update");
    const current = locked[0];
    if (!current || current.indexVersion !== data.indexVersion || current.status === "deleting") {
      throw new IngestSkipped();
    }
    await tx
      .delete(documentChunk)
      .where(
        and(
          eq(documentChunk.documentId, data.documentId),
          eq(documentChunk.indexVersion, data.indexVersion),
        ),
      );
    await tx.insert(documentChunk).values(
      prepared.map((chunk, index) => {
        const embedding = vectors[index];
        if (!embedding) throw new Error(`Missing embedding for chunk ${chunk.chunkIndex}`);
        return {
          orgId: data.orgId,
          documentId: data.documentId,
          indexVersion: data.indexVersion,
          chunkIndex: chunk.chunkIndex,
          content: chunk.content,
          pageNumber: chunk.pageNumber,
          contentHash: chunk.contentHash,
          injectionFlagged: chunk.injectionFlagged,
          embedding,
        };
      }),
    );
    await tx
      .delete(documentChunk)
      .where(
        and(
          eq(documentChunk.documentId, data.documentId),
          sql`${documentChunk.indexVersion} < ${data.indexVersion}`,
        ),
      );
    await tx
      .update(document)
      .set({
        status: "ready",
        activeVersion: data.indexVersion,
        error: null,
        updatedAt: new Date(),
      })
      .where(eq(document.id, data.documentId));
  });
}

async function reusedEmbeddings(orgId: string, hashes: string[]): Promise<Map<string, number[]>> {
  if (hashes.length === 0) return new Map();
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ contentHash: documentChunk.contentHash, embedding: documentChunk.embedding })
      .from(documentChunk)
      .where(and(eq(documentChunk.orgId, orgId), inArray(documentChunk.contentHash, hashes))),
  );
  const found = new Map<string, number[]>();
  for (const row of rows) {
    if (!found.has(row.contentHash) && row.embedding.length > 0) {
      found.set(row.contentHash, row.embedding);
    }
  }
  return found;
}

async function embedMissing(texts: string[]): Promise<Map<string, number[]>> {
  const vectors = new Map<string, number[]>();
  if (texts.length === 0) return vectors;
  const embeddings = embeddingClient();
  const unique = [...new Set(texts)];
  for (let start = 0; start < unique.length; start += EMBED_BATCH) {
    const batch = unique.slice(start, start + EMBED_BATCH);
    const embedded = await embeddings.embed({ texts: batch, taskType: "RETRIEVAL_DOCUMENT" });
    batch.forEach((text, index) => {
      const vector = embedded[index];
      if (!vector) throw new Error("Embedding response was short");
      vectors.set(text, vector);
    });
    consumeEmbeddingFault(vectors.size);
  }
  return vectors;
}

function consumeEmbeddingFault(produced: number): void {
  if (failAfterEmbeddingCount === null || produced < failAfterEmbeddingCount) return;
  failAfterEmbeddingCount = null;
  throw new Error("forced embedding failure");
}

function embeddingClient(): EmbeddingClient {
  const config = loadLlmConfig();
  return new GeminiEmbeddingClient({
    apiKey: config.geminiApiKey,
    model: config.embeddingModel,
    dimensions: config.embeddingDimensions,
  });
}

async function markDocument(
  data: IngestJobData,
  status: "pending" | "failed",
  error: string | null,
): Promise<void> {
  await withTenant(data.orgId, (tx) =>
    tx
      .update(document)
      .set({
        status,
        error: error?.slice(0, 500) ?? null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(document.id, data.documentId),
          eq(document.indexVersion, data.indexVersion),
          inArray(document.status, ["pending", "processing", "failed"]),
        ),
      ),
  );
}
