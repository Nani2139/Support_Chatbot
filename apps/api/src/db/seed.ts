import { and, desc, eq } from "drizzle-orm";
import { readCapabilities } from "../agent/capabilities.js";
import { hashPassword } from "../auth/password.js";
import { getDb } from "./client.js";
import { demoCustomersFor, demoOrgs, DEMO_PASSWORD, type DemoCustomer, type DemoOrder, type DemoOrg } from "./demo-catalog.js";
import { isUniqueViolation } from "./pg-error.js";
import { agentProfile, customer, customerOrder, knowledgeBase, org, orgUser } from "./schema/index.js";
import { withTenant, type TenantTransaction } from "./with-tenant.js";

export interface SeededOrder {
  id: string;
  orderNumber: string;
}

export interface SeededCustomer {
  id: string;
  email: string;
  created: boolean;
  orders: SeededOrder[];
}

export interface SeededOrg {
  id: string;
  slug: string;
  adminEmail: string;
  customers: SeededCustomer[];
}

export async function seedDemo(): Promise<SeededOrg[]> {
  const seeded: SeededOrg[] = [];
  for (const demo of demoOrgs) {
    seeded.push(await seedOrg(demo));
  }
  return seeded;
}

async function seedOrg(demo: DemoOrg): Promise<SeededOrg> {
  const orgId = await ensureOrg(demo);
  await ensureOrgUser(orgId, demo.adminEmail, "admin");
  await ensureOrgUser(orgId, demo.memberEmail, "member");
  const customers = await withTenant(orgId, async (tx) => {
    await ensureKnowledgeBase(tx, orgId, demo.knowledgeBase);
    await ensureAgentProfile(tx, orgId, demo.instructions, demo.starters);
    const stored: SeededCustomer[] = [];
    for (const demoCustomer of demo.customers) {
      stored.push(await ensureCustomer(tx, orgId, demoCustomer, true));
    }
    return stored;
  });
  return {
    id: orgId,
    slug: demo.slug,
    adminEmail: demo.adminEmail,
    customers,
  };
}

async function ensureOrg(demo: DemoOrg): Promise<string> {
  const existing = await getDb()
    .select({ id: org.id })
    .from(org)
    .where(eq(org.slug, demo.slug));
  const existingId = existing[0]?.id;
  if (existingId) return existingId;

  try {
    const inserted = await getDb()
      .insert(org)
      .values({
        slug: demo.slug,
        name: demo.name,
        widgetKey: demo.widgetKey,
        identitySecret: demo.identitySecret,
      })
      .returning({ id: org.id });
    const id = inserted[0]?.id;
    if (!id) throw new Error(`org ${demo.slug} was not stored`);
    return id;
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
    const again = await getDb().select({ id: org.id }).from(org).where(eq(org.slug, demo.slug));
    const id = again[0]?.id;
    if (!id) throw error;
    return id;
  }
}

async function ensureOrgUser(
  orgId: string,
  email: string,
  role: "admin" | "member",
): Promise<void> {
  const existing = await getDb()
    .select({ id: orgUser.id })
    .from(orgUser)
    .where(and(eq(orgUser.orgId, orgId), eq(orgUser.email, email)));
  if (existing.length > 0) return;

  const passwordHash = await hashPassword(DEMO_PASSWORD);
  try {
    await getDb().insert(orgUser).values({
      orgId,
      email,
      passwordHash,
      role,
    });
  } catch (error) {
    if (!isUniqueViolation(error)) throw error;
  }
}

async function ensureKnowledgeBase(
  tx: TenantTransaction,
  orgId: string,
  name: string,
): Promise<void> {
  const existing = await tx
    .select({ id: knowledgeBase.id })
    .from(knowledgeBase)
    .where(and(eq(knowledgeBase.orgId, orgId), eq(knowledgeBase.name, name)));
  if (existing.length > 0) return;
  await tx.insert(knowledgeBase).values({ orgId, name });
}

