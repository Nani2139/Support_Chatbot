import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/**
 * Local development reads `.env` then `.env.local` from the repo root.
 * A value already set in the process is left alone, so a shell export wins.
 * Production uses the platform environment (Render injects GROQ_API_KEY) and
 * does not read those files.
 */
export function loadLocalEnv(env: NodeJS.ProcessEnv = process.env, root = repoRoot()): void {
  if (env.NODE_ENV === "production") return;
  const merged = new Map<string, string>();
  for (const name of [".env", ".env.local"]) {
    const path = resolve(root, name);
    if (!existsSync(path)) continue;
    for (const [key, value] of readEnvFile(readFileSync(path, "utf8"))) {
      merged.set(key, value);
    }
  }
  for (const [key, value] of merged) {
    if (env[key] === undefined) env[key] = value;
  }
}

export function repoRoot(): string {
  return resolve(dirname(fileURLToPath(import.meta.url)), "../../../..");
}

export function readEnvFile(text: string): Array<[string, string]> {
  const entries: Array<[string, string]> = [];
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const body = trimmed.startsWith("export ") ? trimmed.slice("export ".length).trim() : trimmed;
    const eq = body.indexOf("=");
    if (eq <= 0) continue;
    const key = body.slice(0, eq).trim();
    let value = body.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key) entries.push([key, value]);
  }
  return entries;
}
