import { eq } from "drizzle-orm";
import { loadLocalEnv } from "../config/load-local-env.js";
import { closeDb, getPool } from "./client.js";

loadLocalEnv();
import { demoOrgs } from "./demo-catalog.js";
import { isRlsViolation } from "./pg-error.js";
import { agentProfile, customer, customerOrder } from "./schema/index.js";
import { TENANT_TABLES } from "./schema/tenant.js";
import { seedDemo, type SeededOrg } from "./seed.js";
import { withTenant } from "./with-tenant.js";

try {
  await verifyTenantIsolation();
  console.log("verify: PASS");
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await closeDb();
}

async function verifyTenantIsolation(): Promise<void> {
  await assertAppRole();
  await assertRlsFlags();
  const seeded = await seedDemo();
  const shop = requiredOrg(seeded, "shopsetu");
  const swadesh = requiredOrg(seeded, "swadesh-threads");
  await assertOwnRows(shop);
  await assertOwnRows(swadesh);
  await assertPoliciesDiffer(shop, swadesh);
  await assertHidden(shop, swadesh);
  await assertHidden(swadesh, shop);
  await assertNoTenantContext();
  await assertCrossOrgInsertRejected(shop, swadesh);
}

async function assertAppRole(): Promise<void> {
  const result = await getPool().query<{
    current_user: string;
    rolsuper: boolean;
    rolbypassrls: boolean;
  }>("select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user");
  const role = result.rows[0];
  if (!role) throw new Error("current role was not found");
  console.log(
    `role: ${role.current_user} superuser=${role.rolsuper} bypassrls=${role.rolbypassrls}`,
  );
  if (role.rolsuper || role.rolbypassrls) {
    throw new Error("DATABASE_URL must be the support_app role, which has no bypassrls");
  }
}

async function assertRlsFlags(): Promise<void> {
  const result = await getPool().query<{
    relname: string;
    relrowsecurity: boolean;
    relforcerowsecurity: boolean;
    owner: string;
  }>(
    `select c.relname, c.relrowsecurity, c.relforcerowsecurity, r.rolname as owner
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     join pg_roles r on r.oid = c.relowner
     where n.nspname = 'public' and c.relname = any($1::text[])`,
    [[...TENANT_TABLES]],
  );
  const byName = new Map(result.rows.map((row) => [row.relname, row]));
  for (const table of TENANT_TABLES) {
    const row = byName.get(table);
    if (!row?.relrowsecurity || !row.relforcerowsecurity) {
      throw new Error(`${table} does not have row-level security enabled and forced`);
    }
    if (row.owner === "support_app") {
      throw new Error(`${table} is owned by support_app`);
    }
  }

  const identity = await getPool().query<{ relname: string; relrowsecurity: boolean }>(
    `select c.relname, c.relrowsecurity
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public' and c.relname in ('org', 'org_user')`,
  );
  for (const name of ["org", "org_user"] as const) {
    const row = identity.rows.find((item) => item.relname === name);
    if (!row) throw new Error(`${name} is missing`);
    if (row.relrowsecurity) throw new Error(`${name} should not use row-level security`);
  }
  console.log(`rls: forced on ${TENANT_TABLES.length} tenant tables`);
}

async function assertOwnRows(org: SeededOrg): Promise<void> {
  const rows = await withTenant(org.id, (tx) =>
    tx.select({ id: customer.id }).from(customer),
  );
  const visible = new Set(rows.map((row) => row.id));
  for (const seeded of org.customers) {
    if (!visible.has(seeded.id)) {
      throw new Error(`${org.slug} cannot see seeded customer ${seeded.email}`);
    }
  }
  console.log(`${org.slug} customers: ${org.customers.length} seeded visible`);
}

async function assertPoliciesDiffer(shop: SeededOrg, swadesh: SeededOrg): Promise<void> {
  const shopText = await profileText(shop.id);
  const swadeshText = await profileText(swadesh.id);
  if (shopText === swadeshText) {
    throw new Error("demo orgs share the same agent instructions");
  }
  if (!shopText.includes("7 days") || !swadeshText.includes("15 days")) {
    throw new Error("demo return policies were not stored");
  }
  console.log("policies: shopsetu and swadesh-threads differ");
}

async function profileText(orgId: string): Promise<string> {
  const rows = await withTenant(orgId, (tx) =>
    tx
      .select({ instructions: agentProfile.instructions })
      .from(agentProfile)
      .where(eq(agentProfile.version, 1)),
  );
  const text = rows[0]?.instructions;
  if (!text) throw new Error("agent profile version 1 is missing");
  return text;
}

async function assertHidden(reader: SeededOrg, other: SeededOrg): Promise<void> {
  const orderId = other.customers[0]?.orders[0]?.id;
  const customerId = other.customers[0]?.id;
  if (!orderId || !customerId) throw new Error(`${other.slug} has no seeded order`);

  const orders = await withTenant(reader.id, (tx) =>
    tx.select({ id: customerOrder.id }).from(customerOrder).where(eq(customerOrder.id, orderId)),
  );
  const customers = await withTenant(reader.id, (tx) =>
    tx.select({ id: customer.id }).from(customer).where(eq(customer.id, customerId)),
  );
  console.log(
    `cross-org read ${reader.slug} -> ${other.slug}: orders=${orders.length} customers=${customers.length}`,
  );
  if (orders.length !== 0 || customers.length !== 0) {
    throw new Error(`${reader.slug} can read ${other.slug}`);
  }
}

async function assertNoTenantContext(): Promise<void> {
  const setting = await getPool().query<{ org_id: string | null }>(
    "select current_setting('app.org_id', true) as org_id",
  );
  const orgId = setting.rows[0]?.org_id ?? "";
  const rows = await getPool().query("select id from customer");
  const shown = orgId === "" ? "empty" : orgId;
  console.log(`no tenant context: setting=${shown} customers=${rows.rowCount ?? 0}`);
  if (orgId !== "") {
    throw new Error("app.org_id leaked outside a tenant transaction");
  }
  if ((rows.rowCount ?? 0) !== 0) {
    throw new Error("a query without app.org_id returned customer rows");
  }
}

async function assertCrossOrgInsertRejected(shop: SeededOrg, swadesh: SeededOrg): Promise<void> {
  const marker = "cross-org-insert";
  try {
    await withTenant(shop.id, (tx) =>
      tx.insert(customer).values({
        orgId: swadesh.id,
        name: marker,
        guest: true,
      }),
    );
    throw new Error("cross-org insert was allowed");
  } catch (error) {
    if (error instanceof Error && error.message === "cross-org insert was allowed") throw error;
    if (!isRlsViolation(error)) throw error;
  }
  const leaked = await withTenant(swadesh.id, (tx) =>
    tx.select({ id: customer.id }).from(customer).where(eq(customer.name, marker)),
  );
  if (leaked.length !== 0) throw new Error("cross-org insert persisted");
  console.log("cross-org insert: rejected");
}

function requiredOrg(seeded: SeededOrg[], slug: string): SeededOrg {
  const found = seeded.find((org) => org.slug === slug);
  const expected = demoOrgs.find((org) => org.slug === slug);
  if (!found || !expected) throw new Error(`missing demo org ${slug}`);
  if (found.customers.length !== expected.customers.length) {
    throw new Error(`${slug} seeded ${found.customers.length} customers`);
  }
  return found;
}
