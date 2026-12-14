import { randomBytes } from "node:crypto";
import { and, desc, eq } from "drizzle-orm";
import { getDb } from "../db/client.js";
import { isUniqueViolation } from "../db/pg-error.js";
import { agentProfile, customer, org, orgUser } from "../db/schema/index.js";
import { withTenant } from "../db/with-tenant.js";
import { HttpError } from "../http/http-error.js";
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
  orgSlug: string;
  email: string;
  password: string;
  sessionSecret: string;
}): Promise<{ token: string; user: StaffUser }> {
  const orgs = await getDb()
    .select({ id: org.id, slug: org.slug })
    .from(org)
    .where(eq(org.slug, input.orgSlug));
  const found = orgs[0];
  const users = found
    ? await getDb()
        .select({
          id: orgUser.id,
          email: orgUser.email,
          role: orgUser.role,
          passwordHash: orgUser.passwordHash,
        })
        .from(orgUser)
        .where(and(eq(orgUser.orgId, found.id), eq(orgUser.email, input.email)))
    : [];
  const user = users[0];
  const hash = user?.passwordHash ?? (await dummyPasswordHash);
  const passwordOk = await verifyPassword(input.password, hash);
  if (!found || !user || !passwordOk || (user.role !== "admin" && user.role !== "member")) {
    throw new HttpError(401, "Invalid email or password");
  }
  const role = user.role === "admin" ? "admin" : "member";
  return {
    token: signStaffToken(
      { userId: user.id, orgId: found.id, role },
      input.sessionSecret,
    ),
    user: {
      id: user.id,
      orgId: found.id,
      orgSlug: found.slug,
      email: user.email,
      role,
    },
  };
}

export async function createOrganization(input: {
  slug: string;
  name: string;
  adminEmail: string;
  adminPassword: string;
}): Promise<{
  org: { id: string; slug: string; name: string };
  admin: { id: string; email: string; role: "admin" };
  widgetKey: string;
  identitySecret: string;
}> {
  const passwordHash = await hashPassword(input.adminPassword);
  for (let attempt = 0; attempt < 3; attempt += 1) {
    const widgetKey = `wk_${randomBytes(24).toString("base64url")}`;
    const identitySecret = randomBytes(32).toString("base64url");
    try {
      return await getDb().transaction(async (tx) => {
        const orgs = await tx
          .insert(org)
          .values({
            slug: input.slug,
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
        .where(eq(org.slug, input.slug));
      if (existing.length > 0) {
        throw new HttpError(409, "An organization with this slug already exists");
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
  createdAt: string;
}

export async function latestAgentProfile(principal: StaffPrincipal): Promise<AgentProfileView> {
  const rows = await withTenant(principal.orgId, (tx) =>
    tx
      .select({
        id: agentProfile.id,
        version: agentProfile.version,
        instructions: agentProfile.instructions,
        createdAt: agentProfile.createdAt,
      })
      .from(agentProfile)
      .orderBy(desc(agentProfile.version))
      .limit(1),
  );
  const row = rows[0];
  if (!row) throw new HttpError(404, "Agent profile not found");
  return { ...row, createdAt: iso(row.createdAt) };
}

export async function saveAgentProfile(
  principal: StaffPrincipal,
  instructions: string,
): Promise<AgentProfileView> {
  try {
    return await withTenant(principal.orgId, async (tx) => {
      const current = await tx
        .select({ version: agentProfile.version })
        .from(agentProfile)
        .orderBy(desc(agentProfile.version))
        .limit(1)
        .for("update");
      const inserted = await tx
        .insert(agentProfile)
        .values({
          orgId: principal.orgId,
          version: (current[0]?.version ?? 0) + 1,
          instructions,
        })
        .returning({
          id: agentProfile.id,
          version: agentProfile.version,
          instructions: agentProfile.instructions,
          createdAt: agentProfile.createdAt,
        });
      const row = inserted[0];
      if (!row) throw new Error("agent profile insert returned no row");
      return { ...row, createdAt: iso(row.createdAt) };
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
