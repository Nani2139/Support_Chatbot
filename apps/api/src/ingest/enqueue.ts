import { Queue } from "bullmq";
import { z } from "zod";
import { INGEST_QUEUE } from "../queues.js";

export const ingestJobSchema = z.object({
  orgId: z.uuid(),
  documentId: z.uuid(),
  indexVersion: z.number().int().positive(),
});

export type IngestJobData = z.infer<typeof ingestJobSchema>;

export const INGEST_ATTEMPTS = 3;

let queue: Queue | undefined;

export function getIngestQueue(redisUrl: string): Queue {
  queue ??= new Queue(INGEST_QUEUE, {
    connection: { url: redisUrl, maxRetriesPerRequest: null },
  });
  return queue;
}

export async function closeIngestQueue(): Promise<void> {
  const current = queue;
  queue = undefined;
  if (current) await current.close();
}

export function ingestJobId(documentId: string, indexVersion: number): string {
  return `ingest-${documentId}-v${indexVersion}`;
}

export async function removeIngestJob(
  redisUrl: string,
  documentId: string,
  indexVersion: number,
): Promise<void> {
  const ingestQueue = getIngestQueue(redisUrl);
  const existing = await ingestQueue.getJob(ingestJobId(documentId, indexVersion));
  if (!existing) return;
  try {
    await existing.remove();
  } catch {
    // An active worker still finishes, then sees the deleted or stale document.
  }
}

export async function enqueueIngest(redisUrl: string, data: IngestJobData): Promise<void> {
  const parsed = ingestJobSchema.parse(data);
  const ingestQueue = getIngestQueue(redisUrl);
  const jobId = ingestJobId(parsed.documentId, parsed.indexVersion);
  const existing = await ingestQueue.getJob(jobId);
  if (existing) await existing.remove();
  await ingestQueue.add("ingest", parsed, {
    jobId,
    attempts: INGEST_ATTEMPTS,
    backoff: { type: "exponential", delay: 2000 },
  });
}
