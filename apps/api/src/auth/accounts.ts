import { randomBytes, timingSafeEqual } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { DEMO_PASSWORD } from "../db/demo-catalog.js";
import { isUniqueViolation } from "../db/pg-error.js";
import { agentProfile, customer, knowledgeBase, org, orgUser } from "../db/schema/index.js";
import type { StoredAppearance } from "../db/schema/identity.js";
import { withTenant } from "../db/with-tenant.js";
import { HttpError } from "../http/http-error.js";
import { DEFAULT_CAPABILITIES, readCapabilities, type AgentCapabilities } from "../agent/capabilities.js";
import { defaultStarters, readStarters } from "../agent/starters.js";
import { type AssistantVoice } from "../agent/prompt.js";
import { hashPassword, verifyPassword } from "./password.js";
import { customerSignatureMatches, signCustomerEmail } from "./customer-signature.js";
import { signCustomerToken, signStaffToken, type StaffPrincipal } from "./token.js";

const dummyPasswordHash = hashPassword("not-a-real-password");

export interface StaffUser {
  id: string;
  orgId: string;
  orgSlug: string;
  email: string;
  role: "admin" | "member";
}

export async function loadStaffUser(userId: string, orgId: string): Promise<StaffUser | null> {
  const rows = await getDb()
    .select({
      id: orgUser.id,
      email: orgUser.email,
      role: orgUser.role,
      orgId: org.id,
      orgSlug: org.slug,
    })
    .from(orgUser)
    .innerJoin(org, eq(orgUser.orgId, org.id))
    .where(and(eq(orgUser.id, userId), eq(orgUser.orgId, orgId)));
  const row = rows[0];
  if (!row || (row.role !== "admin" && row.role !== "member")) return null;
  const role = row.role === "admin" ? "admin" : "member";
  return {
    id: row.id,
    email: row.email,
    orgId: row.orgId,
    orgSlug: row.orgSlug,
    role,
  };
}

export async function loginStaff(input: {
  orgSlug?: string;
  email: string;
  password: string;
  sessionSecret: string;
}): Promise<{ token: string; user: StaffUser } | { organizations: { slug: string; name: string }[] }> {
  const rows = await getDb()
    .select({
      id: orgUser.id,
      email: orgUser.email,
      role: orgUser.role,
      passwordHash: orgUser.passwordHash,
      orgId: org.id,
      orgSlug: org.slug,
      orgName: org.name,
    })
    .from(orgUser)
    .innerJoin(org, eq(orgUser.orgId, org.id))
    .where(and(
      eq(orgUser.email, input.email),
      input.orgSlug ? eq(org.slug, input.orgSlug) : undefined,
    ));
  if (rows.length === 0) {
    await verifyPassword(input.password, await dummyPasswordHash);
    throw new HttpError(401, "Invalid email or password");
  }
  const matches = [];
  for (const row of rows) {
    if (row.role !== "admin" && row.role !== "member") continue;
    if (await verifyPassword(input.password, row.passwordHash)) matches.push(row);
  }
  if (matches.length === 0) throw new HttpError(401, "Invalid email or password");
  if (!input.orgSlug && matches.length > 1) {
    return { organizations: matches.map((row) => ({ slug: row.orgSlug, name: row.orgName })) };
  }
  const user = matches[0];
  if (!user) throw new HttpError(401, "Invalid email or password");
  const role = user.role === "admin" ? "admin" : "member";
  return {
    token: signStaffToken({ userId: user.id, orgId: user.orgId, role }, input.sessionSecret),
    user: {
      id: user.id,
      orgId: user.orgId,
      orgSlug: user.orgSlug,
      email: user.email,
      role,
    },
  };
}

export async function publicOrganization(slug: string, demo: boolean): Promise<{
  slug: string;
  name: string;
  widgetKey: string;
  assistantName: string;
  greeting: string;
  subtitle: string;
  starters: string[];
  customers: { name: string; email: string }[];
  appearance: StoredAppearance | null;
}> {
  const rows = await getDb()
    .select({ id: org.id, slug: org.slug, name: org.name, widgetKey: org.widgetKey, appearance: org.appearance })
    .from(org)
    .where(eq(org.slug, slug));
  const found = rows[0];
  if (!found) throw new HttpError(404, "Organization not found");
  const voice = await latestAssistantVoice(found.id);
  return {
    slug: found.slug,
    name: found.name,
    widgetKey: found.widgetKey,
    assistantName: voice.name,
    greeting: voice.greeting,
    subtitle: voice.subtitle,
    starters: voice.starters,
    customers: demo ? await listedDemoCustomers(found.id) : [],
    appearance: readAppearance(found.appearance),
  };
}

