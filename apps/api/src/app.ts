import cors from "@fastify/cors";
import helmet from "@fastify/helmet";
import multipart from "@fastify/multipart";
import rateLimit from "@fastify/rate-limit";
import swagger from "@fastify/swagger";
import { apiErrorBody } from "@support-agent/shared";
import scalar from "@scalar/fastify-api-reference";
import Fastify, { LogController, type FastifyInstance } from "fastify";
import { randomUUID } from "node:crypto";
import type { ServerConfig } from "./config/server-config.js";
import { bindRequestContext } from "./auth/access.js";
import { registerErrorHandler } from "./http/error-handler.js";
import { MAX_UPLOAD_BYTES } from "./http/limits.js";
import { registerHealthRoute } from "./http/routes/health.js";
import { registerReadyRoute, type ReadinessChecks } from "./http/routes/ready.js";
import { registerV1Routes } from "./http/routes/v1.js";

export async function buildApp(options: {
  config: ServerConfig;
  checks: ReadinessChecks;
}): Promise<FastifyInstance> {
  const docsNonce = randomUUID();
  const app = Fastify({
    logger: {
      level: options.config.LOG_LEVEL,
      redact: {
        paths: [
          "req.headers.authorization",
          "req.headers.cookie",
          'req.headers["x-api-key"]',
          'req.headers["x-widget-key"]',
          'req.headers["x-platform-key"]',
          "password",
          "adminPassword",
          "token",
          "apiKey",
          "authorization",
          "identitySecret",
          "widgetKey",
          "signature",
        ],
        censor: "[redacted]",
      },
    },
    logController: new LogController({ requestIdLogLabel: "requestId" }),
    requestIdHeader: "x-request-id",
    genReqId(request) {
      const header = request.headers["x-request-id"];
      if (typeof header === "string" && header.length > 0 && header.length <= 200) {
        return header;
      }
      return randomUUID();
    },
  });

  app.decorateRequest("principal", null);
  app.decorateRequest("staffUser", null);
  app.addHook("onRequest", async (request, reply) => {
    reply.header("x-request-id", request.id);
    bindRequestContext(request, reply);
    request.log = request.log.child({ orgId: null, conversationId: null });
  });

  await app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: true,
      directives: {
        scriptSrc: ["'self'", `'nonce-${docsNonce}'`],
      },
    },
  });
  await app.register(cors, {
    origin: options.config.CORS_ORIGIN,
    methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
  });
  await app.register(rateLimit, {
    global: true,
    max: 300,
    timeWindow: "1 minute",
    allowList: (request) => request.url === "/health" || request.url.startsWith("/ready"),
    errorResponseBuilder: (request, context) =>
      apiErrorBody({
        code: "RATE_LIMITED",
        message: `Too many requests. Try again in ${context.after}.`,
        requestId: request.id,
      }),
  });
  await app.register(multipart, {
    limits: { fileSize: MAX_UPLOAD_BYTES, files: 1 },
  });
  await app.register(swagger, {
    openapi: {
      openapi: "3.1.0",
      info: {
        title: "Support agent API",
        version: "0.1.0",
      },
      components: {
        securitySchemes: {
          bearerAuth: { type: "http", scheme: "bearer" },
          platformKey: { type: "apiKey", in: "header", name: "x-platform-key" },
        },
      },
    },
  });

  registerErrorHandler(app);
  registerHealthRoute(app);
  registerReadyRoute(app, options.checks);
  registerV1Routes(app, options.config);

  await app.register(scalar, {
    routePrefix: "/docs",
    configuration: { nonce: docsNonce },
  });

  return app;
}
