import { Pool } from "pg";

const TENANT_TABLES = [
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
];

export interface PostgresProbe {
  check(): Promise<void>;
  close(): Promise<void>;
}

/** Rejects superusers, BYPASSRLS, and the table owner. Neon’s default owner bypasses row-level security unless FORCE is set; this app still refuses that login. */
export async function assertDatabaseRole(databaseUrl: string): Promise<void> {
  const pool = new Pool({ connectionString: databaseUrl, max: 1, connectionTimeoutMillis: 2_000 });
  try {
    await assertRoleOn(pool);
  } finally {
    await pool.end();
  }
}

async function assertRoleOn(pool: Pool): Promise<void> {
  const role = await pool.query<{ current_user: string; rolsuper: boolean; rolbypassrls: boolean }>(
    "select current_user, rolsuper, rolbypassrls from pg_roles where rolname = current_user",
  );
  const current = role.rows[0];
  if (!current || current.rolsuper || current.rolbypassrls) {
    throw new Error(
      `DATABASE_URL role ${current?.current_user ?? "unknown"} can bypass row-level security. Use support_app (NOSUPERUSER NOBYPASSRLS).`,
    );
  }
  const owned = await pool.query<{ relname: string }>(
    `select c.relname
     from pg_class c
     join pg_namespace n on n.oid = c.relnamespace
     where n.nspname = 'public'
       and c.relname = any($1::text[])
       and c.relowner = (select oid from pg_roles where rolname = current_user)`,
    [TENANT_TABLES],
  );
  const table = owned.rows[0]?.relname;
  if (table) {
    throw new Error(
      `DATABASE_URL role ${current.current_user} owns ${table}. On Neon the project owner bypasses row-level security. Use support_app, which does not own tenant tables.`,
    );
  }
}

export function createPostgresProbe(databaseUrl: string | undefined): PostgresProbe {
  if (!databaseUrl) {
    return {
      async check() {
        throw new Error("DATABASE_URL is not set");
      },
      async close() {},
    };
  }

  const pool = new Pool({
    connectionString: databaseUrl,
    max: 4,
    connectionTimeoutMillis: 2_000,
  });

  return {
    async check() {
      await assertRoleOn(pool);
    },
    close: () => pool.end(),
  };
}
