import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";

const APP_ROLE = "support_app";
const DEFAULT_APP_ROLE_PASSWORD = "support_app";

const adminUrl = process.env.DATABASE_ADMIN_URL?.trim();
if (!adminUrl) {
  throw new Error("DATABASE_ADMIN_URL is not set");
}

const pool = new Pool({ connectionString: adminUrl, max: 1 });

try {
  await ensureAppRole(pool);
  const database = drizzle(pool);
  const migrationsFolder = fileURLToPath(new URL("../../drizzle", import.meta.url));
  await migrate(database, { migrationsFolder });
  console.log(`migrated role=${APP_ROLE}`);
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
} finally {
  await pool.end();
}

async function ensureAppRole(admin: Pool): Promise<void> {
  const password = process.env.APP_DB_PASSWORD?.trim() || DEFAULT_APP_ROLE_PASSWORD;
  const existing = await admin.query("select 1 from pg_roles where rolname = $1", [APP_ROLE]);
  if ((existing.rowCount ?? 0) === 0) {
    const formatted = await admin.query<{ stmt: string }>(
      "select format('CREATE ROLE support_app LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', $1::text) as stmt",
      [password],
    );
    const statement = formatted.rows[0]?.stmt;
    if (!statement) throw new Error("could not build CREATE ROLE for support_app");
    await admin.query(statement);
  }
  await admin.query(
    "ALTER ROLE support_app WITH LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE",
  );
}
