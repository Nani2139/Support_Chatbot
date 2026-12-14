import { sql } from "drizzle-orm";
import { check, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { createdAtColumn, idColumn } from "./columns.js";

export const org = pgTable(
  "org",
  {
    id: idColumn(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    widgetKey: text("widget_key").notNull(),
    identitySecret: text("identity_secret").notNull(),
    createdAt: createdAtColumn(),
  },
  (table) => [
    uniqueIndex("org_slug").on(table.slug),
    uniqueIndex("org_widget_key").on(table.widgetKey),
  ],
);

export function orgIdColumn() {
  return uuid("org_id")
    .notNull()
    .references(() => org.id, { onDelete: "cascade" });
}

export const orgUser = pgTable(
  "org_user",
  {
    id: idColumn(),
    orgId: uuid("org_id")
      .notNull()
      .references(() => org.id, { onDelete: "cascade" }),
    email: text("email").notNull(),
    passwordHash: text("password_hash").notNull(),
    role: text("role").notNull(),
    createdAt: createdAtColumn(),
  },
  (table) => [
    uniqueIndex("org_user_org_email").on(table.orgId, table.email),
    check("org_user_role", sql`${table.role} in ('admin', 'member')`),
  ],
);
