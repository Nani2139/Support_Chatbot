import { Pool } from "pg";

export interface PostgresProbe {
  check(): Promise<void>;
  close(): Promise<void>;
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
      const client = await pool.connect();
      try {
        await client.query("select 1");
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}
