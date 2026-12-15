import { buildApp } from "./app.js";
import { startBackgroundWorkers } from "./background.js";
import { loadLocalEnv } from "./config/load-local-env.js";
import { loadServerConfig } from "./config/server-config.js";

loadLocalEnv();
import { closeConversationLock } from "./infra/conversation-lock.js";
import { createPostgresProbe } from "./infra/postgres.js";
import { createRedisProbe } from "./infra/redis.js";

const config = loadServerConfig();
const postgres = createPostgresProbe(config.DATABASE_URL);
const redis = createRedisProbe(config.REDIS_URL);
const app = await buildApp({
  config,
  checks: {
    postgres: () => postgres.check(),
    redis: () => redis.check(),
  },
});

if (config.DATABASE_URL) await postgres.check();
const closeWorkers = await startBackgroundWorkers(config);
let shuttingDown = false;

async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  app.log.info({ signal }, "shutting down");
  await closeWorkers();
  await app.close();
  await closeConversationLock();
  await postgres.close();
  await redis.close();
}

process.on("SIGTERM", () => {
  void shutdown("SIGTERM").then(() => process.exit(0));
});
process.on("SIGINT", () => {
  void shutdown("SIGINT").then(() => process.exit(0));
});

await app.listen({ host: config.HOST, port: config.PORT });
