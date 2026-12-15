import { sql } from "drizzle-orm";
import { check, jsonb, pgTable, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";

export interface StoredAppearance {
  mainColor: string;
  highlightColor: string;
  theme: "light" | "dark";
  logoDataUrl: string | null;
}
import { createdAtColumn, idColumn } from "./columns.js";

export const org = pgTable(
  "org",
  {
    id: idColumn(),
    slug: text("slug").notNull(),
    name: text("name").notNull(),
    widgetKey: text("widget_key").notNull(),
    identitySecret: text("identity_secret").notNull(),
    appearance: jsonb("appearance").$type<StoredAppearance>(),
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
