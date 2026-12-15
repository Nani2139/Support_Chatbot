import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireAdmin, requireStaff, staffPrincipal } from "../../auth/access.js";
import { loadLlmConfig } from "../../config/llm-config.js";
import type { ServerConfig } from "../../config/server-config.js";
import { document, knowledgeBase } from "../../db/schema/index.js";
import { withTenant } from "../../db/with-tenant.js";
import { deleteDocument, getDocument, reindexDocument } from "../../ingest/document-actions.js";
import { uploadDocument } from "../../ingest/upload-document.js";
import { GeminiEmbeddingClient } from "../../llm/gemini-embedding-client.js";
import { searchKnowledge } from "../../retrieval/vector-search.js";
import { HttpError } from "../http-error.js";
import { publicErrorMessage } from "../public-message.js";
import { jsonSchema } from "../json-schema.js";
import { parseInput } from "../parse-body.js";

const kbParams = z.object({ kbId: z.uuid() });
const documentParams = z.object({ documentId: z.uuid() });
const searchRequest = z.object({
  query: z.string().trim().min(1).max(500),
});

export function registerDocumentRoutes(app: FastifyInstance, config: ServerConfig): void {
  app.get(
    "/v1/knowledge-bases",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["knowledge"],
        summary: "List knowledge bases for the caller's organization.",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const bases = await withTenant(principal.orgId, (tx) =>
        tx
          .select({ id: knowledgeBase.id, name: knowledgeBase.name })
          .from(knowledgeBase),
      );
      return { knowledgeBases: bases };
    },
  );

  app.get(
    "/v1/knowledge-bases/:kbId/documents",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["knowledge"],
        summary: "List documents and their ingest status.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(kbParams),
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const params = parseInput(kbParams, request.params);
      const documents = await withTenant(principal.orgId, (tx) =>
        tx
          .select({
            id: document.id,
            filename: document.filename,
            status: document.status,
            error: document.error,
            indexVersion: document.indexVersion,
            activeVersion: document.activeVersion,
          })
          .from(document)
          .where(eq(document.kbId, params.kbId)),
      );
      return {
        documents: documents.map((row) => ({
          ...row,
          error: row.error
            ? publicErrorMessage(row.error, "This file could not be prepared. Click Reindex to try again.")
            : null,
        })),
      };
    },
  );

  app.post(
    "/v1/knowledge-bases/:kbId/documents",
    {
      preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
      schema: {
        tags: ["knowledge"],
        summary: "Upload a PDF or UTF-8 file and enqueue ingest. Admin only.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(kbParams),
      },
    },
    async (request, reply) => {
      const principal = staffPrincipal(request);
      const params = parseInput(kbParams, request.params);
      const file = await request.file();
      if (!file) throw new HttpError(400, "A file is required");
      const bytes = await file.toBuffer();
      const uploaded = await uploadDocument({
        orgId: principal.orgId,
        kbId: params.kbId,
        filename: file.filename,
        bytes,
        uploadDir: config.UPLOAD_DIR,
        redisUrl: config.REDIS_URL,
      });
      request.log.info({ documentId: uploaded.id }, "document uploaded");
      return reply.code(202).send(uploaded);
    },
  );

  app.get(
    "/v1/documents/:documentId",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["knowledge"],
        summary: "Read one document and its ingest status.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(documentParams),
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const params = parseInput(documentParams, request.params);
      return getDocument(principal.orgId, params.documentId);
    },
  );

  app.delete(
    "/v1/documents/:documentId",
    {
      preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
      schema: {
        tags: ["knowledge"],
        summary: "Delete a document and its chunks. Admin only.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(documentParams),
      },
    },
    async (request, reply) => {
      const principal = staffPrincipal(request);
      const params = parseInput(documentParams, request.params);
      await deleteDocument({
        orgId: principal.orgId,
        documentId: params.documentId,
        uploadDir: config.UPLOAD_DIR,
        redisUrl: config.REDIS_URL,
      });
      request.log.info({ documentId: params.documentId }, "document deleted");
      return reply.code(204).send();
    },
  );

  app.post(
    "/v1/documents/:documentId/reindex",
    {
      preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
      schema: {
        tags: ["knowledge"],
        summary: "Retry or reindex a document. Bumps index version and keeps the active chunks until the new version is ready.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(documentParams),
      },
    },
    async (request, reply) => {
      const principal = staffPrincipal(request);
      const params = parseInput(documentParams, request.params);
      const queued = await reindexDocument({
        orgId: principal.orgId,
        documentId: params.documentId,
        redisUrl: config.REDIS_URL,
      });
      request.log.info({ documentId: queued.id, indexVersion: queued.indexVersion }, "document reindex queued");
      return reply.code(202).send(queued);
    },
  );

  app.post(
    "/v1/knowledge-bases/:kbId/search",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["knowledge"],
        summary: "Hybrid retrieval debug. Returns similarity, keyword rank, and RRF score.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(kbParams),
        body: jsonSchema(searchRequest),
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const params = parseInput(kbParams, request.params);
      const body = parseInput(searchRequest, request.body);
      const bases = await withTenant(principal.orgId, (tx) =>
        tx.select({ id: knowledgeBase.id }).from(knowledgeBase).where(eq(knowledgeBase.id, params.kbId)),
      );
      if (bases.length === 0) throw new HttpError(404, "Knowledge base not found");
      const llm = loadLlmConfig();
      return searchKnowledge(
        principal.orgId,
        body.query,
        new GeminiEmbeddingClient({
          apiKey: llm.geminiApiKey,
          model: llm.embeddingModel,
          dimensions: llm.embeddingDimensions,
        }),
        params.kbId,
      );
    },
  );
}
