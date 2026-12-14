import { randomUUID } from "node:crypto";
import { Redis } from "ioredis";
import { HttpError } from "../http/http-error.js";

const LOCK_MS = 50_000;
const RELEASE = `
if redis.call("get", KEYS[1]) == ARGV[1] then
  return redis.call("del", KEYS[1])
else
  return 0
end
`;

let redis: Redis | undefined;

export async function withConversationLock<T>(
  redisUrl: string,
  conversationId: string,
  fn: () => Promise<T>,
): Promise<T> {
  const client = getRedis(redisUrl);
  const key = `conversation-lock:${conversationId}`;
  const token = randomUUID();
  const acquired = await client.set(key, token, "PX", LOCK_MS, "NX");
  if (acquired !== "OK") throw new HttpError(409, "Conversation is busy");
  try {
    return await fn();
  } finally {
    await client.eval(RELEASE, 1, key, token);
  }
}

export async function closeConversationLock(): Promise<void> {
  const current = redis;
  redis = undefined;
  if (current) await current.quit();
}

function getRedis(url: string): Redis {
  redis ??= new Redis(url, {
    maxRetriesPerRequest: 1,
    connectTimeout: 2000,
    lazyConnect: false,
  });
  return redis;
}
