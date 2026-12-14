import { sql } from "drizzle-orm";
import { boolean, check, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAtColumn, idColumn } from "./columns.js";
import { orgIdColumn } from "./identity.js";
import { tenantIsolationPolicy } from "./tenant.js";

export const customer = pgTable(
  "customer",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    email: text("email"),
    name: text("name").notNull(),
    guest: boolean("guest").notNull().default(false),
    createdAt: createdAtColumn(),
  },
  (table) => [
    uniqueIndex("customer_org_email")
      .on(table.orgId, table.email)
      .where(sql`${table.email} is not null`),
    tenantIsolationPolicy("customer"),
  ],
).enableRLS();

export const customerOrder = pgTable(
  "order",
  {
    id: idColumn(),
    orgId: orgIdColumn(),
    customerId: uuid("customer_id")
      .notNull()
      .references(() => customer.id, { onDelete: "cascade" }),
    orderNumber: text("order_number").notNull(),
    status: text("status").notNull(),
    createdAt: createdAtColumn(),
  },
  (table) => [
    uniqueIndex("order_org_number").on(table.orgId, table.orderNumber),
    check(
      "order_status",
      sql`${table.status} in ('placed', 'processing', 'shipped', 'delivered', 'cancelled', 'returned')`,
    ),
    tenantIsolationPolicy("order"),
  ],
).enableRLS();
