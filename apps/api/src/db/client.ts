import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import { schema } from "./schema/index.js";

let pool: Pool | undefined;
let database: NodePgDatabase<typeof schema> | undefined;

export function getPool(): Pool {
  return state().pool;
}

export function getDb(): NodePgDatabase<typeof schema> {
  return state().database;
}

export async function closeDb(): Promise<void> {
  const current = pool;
  pool = undefined;
  database = undefined;
  if (current) await current.end();
}

function state(): { pool: Pool; database: NodePgDatabase<typeof schema> } {
  if (pool && database) return { pool, database };
  const url = process.env.DATABASE_URL?.trim();
  if (!url) throw new Error("DATABASE_URL is not set");
  const nextPool = new Pool({ connectionString: url, max: 10 });
  const nextDb = drizzle(nextPool, { schema });
  pool = nextPool;
  database = nextDb;
  return { pool: nextPool, database: nextDb };
}
