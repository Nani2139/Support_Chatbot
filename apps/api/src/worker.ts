import { startBackgroundWorkers } from "./background.js";
import { loadLocalEnv } from "./config/load-local-env.js";
import { loadServerConfig } from "./config/server-config.js";
import { assertDatabaseRole } from "./infra/postgres.js";

loadLocalEnv();
const config = loadServerConfig();
if (!config.REDIS_URL) {
  process.stderr.write("REDIS_URL is required for the worker\n");
  process.exit(1);
}

if (config.DATABASE_URL) await assertDatabaseRole(config.DATABASE_URL);
const closeWorkers = await startBackgroundWorkers(config);
let shuttingDown = false;

async function shutdown(): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  await closeWorkers();
}

process.on("SIGTERM", () => {
  void shutdown().then(() => process.exit(0));
});
process.on("SIGINT", () => {
  void shutdown().then(() => process.exit(0));
});
