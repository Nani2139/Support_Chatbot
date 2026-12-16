import type { LightMyRequestResponse } from "fastify";
import { loadLocalEnv } from "../config/load-local-env.js";
import { buildApp } from "../app.js";

loadLocalEnv();
import { loadServerConfig, type ServerConfig } from "../config/server-config.js";
import { closeDb } from "../db/client.js";
import { demoOrgs, DEMO_PASSWORD } from "../db/demo-catalog.js";
import { seedDemo, type SeededOrg } from "../db/seed.js";

const SESSION_SECRET = "verify-roles-session-secret-32chars";
const PLATFORM_API_KEY = "verify-platform-key";

const shop = requiredDemo("shopsetu");
const swadesh = requiredDemo("swadesh-threads");

try {
  const seeded = await seedDemo();
  const shopOrg = requiredSeed(seeded, shop.slug);
  const swadeshOrg = requiredSeed(seeded, swadesh.slug);
  const app = await buildApp({
    config: config(true),
    checks: { postgres: async () => {}, redis: async () => {} },
  });
  const quiet = await buildApp({
    config: config(false),
    checks: { postgres: async () => {}, redis: async () => {} },
  });
  try {
    await verifyRoles(app, quiet, shopOrg, swadeshOrg);
    console.log("verify: PASS");
  } finally {
    await app.close();
    await quiet.close();
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await closeDb();
}

async function verifyRoles(
  app: Awaited<ReturnType<typeof buildApp>>,
  demoOff: Awaited<ReturnType<typeof buildApp>>,
  shopOrg: SeededOrg,
  swadeshOrg: SeededOrg,
): Promise<void> {
  const bad = await login(app, shop.slug, shop.adminEmail, "wrong-password");
  const cross = await login(app, swadesh.slug, shop.adminEmail, DEMO_PASSWORD);
  if (bad.status !== 401 || cross.status !== 401) {
    throw new Error("rejected logins were accepted");
  }
  if (errorMessage(bad.body) !== errorMessage(cross.body)) {
    throw new Error("login errors distinguish an unknown user from a bad password");
  }
  console.log("login rejected: PASS");

  const admin = await expectLogin(app, shop.slug, shop.adminEmail, DEMO_PASSWORD);
  const member = await expectLogin(app, shop.slug, shop.memberEmail, DEMO_PASSWORD);
  console.log(`login admin: PASS role=${admin.user.role}`);
  console.log(`login member: PASS role=${member.user.role}`);
  if (admin.user.role !== "admin" || member.user.role !== "member") {
    throw new Error("login returned the wrong roles");
  }

  const me = await expectOk(app, "GET", "/v1/auth/me", admin.token);
  if (readString(me, "email") !== shop.adminEmail) throw new Error("auth/me returned the wrong user");
  console.log("me: PASS");

  const missing = await request(app, "GET", "/v1/auth/me");
  if (missing.status !== 401) throw new Error("missing token was accepted");

  const before = await expectOk(app, "GET", "/v1/agent-profile", member.token);
  const beforeVersion = readNumber(before, "version");
  const forbidden = await request(app, "PUT", "/v1/agent-profile", {
    token: member.token,
    payload: { instructions: "A member must not change the agent profile." },
  });
  if (forbidden.status !== 403 || errorCode(forbidden.body) !== "FORBIDDEN") {
    throw new Error(`member mutation returned ${forbidden.status}`);
  }
  const afterForbidden = await expectOk(app, "GET", "/v1/agent-profile", member.token);
  if (readNumber(afterForbidden, "version") !== beforeVersion) {
    throw new Error("a rejected member mutation changed the agent profile");
  }
  console.log("member mutation: 403");

  const saved = await request(app, "PUT", "/v1/agent-profile", {
    token: admin.token,
    payload: { instructions: `ShopSetu profile version check ${beforeVersion + 1}` },
  });
  if (saved.status !== 200) throw new Error(`admin mutation returned ${saved.status} ${JSON.stringify(saved.body)}`);
  if (readNumber(saved.body, "version") !== beforeVersion + 1) {
    throw new Error("admin save did not create the next profile version");
  }
  console.log(`admin mutation: PASS version=${readNumber(saved.body, "version")}`);

  const swadeshAdmin = await expectLogin(app, swadesh.slug, swadesh.adminEmail, DEMO_PASSWORD);
  const swadeshProfile = await expectOk(app, "GET", "/v1/agent-profile", swadeshAdmin.token);
  if (!readString(swadeshProfile, "instructions").includes("15 days")) {
    throw new Error("shopsetu profile save changed swadesh instructions");
  }

  const ownCustomer = shopOrg.customers[0];
  const otherCustomer = swadeshOrg.customers[0];
  if (!ownCustomer || !otherCustomer) throw new Error("seeded customers are missing");
  const same = await expectOk(app, "GET", `/v1/customers/${ownCustomer.id}`, admin.token);
  if (readString(same, "email") !== ownCustomer.email) throw new Error("same-org customer lookup mismatched");
  console.log("same-org customer: PASS");
  const hidden = await request(app, "GET", `/v1/customers/${otherCustomer.id}`, { token: admin.token });
  if (hidden.status !== 404 || errorCode(hidden.body) !== "NOT_FOUND") {
    throw new Error(`cross-org customer lookup returned ${hidden.status}`);
  }
  console.log("cross-org customer: 404");

  const noKey = await request(app, "POST", "/v1/orgs", {
    payload: {
      slug: "role-check-org",
      name: "Role check",
      adminEmail: "admin@role-check.test",
      adminPassword: "role-check-password",
    },
  });
  if (noKey.status !== 401) throw new Error("create org accepted a missing platform key");
  const created = await request(app, "POST", "/v1/orgs", {
    headers: { "x-platform-key": PLATFORM_API_KEY },
    payload: {
      slug: "role-check-org",
      name: "Role check",
      adminEmail: "admin@role-check.test",
      adminPassword: "role-check-password",
    },
  });
  if (created.status !== 201 && created.status !== 409) {
    throw new Error(`create org returned ${created.status} ${JSON.stringify(created.body)}`);
  }
  if (created.status === 201) {
    const widgetKey = readString(created.body, "widgetKey");
    const identitySecret = readString(created.body, "identitySecret");
    if (widgetKey.length < 8 || identitySecret.length < 8) {
      throw new Error("create org omitted widget credentials");
    }
  }
  const createdAdmin = await expectLogin(app, "role-check", "admin@role-check.test", "role-check-password");
  if (createdAdmin.user.role !== "admin") throw new Error("created organization admin could not log in");
  console.log(`create org: PASS status=${created.status}`);

  const signed = await request(app, "POST", "/v1/demo/sign", {
    payload: { orgSlug: shop.slug, email: ownCustomer.email },
  });
  if (signed.status !== 200) throw new Error(`demo sign returned ${signed.status}`);
  const signature = readString(signed.body, "signature");
  const identified = await request(app, "POST", "/v1/chat/session", {
    payload: { widgetKey: shop.widgetKey, email: ownCustomer.email, signature },
  });
  if (identified.status !== 200) {
    throw new Error(`identified session returned ${identified.status} ${JSON.stringify(identified.body)}`);
  }
  const identifiedCustomer = readObject(identified.body, "customer");
  if (identifiedCustomer["guest"] !== false || identifiedCustomer["id"] !== ownCustomer.id) {
    throw new Error("a valid signature did not open the seeded customer session");
  }
  console.log("customer session identified: PASS guest=false");

  const guest = await request(app, "POST", "/v1/chat/session", {
    payload: { widgetKey: shop.widgetKey },
  });
  if (guest.status !== 200) throw new Error(`guest session returned ${guest.status}`);
  const guestCustomer = readObject(guest.body, "customer");
  if (guestCustomer["guest"] !== true || guestCustomer["email"] !== null) {
    throw new Error("widget session without a signature was not a guest");
  }
  console.log("customer session guest: PASS guest=true");

  const unsigned = await request(app, "POST", "/v1/chat/session", {
    payload: { widgetKey: shop.widgetKey, email: ownCustomer.email, signature: "not-a-valid-signature" },
  });
  if (unsigned.status !== 200) throw new Error(`bad signature returned ${unsigned.status}`);
  const unsignedCustomer = readObject(unsigned.body, "customer");
  if (unsignedCustomer["guest"] !== true || unsignedCustomer["id"] === ownCustomer.id) {
    throw new Error("an invalid signature was treated as the seeded customer");
  }
  console.log("customer session bad signature: PASS guest=true");

  const customerToken = readString(identified.body, "token");
  const customerOnStaff = await request(app, "PUT", "/v1/agent-profile", {
    token: customerToken,
    payload: { instructions: "A customer must not change the agent profile." },
  });
  if (customerOnStaff.status !== 401) {
    throw new Error(`customer token on a staff route returned ${customerOnStaff.status}`);
  }
  console.log("customer token on staff route: 401");

  const hiddenDemo = await request(demoOff, "POST", "/v1/demo/sign", {
    payload: { orgSlug: shop.slug, email: ownCustomer.email },
  });
  if (hiddenDemo.status !== 404) throw new Error("demo signing stayed available with DEMO_MODE off");
  console.log("demo mode off: 404");
}

function config(demoMode: boolean): ServerConfig {
  return loadServerConfig({
    ...process.env,
    LOG_LEVEL: "silent",
    SESSION_SECRET,
    PLATFORM_API_KEY,
    DEMO_MODE: demoMode ? "true" : "false",
  });
}

async function expectLogin(
  app: Awaited<ReturnType<typeof buildApp>>,
  orgSlug: string,
  email: string,
  password: string,
): Promise<{ token: string; user: { role: string; email: string } }> {
  const response = await login(app, orgSlug, email, password);
  if (response.status !== 200) {
    throw new Error(`login ${email} returned ${response.status} ${JSON.stringify(response.body)}`);
  }
  const user = readObject(response.body, "user");
  return {
    token: readString(response.body, "token"),
    user: { role: readString(user, "role"), email: readString(user, "email") },
  };
}

async function expectOk(
  app: Awaited<ReturnType<typeof buildApp>>,
  method: "GET" | "PUT" | "POST",
  url: string,
  token: string,
): Promise<unknown> {
  const response = await request(app, method, url, { token });
  if (response.status !== 200) {
    throw new Error(`${method} ${url} returned ${response.status} ${JSON.stringify(response.body)}`);
  }
  return response.body;
}

async function login(
  app: Awaited<ReturnType<typeof buildApp>>,
  orgSlug: string,
  email: string,
  password: string,
): Promise<{ status: number; body: unknown }> {
  return request(app, "POST", "/v1/auth/login", { payload: { orgSlug, email, password } });
}

async function request(
  app: Awaited<ReturnType<typeof buildApp>>,
  method: "GET" | "PUT" | "POST",
  url: string,
  options: {
    token?: string;
    payload?: Record<string, unknown>;
    headers?: Record<string, string>;
  } = {},
): Promise<{ status: number; body: unknown }> {
  const headers: Record<string, string> = { ...options.headers };
  if (options.token) headers.authorization = `Bearer ${options.token}`;
  const response = (await app.inject({
    method,
    url,
    headers,
    payload: options.payload,
  })) as LightMyRequestResponse;
  return { status: response.statusCode, body: response.json() };
}

function errorCode(body: unknown): string {
  return readString(readObject(body, "error"), "code");
}

function errorMessage(body: unknown): string {
  return readString(readObject(body, "error"), "message");
}

function readObject(body: unknown, key: string): Record<string, unknown> {
  if (typeof body !== "object" || body === null || !(key in body)) {
    throw new Error(`response missing ${key}`);
  }
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "object" || value === null) throw new Error(`response ${key} is not an object`);
  return value as Record<string, unknown>;
}

function readString(body: unknown, key: string): string {
  if (typeof body !== "object" || body === null || !(key in body)) {
    throw new Error(`response missing ${key}`);
  }
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "string" || value.length === 0) throw new Error(`response ${key} is empty`);
  return value;
}

function readNumber(body: unknown, key: string): number {
  if (typeof body !== "object" || body === null || !(key in body)) {
    throw new Error(`response missing ${key}`);
  }
  const value = (body as Record<string, unknown>)[key];
  if (typeof value !== "number") throw new Error(`response ${key} is not a number`);
  return value;
}

function requiredDemo(slug: string) {
  const found = demoOrgs.find((org) => org.slug === slug);
  if (!found) throw new Error(`missing demo org ${slug}`);
  return found;
}

function requiredSeed(seeded: SeededOrg[], slug: string): SeededOrg {
  const found = seeded.find((org) => org.slug === slug);
  if (!found) throw new Error(`missing seeded org ${slug}`);
  return found;
}
