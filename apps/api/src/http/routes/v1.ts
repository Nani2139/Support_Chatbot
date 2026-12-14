import type { FastifyInstance } from "fastify";
import {
  createOrganization,
  customerInOrg,
  latestAgentProfile,
  loginStaff,
  openCustomerSession,
  saveAgentProfile,
  signSeededCustomer,
} from "../../auth/accounts.js";
import { requireAdmin, requirePlatformKey, requireStaff, staffPrincipal } from "../../auth/access.js";
import {
  agentProfileRequest,
  chatSessionRequest,
  createOrgRequest,
  customerParams,
  demoSignRequest,
  loginRequest,
} from "../../auth/requests.js";
import type { ServerConfig } from "../../config/server-config.js";
import { HttpError } from "../http-error.js";
import { jsonSchema } from "../json-schema.js";
import { parseInput } from "../parse-body.js";
import { registerChatRoutes } from "./chat.js";
import { registerDocumentRoutes } from "./documents.js";
import { registerSupportRoutes } from "./support.js";

const staffUserSchema = {
  type: "object",
  required: ["id", "orgId", "orgSlug", "email", "role"],
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    orgId: { type: "string" },
    orgSlug: { type: "string" },
    email: { type: "string" },
    role: { type: "string", enum: ["admin", "member"] },
  },
} as const;

const agentProfileSchema = {
  type: "object",
  required: ["id", "version", "instructions", "createdAt"],
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    version: { type: "integer" },
    instructions: { type: "string" },
    createdAt: { type: "string" },
  },
} as const;

const customerSchema = {
  type: "object",
  required: ["id", "email", "name", "guest"],
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    email: { anyOf: [{ type: "string" }, { type: "null" }] },
    name: { type: "string" },
    guest: { type: "boolean" },
  },
} as const;

export function registerV1Routes(app: FastifyInstance, config: ServerConfig): void {
  app.post(
    "/v1/auth/login",
    {
      config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
      schema: {
        tags: ["auth"],
        summary: "Log in an organization user.",
        body: jsonSchema(loginRequest),
        response: {
          200: {
            type: "object",
            required: ["token", "user"],
            additionalProperties: false,
            properties: {
              token: { type: "string" },
              user: staffUserSchema,
            },
          },
        },
      },
    },
    async (request) => {
      const body = parseInput(loginRequest, request.body);
      return loginStaff({ ...body, sessionSecret: requiredSessionSecret(config) });
    },
  );

  app.get(
    "/v1/auth/me",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["auth"],
        summary: "Return the staff user for the bearer token.",
        security: [{ bearerAuth: [] }],
        response: { 200: staffUserSchema },
      },
    },
    async (request) => {
      if (!request.staffUser) throw new HttpError(401, "Authentication required");
      return request.staffUser;
    },
  );

  app.post(
    "/v1/orgs",
    {
      config: { rateLimit: { max: 10, timeWindow: "1 minute" } },
      preHandler: requirePlatformKey(config.PLATFORM_API_KEY),
      schema: {
        tags: ["orgs"],
        summary: "Create an organization and its first admin.",
        security: [{ platformKey: [] }],
        body: jsonSchema(createOrgRequest),
        response: {
          201: {
            type: "object",
            required: ["org", "admin", "widgetKey", "identitySecret"],
            additionalProperties: false,
            properties: {
              org: {
                type: "object",
                required: ["id", "slug", "name"],
                additionalProperties: false,
                properties: {
                  id: { type: "string" },
                  slug: { type: "string" },
                  name: { type: "string" },
                },
              },
              admin: {
                type: "object",
                required: ["id", "email", "role"],
                additionalProperties: false,
                properties: {
                  id: { type: "string" },
                  email: { type: "string" },
                  role: { type: "string", const: "admin" },
                },
              },
              widgetKey: { type: "string" },
              identitySecret: { type: "string" },
            },
          },
        },
      },
    },
    async (request, reply) => {
      const body = parseInput(createOrgRequest, request.body);
      const created = await createOrganization(body);
      request.log.info({ orgId: created.org.id }, "organization created");
      return reply.code(201).send(created);
    },
  );

  app.post(
    "/v1/chat/session",
    {
      config: { rateLimit: { max: 60, timeWindow: "1 minute" } },
      schema: {
        tags: ["chat"],
        summary: "Open a customer or guest session from a widget key.",
        body: jsonSchema(chatSessionRequest),
        response: {
          200: {
            type: "object",
            required: ["token", "customer"],
            additionalProperties: false,
            properties: {
              token: { type: "string" },
              customer: {
                type: "object",
                required: ["id", "guest", "email"],
                additionalProperties: false,
                properties: {
                  id: { type: "string" },
                  guest: { type: "boolean" },
                  email: { anyOf: [{ type: "string" }, { type: "null" }] },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const body = parseInput(chatSessionRequest, request.body);
      const session = await openCustomerSession({
        ...body,
        sessionSecret: requiredSessionSecret(config),
      });
      request.log.info({ orgId: session.orgId }, "customer session opened");
      return { token: session.token, customer: session.customer };
    },
  );

  app.get(
    "/v1/agent-profile",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["agent"],
        summary: "Return the latest agent profile for the caller's organization.",
        security: [{ bearerAuth: [] }],
        response: { 200: agentProfileSchema },
      },
    },
    async (request) => latestAgentProfile(staffPrincipal(request)),
  );

  app.put(
    "/v1/agent-profile",
    {
      preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
      schema: {
        tags: ["agent"],
        summary: "Save a new agent profile version. Admin only.",
        security: [{ bearerAuth: [] }],
        body: jsonSchema(agentProfileRequest),
        response: { 200: agentProfileSchema },
      },
    },
    async (request) => {
      const body = parseInput(agentProfileRequest, request.body);
      return saveAgentProfile(staffPrincipal(request), body.instructions);
    },
  );

  app.get(
    "/v1/customers/:customerId",
    {
      preHandler: requireStaff(config.SESSION_SECRET),
      schema: {
        tags: ["customers"],
        summary: "Load a customer in the caller's organization.",
        security: [{ bearerAuth: [] }],
        params: jsonSchema(customerParams),
        response: { 200: customerSchema },
      },
    },
    async (request) => {
      const params = parseInput(customerParams, request.params);
      return customerInOrg(staffPrincipal(request), params.customerId);
    },
  );

  registerDocumentRoutes(app, config);
  registerChatRoutes(app, config);
  registerSupportRoutes(app, config);

  if (config.DEMO_MODE) {
    app.post(
      "/v1/demo/sign",
      {
        config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
        schema: {
          tags: ["demo"],
          summary: "Sign a seeded customer email. Registered only when DEMO_MODE is on.",
          body: jsonSchema(demoSignRequest),
          response: {
            200: {
              type: "object",
              required: ["signature"],
              additionalProperties: false,
              properties: { signature: { type: "string" } },
            },
          },
        },
      },
      async (request) => {
        const body = parseInput(demoSignRequest, request.body);
        return signSeededCustomer(body);
      },
    );
  }
}

function requiredSessionSecret(config: ServerConfig): string {
  if (!config.SESSION_SECRET) {
    throw new HttpError(500, "SESSION_SECRET is not set");
  }
  return config.SESSION_SECRET;
}
