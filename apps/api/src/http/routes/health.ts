import type { FastifyInstance } from "fastify";

export function registerHealthRoute(app: FastifyInstance): void {
  app.get(
    "/health",
    {
      logLevel: "silent",
      schema: {
        tags: ["system"],
        summary: "Liveness probe. Does not touch Postgres or Redis.",
        response: {
          200: {
            type: "object",
            required: ["status"],
            additionalProperties: false,
            properties: {
              status: { type: "string", const: "ok" },
            },
          },
        },
      },
    },
    async () => ({ status: "ok" as const }),
  );
}
