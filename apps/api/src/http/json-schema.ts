import type { z } from "zod";

/** JSON Schema for Fastify and OpenAPI. Drops keywords Ajv rejects without extra format plugins. */
export function jsonSchema(schema: z.ZodType): Record<string, unknown> {
  const generated = schema.toJSONSchema({ target: "draft-07" });
  const stripped = strip(generated);
  if (typeof stripped !== "object" || stripped === null || Array.isArray(stripped)) {
    throw new Error("request schema must be an object");
  }
  return stripped as Record<string, unknown>;
}

function strip(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(strip);
  if (typeof value !== "object" || value === null) return value;
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    if (key === "$schema" || key === "format") continue;
    result[key] = strip(child);
  }
  return result;
}