export async function saveOrgAppearance(orgId: string, appearance: StoredAppearance): Promise<StoredAppearance> {
  const stored = readAppearance(appearance);
  if (!stored) throw new HttpError(400, "Appearance is not valid");
  const updated = await getDb()
    .update(org)
    .set({ appearance: stored })
    .where(eq(org.id, orgId))
    .returning({ appearance: org.appearance });
  const saved = readAppearance(updated[0]?.appearance);
  if (!saved) throw new HttpError(404, "Organization not found");
  return saved;
}

function readAppearance(value: unknown): StoredAppearance | null {
  if (!value || typeof value !== "object") return null;
  const record = value as Record<string, unknown>;
  const mainColor = record.mainColor;
  const highlightColor = record.highlightColor;
  const theme = record.theme;
  const logo = record.logoDataUrl;
  if (typeof mainColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(mainColor)) return null;
  if (typeof highlightColor !== "string" || !/^#[0-9a-fA-F]{6}$/.test(highlightColor)) return null;
  if (theme !== "light" && theme !== "dark") return null;
  const logoDataUrl = typeof logo === "string" && logo.startsWith("data:image/") && logo.length <= 700_000 ? logo : null;
  return { mainColor, highlightColor, theme, logoDataUrl };
}

async function listedDemoCustomers(orgId: string): Promise<{ name: string; email: string }[]> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ name: customer.name, email: customer.email })
      .from(customer)
      .where(and(eq(customer.orgId, orgId), eq(customer.guest, false)))
      .orderBy(customer.name),
  );
  return rows.flatMap((row) => (row.email ? [{ name: row.name, email: row.email }] : []));
}

const RESERVED_SLUGS = new Set(["admin", "login", "organizations", "chat", "documents", "api", "health", "ready", "v1"]);

export function slugFromCompanyName(name: string): string {
  const slug = name
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48)
    .replace(/-+$/g, "");
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(slug) || slug.length < 2) {
    throw new HttpError(400, "Company name needs at least two letters or numbers");
  }
  if (RESERVED_SLUGS.has(slug)) {
    throw new HttpError(400, "That company name is reserved. Choose another name");
  }
  return slug;
}

export async function createOrganization(input: {
  name: string;
  adminEmail: string;
  adminPassword: string;
}): Promise<{
  org: { id: string; slug: string; name: string };
  admin: { id: string; email: string; role: "admin" };
  widgetKey: string;
  identitySecret: string;
}> {
  const slug = slugFromCompanyName(input.name);
  const passwordHash = await hashPassword(input.adminPassword);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const widgetKey = `wk_${randomBytes(24).toString("base64url")}`;
    const identitySecret = randomBytes(32).toString("base64url");
    try {
      return await getDb().transaction(async (tx) => {
        const orgs = await tx
          .insert(org)
          .values({
            slug,
            name: input.name,
            widgetKey,
            identitySecret,
          })
          .returning({ id: org.id, slug: org.slug, name: org.name });
        const created = orgs[0];
        if (!created) throw new Error("org insert returned no row");
        const admins = await tx
          .insert(orgUser)
          .values({
            orgId: created.id,
            email: input.adminEmail,
            passwordHash,
            role: "admin",
          })
          .returning({ id: orgUser.id, email: orgUser.email });
        const admin = admins[0];
        if (!admin) throw new Error("admin insert returned no row");
        await tx.execute(sql`select set_config('app.org_id', ${created.id}, true)`);
        await tx.insert(knowledgeBase).values({ orgId: created.id, name: "Help center" });
        await tx.insert(agentProfile).values({
          orgId: created.id,
          version: 1,
          instructions: `You are the ${created.name} support agent. Answer from the help documents. Never invent an order status.`,
          assistantName: created.name,
          greeting: `Hi, I can help with questions about ${created.name}.`,
          subtitle: "",
          tone: "Friendly and brief",
          starters: defaultStarters(created.name),
        });
        return {
          org: created,
          admin: { id: admin.id, email: admin.email, role: "admin" as const },
          widgetKey,
          identitySecret,
        };
      });
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const existing = await getDb()
        .select({ id: org.id })
        .from(org)
        .where(eq(org.slug, slug));
      if (existing.length > 0) {
        throw new HttpError(409, "An organization with this name already exists");
      }
    }
  }
  throw new HttpError(500, "Could not allocate an organization key");
}

