import { z } from "zod";

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),
  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(5),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  RUN_MIGRATIONS: z
    .enum(["true", "false"])
    .default("true")
    .transform((v) => v === "true"),
  WORKER_PORT: z.coerce.number().int().positive().default(8081),
  WORKER_GROUP: z.string().default("aegis-telemetry"),
  WORKER_CONSUMER: z.string().optional(),
  WORKER_BATCH_SIZE: z.coerce.number().int().min(1).max(10_000).default(500),
  WORKER_BLOCK_MS: z.coerce.number().int().min(10).default(1000),
  WORKER_CLAIM_IDLE_MS: z.coerce.number().int().min(1000).default(60_000),
  LOG_RETENTION_DAYS: z.coerce.number().int().min(1).default(30),
});

export type WorkerConfig = z.infer<typeof schema>;

export function loadConfig(env: NodeJS.ProcessEnv = process.env): WorkerConfig {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  return parsed.data;
}
