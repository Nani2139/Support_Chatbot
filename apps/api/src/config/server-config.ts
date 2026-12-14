import { z } from "zod";

const logLevels = ["fatal", "error", "warn", "info", "debug", "trace", "silent"] as const;

const serverEnvSchema = z.object({
  HOST: z.string().min(1).default("0.0.0.0"),
  PORT: z.coerce.number().int().positive().default(3001),
  LOG_LEVEL: z.enum(logLevels).default("info"),
  CORS_ORIGIN: z.string().min(1).default("http://localhost:3000"),
  DATABASE_URL: z.string().min(1).optional(),
  REDIS_URL: z.string().min(1).optional(),
  SESSION_SECRET: z.string().min(32).optional(),
  PLATFORM_API_KEY: z.string().min(16).optional(),
  DEMO_MODE: z.boolean().default(false),
  UPLOAD_DIR: z.string().min(1).default("data/uploads"),
});

export type ServerConfig = z.infer<typeof serverEnvSchema>;

export function loadServerConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const parsed = serverEnvSchema.safeParse({
    HOST: env.HOST,
    PORT: env.PORT === undefined || env.PORT.trim() === "" ? undefined : env.PORT,
    LOG_LEVEL: env.LOG_LEVEL === undefined || env.LOG_LEVEL.trim() === "" ? undefined : env.LOG_LEVEL,
    CORS_ORIGIN: env.CORS_ORIGIN === undefined || env.CORS_ORIGIN.trim() === "" ? undefined : env.CORS_ORIGIN,
    DATABASE_URL: env.DATABASE_URL?.trim() || undefined,
    REDIS_URL: env.REDIS_URL?.trim() || undefined,
    SESSION_SECRET: env.SESSION_SECRET?.trim() || undefined,
    PLATFORM_API_KEY: env.PLATFORM_API_KEY?.trim() || undefined,
    DEMO_MODE: env.DEMO_MODE?.trim().toLowerCase() === "true",
    UPLOAD_DIR: env.UPLOAD_DIR?.trim() || undefined,
  });
  if (!parsed.success) {
    throw new Error(parsed.error.message);
  }
  return parsed.data;
}
