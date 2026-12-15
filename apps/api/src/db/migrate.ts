import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { fileURLToPath } from "node:url";
import { Pool } from "pg";
import { loadLocalEnv } from "../config/load-local-env.js";

loadLocalEnv();

const APP_ROLE = "support_app";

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

function appRolePassword(): string {
  const password = process.env.APP_DB_PASSWORD?.trim() ?? "";
  if (password.length < 16 || password === APP_ROLE) {
    throw new Error("APP_DB_PASSWORD is required, must be at least 16 characters, and must not be support_app");
  }
  return password;
}

async function ensureAppRole(admin: Pool): Promise<void> {
  const password = appRolePassword();
  const existing = await admin.query("select 1 from pg_roles where rolname = $1", [APP_ROLE]);
  if ((existing.rowCount ?? 0) === 0) {
    const created = await admin.query<{ stmt: string }>(
      "select format('CREATE ROLE support_app LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE', $1::text) as stmt",
      [password],
    );
    const statement = created.rows[0]?.stmt;
    if (!statement) throw new Error("could not build CREATE ROLE for support_app");
    await admin.query(statement);
    return;
  }

  // Neon lets the owner create roles but often blocks ALTER ROLE on them.
  // Keep local Docker happy by updating the password when the host allows it.
  const formatted = await admin.query<{ stmt: string }>(
    `select format(
      'ALTER ROLE support_app WITH LOGIN PASSWORD %L NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE',
      $1::text
    ) as stmt`,
    [password],
  );
  const alter = formatted.rows[0]?.stmt;
  if (!alter) throw new Error("could not build ALTER ROLE for support_app");
  try {
    await admin.query(alter);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (!/permission denied to alter role/i.test(message)) throw error;
    console.warn(
      "could not ALTER support_app (common on Neon). Using the existing role. If DATABASE_URL fails, drop support_app in the Neon SQL editor and re-run migrate.",
    );
  }
}
