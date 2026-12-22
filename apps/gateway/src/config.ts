import { CACHE_CONTROLS, PII_MODES, PII_TYPES, ROUTING_POLICIES, type PiiType } from "@aegis/core";
import { z } from "zod";

const bool = z
  .enum(["true", "false", "1", "0", "yes", "no", ""])
  .optional()
  .transform((v) => (v === undefined || v === "" ? undefined : ["true", "1", "yes"].includes(v)));

// Unset uses the default; an empty value means off.
const flag = (fallback: "true" | "false") => bool.prefault(fallback).transform((v) => v ?? false);

const optionalString = z
  .string()
  .optional()
  .transform((v) => (v && v.trim() ? v.trim() : undefined));

const schema = z.object({
  NODE_ENV: z.enum(["development", "test", "production"]).default("development"),
  PORT: z.coerce.number().int().positive().default(8080),
  HOST: z.string().default("0.0.0.0"),
  LOG_LEVEL: z.enum(["trace", "debug", "info", "warn", "error", "fatal", "silent"]).default("info"),

  DATABASE_URL: z.string().url(),
  DATABASE_POOL_MAX: z.coerce.number().int().positive().default(10),
  REDIS_URL: z.string().default("redis://localhost:6379"),
  // Per-operation deadline on the request path; on timeout the gateway fails open (see README).
  REDIS_COMMAND_TIMEOUT_MS: z.coerce.number().int().positive().default(200),
  RUN_MIGRATIONS: flag("true"),

  ADMIN_API_KEY: z.string().min(16, "ADMIN_API_KEY must be at least 16 characters"),
  METRICS_TOKEN: optionalString,
  CORS_ORIGINS: z.string().default("*"),
  MAX_REQUEST_BODY_BYTES: z.coerce
    .number()
    .int()
    .positive()
    .default(4 * 1024 * 1024),

  OPENAI_API_KEY: optionalString,
  OPENAI_BASE_URL: z.string().url().default("https://api.openai.com/v1"),
  OPENAI_ORGANIZATION: optionalString,
  ANTHROPIC_API_KEY: optionalString,
  ANTHROPIC_BASE_URL: z.string().url().default("https://api.anthropic.com/v1"),
  GEMINI_API_KEY: optionalString,
  GEMINI_BASE_URL: z.string().url().default("https://generativelanguage.googleapis.com/v1beta"),
  ENABLE_MOCK_PROVIDER: bool,
  MOCK_LATENCY_MS: z.coerce.number().int().min(0).default(40),
  MODEL_CATALOG_JSON: optionalString,

  UPSTREAM_TIMEOUT_MS: z.coerce.number().int().positive().default(120_000),
  MAX_FAILOVER_ATTEMPTS: z.coerce.number().int().min(1).max(10).default(3),
  /** Output tokens reserved (and enforced as max_completion_tokens) for budgeted requests without max_tokens. */
  BUDGET_RESERVE_OUTPUT_TOKENS: z.coerce.number().int().positive().default(4096),

  DEFAULT_ROUTING_POLICY: z.enum(ROUTING_POLICIES).default("passthrough"),
  DEFAULT_PII_MODE: z.enum(PII_MODES).default("redact-and-restore"),
  DEFAULT_CACHE_CONTROL: z.enum(CACHE_CONTROLS).default("default"),
  PII_ENTITY_TYPES: optionalString,
  /** Presidio Analyzer-compatible endpoint for model-based PERSON/LOCATION detection (off when unset). */
  PII_NER_URL: optionalString,
  PII_NER_TIMEOUT_MS: z.coerce.number().int().positive().default(500),
  PII_NER_MIN_SCORE: z.coerce.number().min(0).max(1).default(0.7),
  PII_NER_LANGUAGE: z.string().default("en"),
  /** Refuse requests (503) when the detector fails, instead of falling back to regex-only redaction. */
  PII_NER_FAIL_CLOSED: flag("false"),

  CACHE_ENABLED: flag("true"),
  CACHE_TTL_SECONDS: z.coerce.number().int().positive().default(3600),
  SEMANTIC_CACHE_ENABLED: flag("true"),
  SEMANTIC_CACHE_THRESHOLD: z.coerce.number().min(0.5).max(1).default(0.94),
  SEMANTIC_CACHE_EMBEDDINGS: z.enum(["local", "openai", "gemini"]).default("local"),
  SEMANTIC_CACHE_EMBEDDING_MODEL: optionalString,

  CIRCUIT_BREAKER_FAILURE_THRESHOLD: z.coerce.number().int().positive().default(5),
  CIRCUIT_BREAKER_WINDOW_SECONDS: z.coerce.number().int().positive().default(30),
  CIRCUIT_BREAKER_COOLDOWN_SECONDS: z.coerce.number().int().positive().default(30),

  TELEMETRY_STREAM_MAXLEN: z.coerce.number().int().positive().default(1_000_000),

  BOOTSTRAP_VIRTUAL_KEY: optionalString,
  SEED_DEMO_DATA: flag("false"),

  // Public sandbox: a key created on boot and held server-side by the dashboard's /sandbox page.
  SANDBOX_VIRTUAL_KEY: optionalString,
  SANDBOX_REQUESTS_PER_HOUR: z.coerce.number().int().positive().default(10),
  SANDBOX_MAX_TOKENS: z.coerce.number().int().positive().default(300),
  SANDBOX_MAX_INPUT_TOKENS: z.coerce.number().int().positive().default(1000),
  SANDBOX_MODELS: z
    .string()
    .default(
      "gpt-4o-mini,gemini-2.5-flash,claude-3-5-haiku,gpt-4.1-mini,gemini-2.0-flash,mock-fast,mock-frontier",
    ),
  SANDBOX_RPM_LIMIT: z.coerce.number().int().positive().default(60),
  SANDBOX_MONTHLY_BUDGET_USD: z.coerce.number().nonnegative().default(5),
});

