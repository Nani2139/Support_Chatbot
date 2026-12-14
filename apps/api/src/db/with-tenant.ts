import { sql } from "drizzle-orm";
import type { ExtractTablesWithRelations } from "drizzle-orm";
import type { NodePgQueryResultHKT } from "drizzle-orm/node-postgres";
import type { PgTransaction } from "drizzle-orm/pg-core";
import { getDb } from "./client.js";
import { schema } from "./schema/index.js";

const ORG_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export type TenantTransaction = PgTransaction<
  NodePgQueryResultHKT,
  typeof schema,
  ExtractTablesWithRelations<typeof schema>
>;

/**
 * Runs `fn` in a transaction with `app.org_id` set for row-level security.
 * The setting is local to this transaction. Do not hold the transaction open
 * across an LLM or embedding call.
 */
export async function withTenant<T>(
  orgId: string,
  fn: (tx: TenantTransaction) => Promise<T>,
): Promise<T> {
  if (!ORG_ID.test(orgId)) {
    throw new Error("orgId must be a uuid");
  }
  return getDb().transaction(async (tx) => {
    await tx.execute(sql`select set_config('app.org_id', ${orgId}, true)`);
    return fn(tx);
  });
}
