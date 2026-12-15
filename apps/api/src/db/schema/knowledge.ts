import { sql } from "drizzle-orm";
import {
  boolean,
  check,
  customType,
  halfvec,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import { createdAtColumn, idColumn, updatedAtColumn } from "./columns.js";
import { orgIdColumn } from "./identity.js";
import { tenantIsolationPolicy } from "./tenant.js";
import type { AgentCapabilities } from "../../agent/capabilities.js";

export const EMBEDDING_DIMENSIONS = 768;

const tsvector = customType<{ data: string }>({
  dataType() {
    return "tsvector";
  },
});

const bytea = customType<{ data: Buffer; driverData: Buffer }>({
  dataType() {
    return "bytea";
  },
});

const MAX_DOCUMENT_BYTES = 5_242_880;

export const knowledgeBase = pgTable(
  "knowledge_base",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    name: text("name").notNull(),
    createdAt: createdAtColumn(),
  },
  (table) => [
    uniqueIndex("knowledge_base_org_name").on(table.orgId, table.name),
    tenantIsolationPolicy("knowledge_base"),
  ],
).enableRLS();

export const document = pgTable(
  "document",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    kbId: uuid("kb_id")
      .notNull()
      .references(() => knowledgeBase.id, { onDelete: "cascade" }),
    filename: text("filename").notNull(),
    contentHash: text("content_hash").notNull(),
    status: text("status").notNull().default("pending"),
    indexVersion: integer("index_version").notNull().default(1),
    activeVersion: integer("active_version"),
    error: text("error"),
    createdAt: createdAtColumn(),
    updatedAt: updatedAtColumn(),
  },
  (table) => [
    index("document_org_id").on(table.orgId),
    index("document_kb_id").on(table.kbId),
    uniqueIndex("document_kb_hash_active")
      .on(table.kbId, table.contentHash)
      .where(sql`${table.status} <> 'deleting'`),
    check(
      "document_status",
      sql`${table.status} in ('pending', 'processing', 'ready', 'failed', 'deleting')`,
    ),
    check("document_index_version", sql`${table.indexVersion} >= 1`),
    tenantIsolationPolicy("document"),
  ],
).enableRLS();

export const documentFile = pgTable(
  "document_file",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => document.id, { onDelete: "cascade" }),
    storageKey: text("storage_key").notNull(),
    content: bytea("content"),
    mimeType: text("mime_type").notNull(),
    byteSize: integer("byte_size").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: createdAtColumn(),
  },
  (table) => [
    index("document_file_org_id").on(table.orgId),
    uniqueIndex("document_file_document").on(table.documentId),
    check("document_file_byte_size", sql`${table.byteSize} >= 0 and ${table.byteSize} <= ${MAX_DOCUMENT_BYTES}`),
    check("document_file_content_size", sql`${table.content} is null or octet_length(${table.content}) <= ${MAX_DOCUMENT_BYTES}`),
    tenantIsolationPolicy("document_file"),
  ],
).enableRLS();

export const documentChunk = pgTable(
  "document_chunk",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    documentId: uuid("document_id")
      .notNull()
      .references(() => document.id, { onDelete: "cascade" }),
    indexVersion: integer("index_version").notNull(),
    chunkIndex: integer("chunk_index").notNull(),
    content: text("content").notNull(),
    pageNumber: integer("page_number"),
    contentHash: text("content_hash").notNull(),
    injectionFlagged: boolean("injection_flagged").notNull().default(false),
    embedding: halfvec("embedding", { dimensions: EMBEDDING_DIMENSIONS }).notNull(),
    tsv: tsvector("tsv").notNull().default(sql`''::tsvector`),
  },
  (table) => [
    index("document_chunk_org_id").on(table.orgId),
    uniqueIndex("document_chunk_position").on(
      table.documentId,
      table.indexVersion,
      table.chunkIndex,
    ),
    index("document_chunk_embedding_hnsw")
      .using("hnsw", table.embedding.op("halfvec_cosine_ops"))
      .with({ m: 16, ef_construction: 64 }),
    index("document_chunk_tsv_gin").using("gin", table.tsv),
    check("document_chunk_index_version", sql`${table.indexVersion} >= 1`),
    check("document_chunk_index", sql`${table.chunkIndex} >= 0`),
    tenantIsolationPolicy("document_chunk"),
  ],
).enableRLS();

export const agentProfile = pgTable(
  "agent_profile",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    version: integer("version").notNull(),
    instructions: text("instructions").notNull(),
    assistantName: text("assistant_name").notNull().default(""),
    greeting: text("greeting").notNull().default(""),
    subtitle: text("subtitle").notNull().default(""),
    tone: text("tone").notNull().default(""),
    starters: jsonb("starters").$type<string[]>().notNull().default([]),
    capabilities: jsonb("capabilities").$type<AgentCapabilities>().notNull().default({
      search: true,
      customer: true,
      orders: true,
      tickets: true,
      handoff: true,
    }),
    createdAt: createdAtColumn(),
  },
  (table) => [
    uniqueIndex("agent_profile_org_version").on(table.orgId, table.version),
    check("agent_profile_version", sql`${table.version} >= 1`),
    tenantIsolationPolicy("agent_profile"),
  ],
).enableRLS();
