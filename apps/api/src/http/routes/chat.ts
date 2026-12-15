import { createHash } from "node:crypto";
import type { FastifyInstance, FastifyRequest } from "fastify";
import { z } from "zod";
import { customerPrincipal, requireCustomer } from "../../auth/access.js";
import { latestAssistantVoice } from "../../auth/accounts.js";
import { createConversation, listConversations, listMessages, sendCustomerMessage, type ChatEvent } from "../../chat/send-message.js";
import type { ServerConfig } from "../../config/server-config.js";
import { RateLimitedError } from "../../llm/errors.js";
import { HttpError } from "../http-error.js";
import { publicErrorMessage } from "../public-message.js";
import { jsonSchema } from "../json-schema.js";
import { parseInput } from "../parse-body.js";

const conversationParams = z.object({ conversationId: z.uuid() });
const messageRequest = z.object({
  clientMessageId: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(4000),
});

export function registerChatRoutes(app: FastifyInstance, config: ServerConfig): void {
  app.get(
    "/v1/assistant-voice",
    {
      preHandler: requireCustomer(config.SESSION_SECRET),
      schema: {
        tags: ["chat"],
        summary: "Return the assistant name, greeting, and tone for this customer's organization.",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => latestAssistantVoice(customerPrincipal(request).orgId),
  );

  app.get(
    "/v1/conversations",
    {
      preHandler: requireCustomer(config.SESSION_SECRET),
      schema: {
        tags: ["chat"],
        summary: "List this customer's conversations.",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request) => {
      const principal = customerPrincipal(request);
      const conversations = await listConversations(principal.orgId, principal.customerId);
      return { conversations };
    },
  );

  app.post(
    "/v1/conversations",
    {
      preHandler: requireCustomer(config.SESSION_SECRET),
      schema: {
        tags: ["chat"],
        summary: "Open a conversation for the customer session.",
        security: [{ bearerAuth: [] }],
      },
    },
    async (request, reply) => {
      const principal = customerPrincipal(request);
      const created = await createConversation(principal.orgId, principal.customerId);
      return reply.code(201).send(created);
    },
  );

  app.get(
    "/v1/conversations/:conversationId/messages",
    {
      preHandler: requireCustomer(config.SESSION_SECRET),
      schema: {
        tags: ["chat"],
        summary: "Read the messages in a conversation owned by this customer.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(conversationParams),
      },
    },
    async (request) => {
      const principal = customerPrincipal(request);
      const params = parseInput(conversationParams, request.params);
      const thread = await listMessages(principal.orgId, principal.customerId, params.conversationId);
      return thread;
    },
  );

  app.post(
    "/v1/conversations/:conversationId/messages",
    {
      preHandler: requireCustomer(config.SESSION_SECRET),
      config: {
        rateLimit: {
          max: 12,
          timeWindow: "1 minute",
          keyGenerator: customerMessageKey,
        },
      },
      schema: {
        tags: ["chat"],
        summary: "Send a customer message and stream the agent reply. Limited to 12 messages a minute for each customer.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(conversationParams),
        body: jsonSchema(messageRequest),
      },
    },
    async (request, reply) => {
      const principal = customerPrincipal(request);
      const params = parseInput(conversationParams, request.params);
      const body = parseInput(messageRequest, request.body);
      if (!config.REDIS_URL) throw new HttpError(503, "Chat is unavailable");
      request.log = request.log.child({ conversationId: params.conversationId });
      const abort = new AbortController();
      request.raw.on("close", () => {
        if (request.raw.aborted) abort.abort();
      });
      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        "x-request-id": request.id,
        "access-control-allow-origin": config.CORS_ORIGIN,
      });
      const send = (event: ChatEvent) => {
        reply.raw.write(`event: ${event.event}\ndata: ${JSON.stringify(event.data)}\n\n`);
      };
      try {
        await sendCustomerMessage({
          orgId: principal.orgId,
          customerId: principal.customerId,
          conversationId: params.conversationId,
          clientMessageId: body.clientMessageId,
          content: body.content,
          guest: principal.guest,
          redisUrl: config.REDIS_URL,
          onEvent: send,
          signal: abort.signal,
        });
      } catch (error) {
        if (abort.signal.aborted) return;
        request.log.error({ err: error }, "customer message failed");
        send({ event: "error", data: { message: customerErrorMessage(error) } });
      } finally {
        reply.raw.end();
      }
    },
  );
}

function customerMessageKey(request: FastifyRequest): string {
  const header = request.headers.authorization;
  const token = typeof header === "string" && header.startsWith("Bearer ") ? header.slice("Bearer ".length).trim() : "";
  if (!token) return `customer-message:${request.ip}`;
  return `customer-message:${createHash("sha256").update(token).digest("hex")}`;
}

function customerErrorMessage(error: unknown): string {
  if (error instanceof RateLimitedError) return "The assistant is busy. Try again in a minute.";
  if (error instanceof HttpError && error.statusCode < 500) {
    return publicErrorMessage(error.message, "That message could not be sent.");
  }
  return "The reply could not be finished. Try again.";
}
