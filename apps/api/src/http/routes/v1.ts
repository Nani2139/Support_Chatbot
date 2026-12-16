import type { FastifyInstance } from "fastify";
import {
  createOrganization,
  customerInOrg,
  saveOrgAppearance,
  latestAgentProfile,
  loginSeededCustomer,
  loginStaff,
  openCustomerSession,
  publicOrganization,
  saveAgentProfile,
  signSeededCustomer,
} from "../../auth/accounts.js";
import { requireAdmin, requirePlatformKey, requireStaff, staffPrincipal } from "../../auth/access.js";
import {
  agentDraftRequest,
  agentProfileRequest,
  appearanceRequest,
  chatSessionRequest,
  createOrgRequest,
  customerParams,
  demoSignRequest,
  loginRequest,
  publicOrgParams,
  staffLoginRequest,
} from "../../auth/requests.js";
import { draftFromDocuments } from "../../agent/draft-from-documents.js";
import { eq } from "drizzle-orm";
import { getDb } from "../../db/client.js";
import { seedCustomers } from "../../db/seed.js";
import { org } from "../../db/schema/index.js";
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
  required: ["id", "version", "instructions", "name", "greeting", "subtitle", "tone", "starters", "capabilities", "createdAt"],
  additionalProperties: false,
  properties: {
    id: { type: "string" },
    version: { type: "integer" },
    instructions: { type: "string" },
    name: { type: "string" },
    greeting: { type: "string" },
    subtitle: { type: "string" },
    tone: { type: "string" },
    starters: { type: "array", items: { type: "string" }, maxItems: 3 },
    capabilities: {
      type: "object",
      required: ["search", "customer", "orders", "tickets", "handoff"],
      additionalProperties: false,
      properties: {
        search: { type: "boolean" },
        customer: { type: "boolean" },
        orders: { type: "boolean" },
        tickets: { type: "boolean" },
        handoff: { type: "boolean" },
      },
    },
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
        body: jsonSchema(staffLoginRequest),
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            properties: {
              token: { type: "string" },
              user: staffUserSchema,
              organizations: {
                type: "array",
                items: {
                  type: "object",
                  required: ["slug", "name"],
                  additionalProperties: false,
                  properties: {
                    slug: { type: "string" },
                    name: { type: "string" },
                  },
                },
              },
            },
          },
        },
      },
    },
    async (request) => {
      const body = parseInput(staffLoginRequest, request.body);
      return loginStaff({ ...body, sessionSecret: requiredSessionSecret(config) });
    },
  );

  app.get(
    "/v1/public/demo",
    {
      schema: {
        tags: ["orgs"],
        summary: "Whether demo customer login is enabled. Does not return secrets.",
      },
    },
    async (_request, reply) => {
      reply.header("cache-control", "no-store");
      return { enabled: config.DEMO_MODE };
    },
  );

  app.get(
    "/v1/public/orgs/:slug",
    {
      schema: {
        tags: ["orgs"],
        summary: "Public storefront config for one organization. Does not list other organizations.",
        params: jsonSchema(publicOrgParams),
      },
    },
    async (request, reply) => {
      const params = parseInput(publicOrgParams, request.params);
      reply.header("cache-control", "no-store");
      return publicOrganization(params.slug, config.DEMO_MODE);
    },
  );

  app.put(
    "/v1/org/appearance",
    {
      preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
      schema: {
        tags: ["orgs"],
        summary: "Save the store colors, theme, and logo. Admin only.",
        security: [{ bearerAuth: [] }],
        body: jsonSchema(appearanceRequest),
      },
    },
    async (request) => {
      const body = parseInput(appearanceRequest, request.body);
      return saveOrgAppearance(staffPrincipal(request).orgId, body);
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
      return saveAgentProfile(staffPrincipal(request), body.instructions, body.capabilities, {
        name: body.name,
        greeting: body.greeting,
        subtitle: body.subtitle,
        tone: body.tone,
      }, body.starters);
    },
  );

  app.post(
    "/v1/agent-profile/draft",
    {
      preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
      schema: {
        tags: ["agent"],
        summary: "Draft instructions or suggested questions from the organization's uploaded documents. Admin only. Does not save.",
        security: [{ bearerAuth: [] }],
        body: jsonSchema(agentDraftRequest),
        response: {
          200: {
            type: "object",
            additionalProperties: false,
            required: ["instructions", "starters"],
            properties: {
              instructions: { type: "string" },
              starters: { type: "array", items: { type: "string" }, maxItems: 3 },
            },
          },
        },
      },
    },
    async (request) => {
      const principal = staffPrincipal(request);
      const body = parseInput(agentDraftRequest, request.body);
      const draft = await draftFromDocuments({
        orgId: principal.orgId,
        kind: body.kind,
        instructions: body.instructions,
      });
      request.log.info({ kind: body.kind }, "agent draft written");
      return draft;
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
      "/v1/auth/customer-login",
      {
        config: { rateLimit: { max: 30, timeWindow: "1 minute" } },
        schema: {
          tags: ["auth"],
          summary: "Log in a seeded customer with the demo password. Registered only when DEMO_MODE is on.",
          body: jsonSchema(loginRequest),
        },
      },
      async (request) => {
        const body = parseInput(loginRequest, request.body);
        return loginSeededCustomer({ ...body, sessionSecret: requiredSessionSecret(config) });
      },
    );
    app.post(
      "/v1/demo/customers",
      {
        preHandler: [requireStaff(config.SESSION_SECRET), requireAdmin()],
        schema: {
          tags: ["demo"],
          summary: "Add named demo customers for the caller's organization. Skips people who already exist. Does not add orders when order status is off.",
          security: [{ bearerAuth: [] }],
        },
      },
      async (request) => {
        const principal = staffPrincipal(request);
        const rows = await getDb().select({ slug: org.slug }).from(org).where(eq(org.id, principal.orgId));
        const slug = rows[0]?.slug;
        if (!slug) throw new HttpError(404, "Organization not found");
        return seedCustomers(slug);
      },
    );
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