export async function openCustomerSession(input: {
  widgetKey: string;
  email?: string;
  signature?: string;
  sessionSecret: string;
}): Promise<{
  orgId: string;
  token: string;
  customer: { id: string; guest: boolean; email: string | null };
}> {
  const orgs = await getDb()
    .select({ id: org.id, identitySecret: org.identitySecret })
    .from(org)
    .where(eq(org.widgetKey, input.widgetKey));
  const found = orgs[0];
  if (!found) throw new HttpError(401, "Invalid widget key");

  const identified =
    input.email !== undefined &&
    input.signature !== undefined &&
    customerSignatureMatches(found.identitySecret, input.email, input.signature);
  const record = identified && input.email
    ? await identifiedCustomer(found.id, input.email)
    : await guestCustomer(found.id);
  return {
    orgId: found.id,
    token: signCustomerToken(
      { customerId: record.id, orgId: found.id, guest: record.guest },
      input.sessionSecret,
    ),
    customer: { id: record.id, guest: record.guest, email: record.email },
  };
}

export async function loginSeededCustomer(input: {
  orgSlug: string;
  email: string;
  password: string;
  sessionSecret: string;
}): Promise<{ token: string; orgSlug: string; orgName: string; customer: { name: string; email: string } }> {
  const passwordOk = samePassword(input.password, DEMO_PASSWORD);
  const orgs = await getDb()
    .select({ id: org.id, slug: org.slug, name: org.name })
    .from(org)
    .where(eq(org.slug, input.orgSlug));
  const found = orgs[0];
  const rows = found
    ? await withTenant(found.id, (tx) =>
        tx
          .select({ id: customer.id, name: customer.name, email: customer.email, guest: customer.guest })
          .from(customer)
          .where(and(eq(customer.orgId, found.id), eq(customer.email, input.email), eq(customer.guest, false))),
      )
    : [];
  const record = rows[0];
  if (!passwordOk || !found || !record?.email) throw new HttpError(401, "Invalid email or password");
  return {
    token: signCustomerToken({ customerId: record.id, orgId: found.id, guest: false }, input.sessionSecret),
    orgSlug: found.slug,
    orgName: found.name,
    customer: { name: record.name, email: record.email },
  };
}

function samePassword(given: string, expected: string): boolean {
  const left = Buffer.from(given);
  const right = Buffer.from(expected);
  if (left.length !== right.length) return false;
  return timingSafeEqual(left, right);
}

export async function signSeededCustomer(input: {
  orgSlug: string;
  email: string;
}): Promise<{ signature: string }> {
  const orgs = await getDb()
    .select({ id: org.id, identitySecret: org.identitySecret })
    .from(org)
    .where(eq(org.slug, input.orgSlug));
  const found = orgs[0];
  if (!found) throw new HttpError(404, "Customer not found");
  const rows = await withTenant(found.id, (tx) =>
    tx
      .select({ id: customer.id })
      .from(customer)
      .where(and(eq(customer.orgId, found.id), eq(customer.email, input.email))),
  );
  if (rows.length === 0) throw new HttpError(404, "Customer not found");
  return { signature: signCustomerEmail(found.identitySecret, input.email) };
}

export interface AgentProfileView {
  id: string;
  version: number;
  instructions: string;
  name: string;
  greeting: string;
  subtitle: string;
  tone: string;
  starters: string[];
  capabilities: AgentCapabilities;
  createdAt: string;
}

export async function latestAgentProfile(principal: StaffPrincipal): Promise<AgentProfileView> {
  const rows = await withTenant(principal.orgId, (tx) =>
    tx
      .select({
        id: agentProfile.id,
        version: agentProfile.version,
        instructions: agentProfile.instructions,
        name: agentProfile.assistantName,
        greeting: agentProfile.greeting,
        subtitle: agentProfile.subtitle,
        tone: agentProfile.tone,
        starters: agentProfile.starters,
        capabilities: agentProfile.capabilities,
        createdAt: agentProfile.createdAt,
      })
      .from(agentProfile)
      .orderBy(desc(agentProfile.version))
      .limit(1),
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, "Agent profile not found");
  return {
    ...row,
    starters: readStarters(row.starters),
    capabilities: readCapabilities(row.capabilities),
    createdAt: iso(row.createdAt),
  };
}

export async function latestAssistantVoice(orgId: string): Promise<AssistantVoice & { starters: string[] }> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({
        name: agentProfile.assistantName,
        greeting: agentProfile.greeting,
        subtitle: agentProfile.subtitle,
        tone: agentProfile.tone,
        starters: agentProfile.starters,
      })
      .from(agentProfile)
      .orderBy(desc(agentProfile.version))
      .limit(1),
  );
  const row = rows[0];
  if (!row) return { name: "", greeting: "", subtitle: "", tone: "", starters: [] };
  return { name: row.name, greeting: row.greeting, subtitle: row.subtitle, tone: row.tone, starters: readStarters(row.starters) };
}

