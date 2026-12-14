import { Redis } from "ioredis";

export interface RedisProbe {
  check(): Promise<void>;
  close(): Promise<void>;
}

export function createRedisProbe(redisUrl: string | undefined): RedisProbe {
  if (!redisUrl) {
    return {
      async check() {
        throw new Error("REDIS_URL is not set");
      },
      async close() {},
    };
  }

  const client = new Redis(redisUrl, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2_000,
    lazyConnect: true,
  });

  return {
    async check() {
      if (client.status === "wait" || client.status === "end") {
        await client.connect();
      }
      const reply = await client.ping();
      if (reply !== "PONG") {
        throw new Error("Redis ping failed");
      }
    },
    async close() {
      if (client.status === "wait" || client.status === "end") return;
      await client.quit();
    },
  };
}
