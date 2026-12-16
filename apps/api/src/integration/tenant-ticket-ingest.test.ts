import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { after, test } from "node:test";
import { eq, sql } from "drizzle-orm";
import { closeDb, getDb, getPool } from "../db/client.js";
import {
  conversation,
  customer,
  customerOrder,
  document,
  documentChunk,
  documentFile,
  knowledgeBase,
  org,
  supportTicket,
} from "../db/schema/index.js";
import { EMBEDDING_DIMENSIONS } from "../db/schema/knowledge.js";
import { withTenant } from "../db/with-tenant.js";
import { extractChunks } from "../ingest/extract.js";
import { processIngestJob } from "../ingest/process-document.js";
import type { EmbeddingClient } from "../llm/types.js";
import { searchKnowledge } from "../retrieval/vector-search.js";
import { createSupportTicketTool } from "../tools/support-ticket.js";

const databaseUrl = process.env.DATABASE_URL?.trim() ?? "";
const skip = databaseUrl ? false : "DATABASE_URL is not set";
const POLICY = "Lost building keys must be reported to the front desk within one business day.";

after(async () => {
  await closeDb();
});

test("tenant isolation hides other organizations and an empty tenant", { skip }, async () => {
  await assertAppRole();
  const orgA = await insertOrg("iso-a");
  const orgB = await insertOrg("iso-b");
  const conversationId = randomUUID();
  const ticketId = randomUUID();
  const chunkId = randomUUID();
  try {
    await withTenant(orgA, async (tx) => {
      const person = randomUUID();
      const baseId = randomUUID();
      const documentId = randomUUID();
      await tx.insert(customer).values({ id: person, orgId: orgA, name: "A", email: "a@example.com", guest: false });
      await tx.insert(conversation).values({ id: conversationId, orgId: orgA, customerId: person });
      await tx.insert(supportTicket).values({
        id: ticketId,
        orgId: orgA,
        conversationId,
        ticketNumber: "TCK-000001",
        category: "order",
        summary: "Private ticket",
        status: "open",
      });
      await tx.insert(knowledgeBase).values({ id: baseId, orgId: orgA, name: "Library" });
      await tx.insert(document).values({
        id: documentId,
        orgId: orgA,
        kbId: baseId,
        filename: "private.txt",
        contentHash: "private",
        status: "ready",
        indexVersion: 1,
        activeVersion: 1,
      });
      await tx.insert(documentChunk).values({
        id: chunkId,
        orgId: orgA,
        documentId,
        indexVersion: 1,
        chunkIndex: 0,
        content: "Org A private chunk",
        contentHash: "chunk-private",
        embedding: unitVector(),
      });
    });

    const own = await withTenant(orgA, async (tx) => ({
      conversations: await tx.select({ id: conversation.id }).from(conversation).where(eq(conversation.id, conversationId)),
      tickets: await tx.select({ id: supportTicket.id }).from(supportTicket).where(eq(supportTicket.id, ticketId)),
      chunks: await tx.select({ id: documentChunk.id }).from(documentChunk).where(eq(documentChunk.id, chunkId)),
    }));
    assert.equal(own.conversations.length, 1);
    assert.equal(own.tickets.length, 1);
    assert.equal(own.chunks.length, 1);

    const other = await withTenant(orgB, async (tx) => ({
      conversations: await tx.select({ id: conversation.id }).from(conversation).where(eq(conversation.id, conversationId)),
      tickets: await tx.select({ id: supportTicket.id }).from(supportTicket).where(eq(supportTicket.id, ticketId)),
      chunks: await tx.select({ id: documentChunk.id }).from(documentChunk).where(eq(documentChunk.id, chunkId)),
    }));
    assert.deepEqual(other.conversations, []);
    assert.deepEqual(other.tickets, []);
    assert.deepEqual(other.chunks, []);

    const bare = await Promise.all([
      getPool().query("select id from conversation where id = $1", [conversationId]),
      getPool().query("select id from support_ticket where id = $1", [ticketId]),
      getPool().query("select id from document_chunk where id = $1", [chunkId]),
    ]);
    assert.deepEqual(bare.map((result) => result.rowCount), [0, 0, 0]);
  } finally {
    await deleteOrgs(orgA, orgB);
  }
});

