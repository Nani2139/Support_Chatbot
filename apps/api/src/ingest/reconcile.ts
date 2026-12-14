import { and, inArray, sql } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { document, org } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import { enqueueIngest } from "./enqueue.js";

const STUCK_AFTER_MS = 10 * 60 * 1000;

export async function reconcileIngest(redisUrl: string): Promise<number> {
  const orgs = await getDb().select({ id: org.id }).from(org);
  const cutoff = new Date(Date.now() - STUCK_AFTER_MS);
  let requeued = 0;
  for (const row of orgs) {
    const stuck = await withTenant(row.id, (tx) =>
      tx
        .select({ id: document.id, indexVersion: document.indexVersion })
        .from(document)
        .where(
          and(
            inArray(document.status, ["pending", "processing"]),
            sql`${document.updatedAt} < ${cutoff}`,
          ),
        ),
    );
    for (const item of stuck) {
      try {
        await enqueueIngest(redisUrl, {
          orgId: row.id,
          documentId: item.id,
          indexVersion: item.indexVersion,
        });
        requeued += 1;
      } catch {
        // An active job with this id cannot be replaced.
      }
    }
  }
  return requeued;
}
