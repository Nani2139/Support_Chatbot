import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

function spawnProcess(filename: string): ChildProcess {
  return spawn(process.execPath, [fileURLToPath(new URL(filename, import.meta.url))], {
    stdio: "inherit",
  });
}

const api = spawnProcess("./server.js");

function stop(signal: NodeJS.Signals): void {
  api.kill(signal);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

api.on("exit", (code) => {
  process.exit(code ?? 1);
});
