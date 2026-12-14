import { createHash, randomUUID } from "node:crypto";
import path from "node:path";
import { and, eq, ne } from "drizzle-orm";
import { document, documentFile, knowledgeBase } from "../db/schema/index.js";
import { isUniqueViolation } from "../db/pg-error.js";
import { withTenant } from "../db/with-tenant.js";
import { HttpError } from "../http/http-error.js";
import { MAX_UPLOAD_BYTES } from "../http/limits.js";
import { enqueueIngest } from "./enqueue.js";
import { IngestRejected, inspectUpload } from "./extract.js";
import { removeUpload, writeUpload } from "./storage.js";

export async function uploadDocument(input: {
  orgId: string;
  kbId: string;
  filename: string;
  bytes: Buffer;
  uploadDir: string;
  redisUrl: string | undefined;
}): Promise<{ id: string; filename: string; status: "pending" }> {
  if (input.bytes.length > MAX_UPLOAD_BYTES) {
    throw new HttpError(413, "Upload exceeds 5 MB");
  }
  let kind: ReturnType<typeof inspectUpload>;
  try {
    kind = inspectUpload(input.bytes);
  } catch (error) {
    if (error instanceof IngestRejected) throw new HttpError(400, error.message);
    throw error;
  }
  if (!input.redisUrl) throw new HttpError(503, "Document ingest is unavailable");

  const bases = await withTenant(input.orgId, (tx) =>
    tx
      .select({ id: knowledgeBase.id })
      .from(knowledgeBase)
      .where(eq(knowledgeBase.id, input.kbId)),
  );
  if (bases.length === 0) throw new HttpError(404, "Knowledge base not found");

  const contentHash = createHash("sha256").update(input.bytes).digest("hex");
  const duplicate = await withTenant(input.orgId, (tx) =>
    tx
      .select({ id: document.id })
      .from(document)
      .where(
        and(
          eq(document.kbId, input.kbId),
          eq(document.contentHash, contentHash),
          ne(document.status, "deleting"),
        ),
      ),
  );
  if (duplicate.length > 0) throw new HttpError(409, "This file has already been uploaded");

  const documentId = randomUUID();
  const filename = cleanFilename(input.filename);
  const storageKey = `${input.orgId}/${documentId}`;
  await writeUpload(input.uploadDir, storageKey, input.bytes);
  try {
    await withTenant(input.orgId, async (tx) => {
      await tx.insert(document).values({
        id: documentId,
        orgId: input.orgId,
        kbId: input.kbId,
        filename,
        contentHash,
        status: "pending",
        indexVersion: 1,
      });
      await tx.insert(documentFile).values({
        orgId: input.orgId,
        documentId,
        storageKey,
        mimeType: kind === "pdf" ? "application/pdf" : "text/plain",
        byteSize: input.bytes.length,
        sha256: contentHash,
      });
    });
  } catch (error) {
    await removeUpload(input.uploadDir, storageKey);
    if (isUniqueViolation(error)) throw new HttpError(409, "This file has already been uploaded");
    throw error;
  }

  await enqueueIngest(input.redisUrl, {
    orgId: input.orgId,
    documentId,
    indexVersion: 1,
  });
  return { id: documentId, filename, status: "pending" };
}

function cleanFilename(filename: string): string {
  const base = path.basename(filename).replace(/[^\w.\- ]+/g, "").trim();
  return (base || "upload.txt").slice(0, 200);
}
