import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { loadLlmConfig } from "./llm-config.js";
import { loadLocalEnv } from "./load-local-env.js";

test("loadLlmConfig reads GROQ_API_KEY from the process environment", () => {
  const config = loadLlmConfig({
    GROQ_API_KEY: " groq-from-env ",
    GEMINI_API_KEY: "gem-from-env",
  });
  assert.equal(config.groqApiKey, "groq-from-env");
  assert.equal(config.geminiApiKey, "gem-from-env");
});

test("production uses the platform GROQ_API_KEY and does not read a local file", () => {
  const dir = mkdtempSync(join(tmpdir(), "llm-env-"));
  writeFileSync(join(dir, ".env.local"), "GROQ_API_KEY=from-file\nGEMINI_API_KEY=from-file\n");
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: "production",
    GROQ_API_KEY: "from-platform",
    GEMINI_API_KEY: "from-platform-gem",
  };
  loadLocalEnv(env, dir);
  const config = loadLlmConfig(env);
  assert.equal(env.GROQ_API_KEY, "from-platform");
  assert.equal(config.groqApiKey, "from-platform");
});

test("local .env.local fills a missing GROQ_API_KEY and does not override the shell", () => {
  const dir = mkdtempSync(join(tmpdir(), "llm-env-"));
  writeFileSync(join(dir, ".env"), "GROQ_API_KEY=from-dotenv\nGEMINI_API_KEY=from-dotenv\n");
  writeFileSync(join(dir, ".env.local"), "GROQ_API_KEY=from-local\n");
  const empty: NodeJS.ProcessEnv = {};
  loadLocalEnv(empty, dir);
  assert.equal(empty.GROQ_API_KEY, "from-local");
  assert.equal(empty.GEMINI_API_KEY, "from-dotenv");

  const shell: NodeJS.ProcessEnv = { GROQ_API_KEY: "from-shell" };
  loadLocalEnv(shell, dir);
  assert.equal(shell.GROQ_API_KEY, "from-shell");
});
