import { eq } from "drizzle-orm";
import { document, documentFile } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import { HttpError } from "../http/http-error.js";
import { publicErrorMessage } from "../http/public-message.js";
import { enqueueIngest, removeIngestJob } from "./enqueue.js";
import { removeUpload } from "./storage.js";

export interface DocumentRecord {
  id: string;
  kbId: string;
  filename: string;
  status: string;
  error: string | null;
  indexVersion: number;
  activeVersion: number | null;
}

export async function getDocument(orgId: string, documentId: string): Promise<DocumentRecord> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({
        id: document.id,
        kbId: document.kbId,
        filename: document.filename,
        status: document.status,
        error: document.error,
        indexVersion: document.indexVersion,
        activeVersion: document.activeVersion,
      })
      .from(document)
      .where(eq(document.id, documentId)),
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, "Document not found");
  return {
    ...row,
    error: row.error
      ? publicErrorMessage(row.error, "This file could not be prepared. Click Reindex to try again.")
      : null,
  };
}

export async function deleteDocument(input: {
  orgId: string;
  documentId: string;
  uploadDir: string;
  redisUrl: string | undefined;
}): Promise<void> {
  const located = await withTenant(input.orgId, async (tx) => {
    const locked = await tx
      .select({
        id: document.id,
        indexVersion: document.indexVersion,
      })
      .from(document)
      .where(eq(document.id, input.documentId))
      .for("update");
    const row = locked[0];
    if (!row) throw new HttpError(404, "Document not found");
    await tx
      .update(document)
      .set({ status: "deleting", updatedAt: new Date() })
      .where(eq(document.id, input.documentId));
    const files = await tx
      .select({ storageKey: documentFile.storageKey })
      .from(documentFile)
      .where(eq(documentFile.documentId, input.documentId));
    return { indexVersion: row.indexVersion, storageKey: files[0]?.storageKey ?? null };
  });

  await withTenant(input.orgId, (tx) =>
    tx.delete(document).where(eq(document.id, input.documentId)),
  );
  if (located.storageKey) await removeUpload(input.uploadDir, located.storageKey);
  if (input.redisUrl) {
    await removeIngestJob(input.redisUrl, input.documentId, located.indexVersion);
  }
}

export async function reindexDocument(input: {
  orgId: string;
  documentId: string;
  redisUrl: string | undefined;
}): Promise<{ id: string; status: "pending"; indexVersion: number }> {
  if (!input.redisUrl) throw new HttpError(503, "Document ingest is unavailable");
  const redisUrl = input.redisUrl;
  const next = await withTenant(input.orgId, async (tx) => {
    const locked = await tx
      .select({
        indexVersion: document.indexVersion,
        status: document.status,
      })
      .from(document)
      .where(eq(document.id, input.documentId))
      .for("update");
    const row = locked[0];
    if (!row) throw new HttpError(404, "Document not found");
    if (row.status === "deleting") throw new HttpError(409, "Document is being deleted");
    const indexVersion = row.indexVersion + 1;
    await tx
      .update(document)
      .set({
        indexVersion,
        status: "pending",
        error: null,
        updatedAt: new Date(),
      })
      .where(eq(document.id, input.documentId));
    return indexVersion;
  });
  await enqueueIngest(redisUrl, {
    orgId: input.orgId,
    documentId: input.documentId,
    indexVersion: next,
  });
  return { id: input.documentId, status: "pending", indexVersion: next };
}