async function ensureAgentProfile(
  tx: TenantTransaction,
  orgId: string,
  instructions: string,
  starters: readonly string[],
): Promise<void> {
  const existing = await tx
    .select({ id: agentProfile.id })
    .from(agentProfile)
    .where(and(eq(agentProfile.orgId, orgId), eq(agentProfile.version, 1)));
  if (existing.length > 0) return;
  await tx.insert(agentProfile).values({ orgId, version: 1, instructions, starters: [...starters] });
}

export async function seedCustomers(slug: string): Promise<{
  slug: string;
  created: number;
  skipped: number;
  customers: number;
  orders: number;
}> {
  const orgs = await getDb()
    .select({ id: org.id, slug: org.slug })
    .from(org)
    .where(eq(org.slug, slug));
  const found = orgs[0];
  if (!found) throw new Error(`Organization not found: ${slug}`);

  const stored = await withTenant(found.id, async (tx) => {
    const profiles = await tx
      .select({ capabilities: agentProfile.capabilities })
      .from(agentProfile)
      .orderBy(desc(agentProfile.version))
      .limit(1);
    const includeOrders = readCapabilities(profiles[0]?.capabilities).orders;
    const people = demoCustomersFor(found.slug);
    if (people.length === 0) {
      throw new Error(`No demo customers are configured for ${found.slug}`);
    }
    const rows: SeededCustomer[] = [];
    for (const demoCustomer of people) {
      rows.push(await ensureCustomer(tx, found.id, demoCustomer, includeOrders));
    }
    return rows;
  });
  return {
    slug: found.slug,
    created: stored.filter((row) => row.created).length,
    skipped: stored.filter((row) => !row.created).length,
    customers: stored.length,
    orders: stored.reduce((count, row) => count + row.orders.length, 0),
  };
}

async function ensureCustomer(
  tx: TenantTransaction,
  orgId: string,
  demo: DemoCustomer,
  includeOrders: boolean,
): Promise<SeededCustomer> {
  const existing = await tx
    .select({ id: customer.id })
    .from(customer)
    .where(and(eq(customer.orgId, orgId), eq(customer.email, demo.email)));
  let id = existing[0]?.id;
  let created = false;
  if (!id) {
    try {
      const inserted = await tx
        .insert(customer)
        .values({
          orgId,
          email: demo.email,
          name: demo.name,
          guest: false,
        })
        .returning({ id: customer.id });
      id = inserted[0]?.id;
      created = true;
    } catch (error) {
      if (!isUniqueViolation(error)) throw error;
      const again = await tx
        .select({ id: customer.id })
        .from(customer)
        .where(and(eq(customer.orgId, orgId), eq(customer.email, demo.email)));
      id = again[0]?.id;
    }
  }
  if (!id) throw new Error(`customer ${demo.email} was not stored`);

  const orders: SeededOrder[] = [];
  if (includeOrders) {
    for (const demoOrder of demo.orders ?? []) {
      orders.push(await ensureOrder(tx, orgId, id, demoOrder));
    }
  }
  return { id, email: demo.email, created, orders };
}

async function ensureOrder(
  tx: TenantTransaction,
  orgId: string,
  customerId: string,
  demo: DemoOrder,
): Promise<SeededOrder> {
  const existing = await tx
    .select({ id: customerOrder.id })
    .from(customerOrder)
    .where(
      and(eq(customerOrder.orgId, orgId), eq(customerOrder.orderNumber, demo.orderNumber)),
    );
  const existingId = existing[0]?.id;
  if (existingId) return { id: existingId, orderNumber: demo.orderNumber };

  const inserted = await tx
    .insert(customerOrder)
    .values({
      orgId,
      customerId,
      orderNumber: demo.orderNumber,
      status: demo.status,
    })
    .returning({ id: customerOrder.id });
  const id = inserted[0]?.id;
  if (!id) throw new Error(`order ${demo.orderNumber} was not stored`);
  return { id, orderNumber: demo.orderNumber };
}