test("concurrent create_support_ticket calls dedupe one open ticket", { skip }, async () => {
  const orgId = await insertOrg("ticket");
  try {
    const customerId = randomUUID();
    const conversationId = randomUUID();
    const orderId = randomUUID();
    await withTenant(orgId, async (tx) => {
      await tx.insert(customer).values({
        id: customerId,
        orgId,
        name: "Ada",
        email: "ada@example.com",
        guest: false,
      });
      await tx.insert(customerOrder).values({
        id: orderId,
        orgId,
        customerId,
        orderNumber: "AEG-1041",
        status: "processing",
      });
      await tx.insert(conversation).values({ id: conversationId, orgId, customerId });
    });

    const tool = createSupportTicketTool({ orgId, customerId, conversationId });
    const args = JSON.stringify({
      category: "order",
      summary: "Where is my package",
      order_number: "AEG-1041",
      email: "",
    });
    const results = await Promise.all([tool.execute(args), tool.execute(args)]);
    const tickets = results.map(readTicket);
    assert.equal(tickets.filter((ticket) => ticket.alreadyExists).length, 1);
    assert.equal(tickets[0]?.ticket_number, tickets[1]?.ticket_number);

    const rows = await withTenant(orgId, (tx) =>
      tx.select({ id: supportTicket.id }).from(supportTicket).where(eq(supportTicket.conversationId, conversationId)),
    );
    assert.equal(rows.length, 1);
  } finally {
    await deleteOrgs(orgId);
  }
});

test("ingest retries a failed embedder and a failed reindex keeps the previous version", { skip }, async () => {
  const orgId = await insertOrg("ingest");
  const documentId = randomUUID();
  const bytes = Buffer.from(POLICY, "utf8");
  const expected = (await extractChunks(bytes, "utf8", "access.txt")).length;
  const embeddings = failOnceEmbedder();
  const data = { orgId, documentId, indexVersion: 1 };
  try {
    await withTenant(orgId, async (tx) => {
      const baseId = randomUUID();
      const hash = createHash("sha256").update(bytes).digest("hex");
      await tx.insert(knowledgeBase).values({ id: baseId, orgId, name: "Library" });
      await tx.insert(document).values({
        id: documentId,
        orgId,
        kbId: baseId,
        filename: "access.txt",
        contentHash: hash,
        status: "pending",
        indexVersion: 1,
      });
      await tx.insert(documentFile).values({
        orgId,
        documentId,
        storageKey: `${orgId}/${documentId}`,
        content: bytes,
        mimeType: "text/plain",
        byteSize: bytes.length,
        sha256: hash,
      });
    });

    await assert.rejects(
      () => processIngestJob({ data, attemptsMade: 0, attempts: 3, embeddings }),
      /embedder failed once/,
    );
    await processIngestJob({ data, attemptsMade: 1, attempts: 3, embeddings });

    const ready = await withTenant(orgId, (tx) =>
      tx
        .select({ status: document.status, activeVersion: document.activeVersion })
        .from(document)
        .where(eq(document.id, documentId)),
    );
    assert.equal(ready[0]?.status, "ready");
    assert.equal(ready[0]?.activeVersion, 1);
    const chunks = await chunkRows(orgId, documentId);
    assert.equal(chunks.length, expected);
    assert.equal(duplicatePositions(chunks), 0);

    const revised = Buffer.from(`${POLICY} The next index version adds a second sentence.`, "utf8");
    await withTenant(orgId, async (tx) => {
      await tx
        .update(document)
        .set({ indexVersion: 2, status: "pending", error: null, updatedAt: new Date() })
        .where(eq(document.id, documentId));
      await tx
        .update(documentFile)
        .set({ content: revised, byteSize: revised.length, sha256: createHash("sha256").update(revised).digest("hex") })
        .where(eq(documentFile.documentId, documentId));
    });
    await assert.rejects(
      () => processIngestJob({
        data: { orgId, documentId, indexVersion: 2 },
        attemptsMade: 2,
        attempts: 3,
        embeddings: failingEmbedder(),
      }),
      /reindex embed failed/,
    );

    const afterFailure = await withTenant(orgId, (tx) =>
      tx
        .select({ status: document.status, activeVersion: document.activeVersion, indexVersion: document.indexVersion })
        .from(document)
        .where(eq(document.id, documentId)),
    );
    assert.equal(afterFailure[0]?.status, "failed");
    assert.equal(afterFailure[0]?.indexVersion, 2);
    assert.equal(afterFailure[0]?.activeVersion, 1);
    const kept = await chunkRows(orgId, documentId);
    assert.equal(kept.length, expected);
    assert.equal(kept.filter((row) => row.indexVersion === 2).length, 0);
    assert.equal(duplicatePositions(kept), 0);

    const found = await searchKnowledge(orgId, "lost building keys front desk", queryEmbedder());
    assert.equal(found.found, true);
    assert.match(found.sources.map((source) => source.content).join(" "), /front desk/);
  } finally {
    await deleteOrgs(orgId);
  }
});