export type Config = z.infer<typeof schema> & {
  ENABLE_MOCK_PROVIDER: boolean;
  SEED_DEMO_DATA: boolean;
  sandboxModels: string[];
  piiEntityTypes: ReadonlySet<PiiType> | undefined;
  corsOrigins: string[] | "*";
};

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.safeParse(env);
  if (!parsed.success) {
    const issues = parsed.error.issues
      .map((i) => `  - ${i.path.join(".")}: ${i.message}`)
      .join("\n");
    throw new Error(`Invalid configuration:\n${issues}`);
  }
  const c = parsed.data;
  const noRealProvider = !c.OPENAI_API_KEY && !c.ANTHROPIC_API_KEY && !c.GEMINI_API_KEY;
  let piiEntityTypes: Set<PiiType> | undefined;
  if (c.PII_ENTITY_TYPES) {
    const requested = c.PII_ENTITY_TYPES.split(",").map((s) => s.trim().toUpperCase());
    const unknown = requested.filter((t) => !(PII_TYPES as readonly string[]).includes(t));
    if (unknown.length)
      throw new Error(`Invalid configuration: unknown PII_ENTITY_TYPES ${unknown.join(", ")}`);
    piiEntityTypes = new Set(requested as PiiType[]);
  }
  const origins = c.CORS_ORIGINS.trim();
  return {
    ...c,
    // The mock provider is opt-in, except in non-production setups with no real provider configured.
    ENABLE_MOCK_PROVIDER: c.ENABLE_MOCK_PROVIDER ?? (noRealProvider && c.NODE_ENV !== "production"),
    piiEntityTypes,
    sandboxModels: c.SANDBOX_MODELS.split(",")
      .map((s) => s.trim())
      .filter(Boolean),
    corsOrigins:
      origins === "*"
        ? "*"
        : origins
            .split(",")
            .map((s) => s.trim())
            .filter(Boolean),
  };
}
