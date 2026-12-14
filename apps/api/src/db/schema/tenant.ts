import { sql, type SQL } from "drizzle-orm";
import { pgPolicy, type PgPolicy } from "drizzle-orm/pg-core";

/** Tenant tables. `org` and `org_user` stay outside row-level security so login can resolve a slug. */
export const TENANT_TABLES = [
  "knowledge_base",
  "document",
  "document_file",
  "document_chunk",
  "agent_profile",
  "customer",
  "order",
  "conversation",
  "message",
  "support_ticket",
  "escalation",
  "org_counter",
  "llm_usage",
] as const;

export function tenantOrgMatch(): SQL {
  return sql`org_id = nullif(current_setting('app.org_id', true), '')::uuid`;
}

export function tenantIsolationPolicy(tableName: string): PgPolicy {
  return pgPolicy(`${tableName}_tenant`, {
    for: "all",
    using: tenantOrgMatch(),
    withCheck: tenantOrgMatch(),
  });
}
