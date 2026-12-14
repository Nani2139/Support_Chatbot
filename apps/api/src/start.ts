import { spawn, type ChildProcess } from "node:child_process";
import { fileURLToPath } from "node:url";

function spawnProcess(filename: string): ChildProcess {
  return spawn(process.execPath, [fileURLToPath(new URL(filename, import.meta.url))], {
    stdio: "inherit",
  });
}

const api = spawnProcess("./server.js");
const worker = spawnProcess("./worker.js");

function stop(signal: NodeJS.Signals): void {
  api.kill(signal);
  worker.kill(signal);
}

process.on("SIGTERM", () => stop("SIGTERM"));
process.on("SIGINT", () => stop("SIGINT"));

api.on("exit", (code) => {
  worker.kill("SIGTERM");
  process.exit(code ?? 1);
});

worker.on("exit", (code, signal) => {
  if (signal === "SIGTERM" || signal === "SIGINT") return;
  process.stderr.write(`worker exited code=${code ?? "null"}\n`);
});
