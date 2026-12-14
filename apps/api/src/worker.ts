import { Worker } from "bullmq";
import { closeSummaryQueue, processSummaryJob, summaryJobSchema } from "./chat/summary.js";
import { loadServerConfig } from "./config/server-config.js";
import { closeIngestQueue, ingestJobSchema } from "./ingest/enqueue.js";
import { processIngestJob } from "./ingest/process-document.js";
import { reconcileIngest } from "./ingest/reconcile.js";
import { INGEST_QUEUE, SUMMARY_QUEUE } from "./queues.js";

const config = loadServerConfig();
if (!config.REDIS_URL) {
  process.stderr.write("REDIS_URL is required for the worker\n");
  process.exit(1);
}
const redisUrl = config.REDIS_URL;

const requeued = await reconcileIngest(redisUrl);
process.stdout.write(`${JSON.stringify({ msg: "ingest reconcile", requeued })}\n`);

const worker = new Worker(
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
  {
    connection: { url: redisUrl, maxRetriesPerRequest: null },
    concurrency: 2,
  },
);

const reconcileTimer = setInterval(() => {
  void reconcileIngest(redisUrl).then((count) => {
    if (count > 0) {
      process.stdout.write(`${JSON.stringify({ msg: "ingest reconcile", requeued: count })}\n`);
    }
  });
}, 30 * 60 * 1000);

const summaryWorker = new Worker(
  SUMMARY_QUEUE,
  async (job) => {
    const data = summaryJobSchema.parse(job.data);
    await processSummaryJob(data);
  },
  { connection: { url: redisUrl, maxRetriesPerRequest: null }, concurrency: 1 },
);

summaryWorker.on("failed", (job, error) => {
  process.stderr.write(
    `${JSON.stringify({ msg: "summary failed", jobId: job?.id ?? null, error: error.message })}\n`,
  );
});

worker.on("failed", (job, error) => {
  process.stderr.write(
    `${JSON.stringify({ msg: "ingest failed", jobId: job?.id ?? null, error: error.message })}\n`,
  );
});

process.stdout.write(`${JSON.stringify({ msg: "worker ready", queue: INGEST_QUEUE })}\n`);

let shuttingDown = false;

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  clearInterval(reconcileTimer);
  await worker.close();
  await summaryWorker.close();
  await closeIngestQueue();
  await closeSummaryQueue();
}

process.on("SIGTERM", () => {
  void shutdown().then(() => process.exit(0));
});
process.on("SIGINT", () => {
  void shutdown().then(() => process.exit(0));
});
