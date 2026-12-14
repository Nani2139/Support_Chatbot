import { and, eq } from "drizzle-orm";
import { hashPassword } from "../auth/password.js";
import { getDb } from "./client.js";
import { demoOrgs, DEMO_PASSWORD, type DemoCustomer, type DemoOrder, type DemoOrg } from "./demo-catalog.js";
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
    await ensureAgentProfile(tx, orgId, demo.instructions);
    const stored: SeededCustomer[] = [];
    for (const demoCustomer of demo.customers) {
      stored.push(await ensureCustomer(tx, orgId, demoCustomer));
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
): Promise<void> {
  const existing = await tx
    .select({ id: agentProfile.id })
    .from(agentProfile)
    .where(and(eq(agentProfile.orgId, orgId), eq(agentProfile.version, 1)));
  if (existing.length > 0) return;
  await tx.insert(agentProfile).values({ orgId, version: 1, instructions });
}

async function ensureCustomer(
  tx: TenantTransaction,
  orgId: string,
  demo: DemoCustomer,
): Promise<SeededCustomer> {
  const existing = await tx
    .select({ id: customer.id })
    .from(customer)
    .where(and(eq(customer.orgId, orgId), eq(customer.email, demo.email)));
  let id = existing[0]?.id;
  if (!id) {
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
  }
  if (!id) throw new Error(`customer ${demo.email} was not stored`);

  const orders: SeededOrder[] = [];
  for (const demoOrder of demo.orders) {
    orders.push(await ensureOrder(tx, orgId, id, demoOrder));
  }
  return { id, email: demo.email, orders };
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
