import { apiErrorBody } from "@support-agent/shared";
import type { FastifyInstance } from "fastify";

export interface ReadinessChecks {
  postgres(): Promise<void>;
  redis(): Promise<void>;
}

export function registerReadyRoute(app: FastifyInstance, checks: ReadinessChecks): void {
  app.get(
    "/ready",
    {
      logLevel: "silent",
      schema: {
        tags: ["system"],
        summary: "Readiness probe. Checks Postgres and Redis.",
      },
    },
    async (request, reply) => {
      const unavailable: string[] = [];
      const results = await Promise.allSettled([checks.postgres(), checks.redis()]);
      if (results[0]?.status === "rejected") unavailable.push("postgres");
      if (results[1]?.status === "rejected") unavailable.push("redis");
      if (unavailable.length > 0) {
        return reply.status(503).send(
          apiErrorBody({
            code: "NOT_READY",
            message: "Dependencies are unavailable",
            details: { dependencies: unavailable },
            requestId: request.id,
          }),
        );
      }
      return { status: "ok" };
    },
  );
}