async function assertAppRole(): Promise<void> {
  const result = await getPool().query<{ rolsuper: boolean; rolbypassrls: boolean }>(
    "select rolsuper, rolbypassrls from pg_roles where rolname = current_user",
  );
  const role = result.rows[0];
  assert.ok(role);
  assert.equal(role.rolsuper, false);
  assert.equal(role.rolbypassrls, false);
}

async function insertOrg(label: string): Promise<string> {
  const id = randomUUID();
  const suffix = randomUUID().slice(0, 8);
  await getDb().insert(org).values({
    id,
    slug: `${label}-${suffix}`,
    name: label,
    widgetKey: `wk_${suffix}_${label}`,
    identitySecret: randomUUID(),
  });
  return id;
}

async function deleteOrgs(...ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  await getDb().delete(org).where(sql`${org.id} in (${sql.join(ids.map((id) => sql`${id}::uuid`), sql`, `)})`);
}

async function chunkRows(orgId: string, documentId: string): Promise<{ indexVersion: number; chunkIndex: number }[]> {
  return withTenant(orgId, (tx) =>
    tx
      .select({ indexVersion: documentChunk.indexVersion, chunkIndex: documentChunk.chunkIndex })
      .from(documentChunk)
      .where(eq(documentChunk.documentId, documentId)),
  );
}

function duplicatePositions(rows: { indexVersion: number; chunkIndex: number }[]): number {
  const seen = new Set<string>();
  let duplicates = 0;
  for (const row of rows) {
    const key = `${row.indexVersion}:${row.chunkIndex}`;
    if (seen.has(key)) duplicates += 1;
    seen.add(key);
  }
  return duplicates;
}

function readTicket(raw: string): { ticket_number: string; alreadyExists: boolean } {
  const parsed = JSON.parse(raw) as { ok?: boolean; ticket_number?: string; alreadyExists?: boolean };
  assert.equal(parsed.ok, true);
  assert.equal(typeof parsed.ticket_number, "string");
  return { ticket_number: parsed.ticket_number ?? "", alreadyExists: parsed.alreadyExists === true };
}

function unitVector(): number[] {
  const values = new Array<number>(EMBEDDING_DIMENSIONS).fill(0);
  values[0] = 1;
  return values;
}

function failOnceEmbedder(): EmbeddingClient {
  let failed = false;
  return {
    async embed(request) {
      if (!failed) {
        failed = true;
        throw new Error("embedder failed once");
      }
      return request.texts.map(() => unitVector());
    },
  };
}

function failingEmbedder(): EmbeddingClient {
  return {
    async embed() {
      throw new Error("reindex embed failed");
    },
  };
}

function queryEmbedder(): EmbeddingClient {
  return {
    async embed() {
      return [unitVector()];
    },
  };
}
