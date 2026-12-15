import { apiErrorBody } from "@support-agent/shared";
import type { FastifyError, FastifyInstance } from "fastify";
import { HttpError } from "./http-error.js";
import { publicErrorMessage } from "./public-message.js";

export function registerErrorHandler(app: FastifyInstance): void {
  app.setNotFoundHandler((request, reply) => {
    request.log.warn("route not found");
    return reply.status(404).send(
      apiErrorBody({
        code: "NOT_FOUND",
        message: "Route not found",
        requestId: request.id,
      }),
    );
  });

  app.setErrorHandler((error: FastifyError, request, reply) => {
    const status = error.statusCode ?? 500;
    const clientStatus = status >= 400 && status < 500 ? status : 500;
    if (clientStatus >= 500) {
      request.log.error({ err: error }, "request failed");
    } else {
      request.log.warn({ err: error }, "request rejected");
    }
    return reply.status(clientStatus).send(
      apiErrorBody({
        code: errorCode(clientStatus),
        message: clientStatus >= 500 ? "Internal error" : publicErrorMessage(error.message, "That request could not be completed."),
        details: errorDetails(error),
        requestId: request.id,
      }),
    );
  });
}

function errorDetails(error: FastifyError): unknown {
  if (error.validation) return error.validation;
  if (error instanceof HttpError) return error.details;
  return null;
}

function errorCode(status: number): string {
  if (status === 400) return "BAD_REQUEST";
  if (status === 401) return "UNAUTHORIZED";
  if (status === 403) return "FORBIDDEN";
  if (status === 404) return "NOT_FOUND";
  if (status === 409) return "CONFLICT";
  if (status === 413) return "PAYLOAD_TOO_LARGE";
  if (status === 429) return "RATE_LIMITED";
  return "INTERNAL";
}