export async function saveAgentProfile(
  principal: StaffPrincipal,
  instructions: string,
  capabilities?: AgentCapabilities,
  voice?: Partial<AssistantVoice>,
  starters?: string[],
): Promise<AgentProfileView> {
  try {
    return await withTenant(principal.orgId, async (tx) => {
      const current = await tx
        .select({
          version: agentProfile.version,
          capabilities: agentProfile.capabilities,
          name: agentProfile.assistantName,
          greeting: agentProfile.greeting,
          subtitle: agentProfile.subtitle,
          tone: agentProfile.tone,
          starters: agentProfile.starters,
        })
        .from(agentProfile)
        .orderBy(desc(agentProfile.version))
        .limit(1)
        .for("update");
      const previous = current[0];
      const inserted = await tx
        .insert(agentProfile)
        .values({
          orgId: principal.orgId,
          version: (previous?.version ?? 0) + 1,
          instructions,
          capabilities: capabilities ?? (previous ? readCapabilities(previous.capabilities) : DEFAULT_CAPABILITIES),
          assistantName: voice?.name ?? previous?.name ?? "",
          greeting: voice?.greeting ?? previous?.greeting ?? "",
          subtitle: voice?.subtitle ?? previous?.subtitle ?? "",
          tone: voice?.tone ?? previous?.tone ?? "",
          starters: starters ?? (previous ? readStarters(previous.starters) : []),
        })
        .returning({
          id: agentProfile.id,
          version: agentProfile.version,
          instructions: agentProfile.instructions,
          name: agentProfile.assistantName,
          greeting: agentProfile.greeting,
          subtitle: agentProfile.subtitle,
          tone: agentProfile.tone,
          starters: agentProfile.starters,
          capabilities: agentProfile.capabilities,
          createdAt: agentProfile.createdAt,
        });
      const row = inserted[0];
      if (!row) throw new Error("agent profile insert returned no row");
      return {
        ...row,
        starters: readStarters(row.starters),
        capabilities: readCapabilities(row.capabilities),
        createdAt: iso(row.createdAt),
      };
    });
  } catch (error) {
    if (error instanceof HttpError) throw error;
    if (isUniqueViolation(error)) {
      throw new HttpError(409, "Agent profile was updated concurrently");
    }
    throw error;
  }
}

export interface CustomerView {
  id: string;
  email: string | null;
  name: string;
  guest: boolean;
}

export async function customerInOrg(
  principal: StaffPrincipal,
  customerId: string,
): Promise<CustomerView> {
  const rows = await withTenant(principal.orgId, (tx) =>
    tx
      .select({
        id: customer.id,
        email: customer.email,
        name: customer.name,
        guest: customer.guest,
      })
      .from(customer)
      .where(eq(customer.id, customerId)),
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, "Customer not found");
  return row;
}

async function identifiedCustomer(
  orgId: string,
  email: string,
): Promise<{ id: string; guest: boolean; email: string | null }> {
  const load = () =>
    withTenant(orgId, (tx) =>
      tx
        .select({ id: customer.id, email: customer.email, guest: customer.guest })
        .from(customer)
        .where(and(eq(customer.orgId, orgId), eq(customer.email, email))),
    );
  const existing = await load();
  if (existing[0]) return existing[0];
  try {
    const inserted = await withTenant(orgId, (tx) =>
      tx
        .insert(customer)
        .values({
          orgId,
          email,
          name: nameFromEmail(email),
          guest: false,
        })
        .returning({ id: customer.id, email: customer.email, guest: customer.guest }),
    );
    const row = inserted[0];
    if (!row) throw new Error("customer insert returned no row");
    return row;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const again = await load();
    const row = again[0];
    if (!row) throw error;
    return row;
  }
}

async function guestCustomer(
  orgId: string,
): Promise<{ id: string; guest: boolean; email: string | null }> {
  const inserted = await withTenant(orgId, (tx) =>
    tx
      .insert(customer)
      .values({ orgId, name: "Guest", guest: true })
      .returning({ id: customer.id, email: customer.email, guest: customer.guest }),
  );
  const row = inserted[0];
  if (!row) throw new Error("guest insert returned no row");
  return row;
}

function nameFromEmail(email: string): string {
  const local = email.split("@")[0]?.trim();
  return local && local.length > 0 ? local : email;
}

function iso(value: Date | string): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString();
}
