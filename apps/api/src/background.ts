import { Worker } from "bullmq";
import { closeSummaryQueue, processSummaryJob, summaryJobSchema } from "./chat/summary.js";
import type { ServerConfig } from "./config/server-config.js";
import { closeIngestQueue, ingestJobSchema } from "./ingest/enqueue.js";
import { processIngestJob } from "./ingest/process-document.js";
import { reconcileIngest } from "./ingest/reconcile.js";
import { INGEST_QUEUE, SUMMARY_QUEUE } from "./queues.js";

export async function startBackgroundWorkers(config: ServerConfig): Promise<() => Promise<void>> {
  if (!config.REDIS_URL) return async () => {};
  const redisUrl = config.REDIS_URL;
  const requeued = await reconcileIngest(redisUrl);
  process.stdout.write(`${JSON.stringify({ msg: "ingest reconcile", requeued })}\n`);

  const ingestWorker = new Worker(
    INGEST_QUEUE,
    async (job) => {
      const data = ingestJobSchema.parse(job.data);
      await processIngestJob({
        data,
        attemptsMade: job.attemptsMade,
        attempts: job.opts.attempts,
        uploadDir: config.UPLOAD_DIR,
      });
    },
    { connection: { url: redisUrl, maxRetriesPerRequest: null }, concurrency: 1 },
  );
  const summaryWorker = new Worker(
    SUMMARY_QUEUE,
    async (job) => {
      const data = summaryJobSchema.parse(job.data);
      await processSummaryJob(data);
    },
    { connection: { url: redisUrl, maxRetriesPerRequest: null }, concurrency: 1 },
  );
  const reconcileTimer = setInterval(() => {
    void reconcileIngest(redisUrl).then((count) => {
      if (count > 0) process.stdout.write(`${JSON.stringify({ msg: "ingest reconcile", requeued: count })}\n`);
    });
  }, 30 * 60 * 1000);

  summaryWorker.on("failed", (job, error) => {
    process.stderr.write(`${JSON.stringify({ msg: "summary failed", jobId: job?.id ?? null, error: error.message })}\n`);
  });
  ingestWorker.on("failed", (job, error) => {
    process.stderr.write(`${JSON.stringify({ msg: "ingest failed", jobId: job?.id ?? null, error: error.message })}\n`);
  });
  process.stdout.write(`${JSON.stringify({ msg: "worker ready", queue: INGEST_QUEUE })}\n`);

  return async () => {
    clearInterval(reconcileTimer);
    await ingestWorker.close();
    await summaryWorker.close();
    await closeIngestQueue();
    await closeSummaryQueue();
  };
}
