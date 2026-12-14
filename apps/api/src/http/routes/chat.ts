import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { customerPrincipal, requireCustomer } from "../../auth/access.js";
import { createConversation, listMessages, sendCustomerMessage, type ChatEvent } from "../../chat/send-message.js";
import type { ServerConfig } from "../../config/server-config.js";
import { HttpError } from "../http-error.js";
import { jsonSchema } from "../json-schema.js";
import { parseInput } from "../parse-body.js";

const conversationParams = z.object({ conversationId: z.uuid() });
const messageRequest = z.object({
  clientMessageId: z.string().trim().min(1).max(200),
  content: z.string().trim().min(1).max(4000),
});

export function registerChatRoutes(app: FastifyInstance, config: ServerConfig): void {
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
      const messages = await listMessages(principal.orgId, principal.customerId, params.conversationId);
      return { messages };
    },
  );

  app.post(
    "/v1/conversations/:conversationId/messages",
    {
      preHandler: requireCustomer(config.SESSION_SECRET),
      schema: {
        tags: ["chat"],
        summary: "Send a customer message and stream the agent reply.",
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
      reply.hijack();
      reply.raw.writeHead(200, {
        "content-type": "text/event-stream; charset=utf-8",
        "cache-control": "no-cache",
        "x-request-id": request.id,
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
          redisUrl: config.REDIS_URL,
          onEvent: send,
        });
      } catch (error) {
        const message = error instanceof HttpError && error.statusCode < 500 ? error.message : "Internal error";
        send({ event: "error", data: { message } });
      } finally {
        reply.raw.end();
      }
    },
  );
}
