import { ModelCatalog } from "@aegis/core";
import {
  createPool,
  createVirtualKey,
  findKeyByHash,
  hashVirtualKey,
  isRequestLogEmpty,
  migrate,
  seedDemoData,
  updateKey,
} from "@aegis/db";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { ProviderRegistry } from "./providers/registry.js";
import { createRedis, withRedisDeadline } from "./redis.js";
import { KeyAuthenticator } from "./services/auth.js";
import { BudgetGuard } from "./services/budget.js";
import { ResponseCache } from "./services/cache.js";
import { CircuitBreaker } from "./services/circuit-breaker.js";
import { createEmbedder } from "./services/embeddings.js";
import { Metrics } from "./services/metrics.js";
import { RateLimiter } from "./services/ratelimit.js";
import { SandboxGuard, isSandboxKey } from "./services/sandbox.js";
import { NerDetector } from "./services/ner.js";
import { TelemetryPublisher } from "./services/telemetry.js";
import type { Deps } from "./types.js";

export async function buildDeps(
  config: Config,
  logger: Logger,
  metrics = new Metrics(),
): Promise<Deps> {
  const db = createPool(config.DATABASE_URL, {
    max: config.DATABASE_POOL_MAX,
    applicationName: "aegis-gateway",
  });
  if (config.RUN_MIGRATIONS) {
    const applied = await migrate(db);
    if (applied.length) logger.info({ applied }, "database migrations applied");
  }
  if (config.SEED_DEMO_DATA && (await isRequestLogEmpty(db))) {
    const seeded = await seedDemoData(db);
    if (seeded.seeded) logger.info(seeded, "demo data seeded");
  }
  const redis = createRedis(config.REDIS_URL, logger, "aegis-gateway");
  const auth = new KeyAuthenticator(db, redis, config.REDIS_COMMAND_TIMEOUT_MS);
  const providers = ProviderRegistry.fromConfig(config);
  const catalog = ModelCatalog.fromJson(config.MODEL_CATALOG_JSON);
  const cache = new ResponseCache(
    redis,
    logger,
    {
      ttlSeconds: config.CACHE_TTL_SECONDS,
      semanticEnabled: config.CACHE_ENABLED && config.SEMANTIC_CACHE_ENABLED,
      threshold: config.SEMANTIC_CACHE_THRESHOLD,
      redisTimeoutMs: config.REDIS_COMMAND_TIMEOUT_MS,
    },
    createEmbedder(
      config.SEMANTIC_CACHE_EMBEDDINGS,
      providers,
      config.SEMANTIC_CACHE_EMBEDDING_MODEL,
    ),
  );
  await cache.init();

  const keyFormat = /^ag-(live|test)-[A-Za-z0-9]{32}$/;
  if (config.BOOTSTRAP_VIRTUAL_KEY) {
    const secret = config.BOOTSTRAP_VIRTUAL_KEY;
    if (!keyFormat.test(secret)) {
      throw new Error("BOOTSTRAP_VIRTUAL_KEY must match ag-(live|test)-<32 base62 chars>");
    }
    if (!(await findKeyByHash(db, hashVirtualKey(secret)))) {
      await createVirtualKey(db, { name: "bootstrap", tenant: "default" }, secret);
      logger.info("bootstrap virtual key created");
    }
  }
  if (config.SANDBOX_VIRTUAL_KEY) {
    const secret = config.SANDBOX_VIRTUAL_KEY;
    if (!keyFormat.test(secret)) {
      throw new Error("SANDBOX_VIRTUAL_KEY must match ag-(live|test)-<32 base62 chars>");
    }
    const existing = await findKeyByHash(db, hashVirtualKey(secret));
    if (!existing) {
      await createVirtualKey(
        db,
        {
          name: "public-sandbox",
          tenant: "sandbox",
          rpmLimit: config.SANDBOX_RPM_LIMIT,
          monthlyBudgetUsd: config.SANDBOX_MONTHLY_BUDGET_USD,
          metadata: { sandbox: true },
        },
        secret,
      );
      logger.info("public sandbox key created");
    } else if (!isSandboxKey(existing)) {
      throw new Error("SANDBOX_VIRTUAL_KEY belongs to an existing non-sandbox key; use a new key");
    } else if (
      existing.rpmLimit !== config.SANDBOX_RPM_LIMIT ||
      existing.monthlyBudgetUsd !== config.SANDBOX_MONTHLY_BUDGET_USD
    ) {
      // Keep the stored key in step with the configured caps across restarts.
      await updateKey(db, existing.id, {
        rpmLimit: config.SANDBOX_RPM_LIMIT,
        monthlyBudgetUsd: config.SANDBOX_MONTHLY_BUDGET_USD,
      });
      await withRedisDeadline(redis, config.REDIS_COMMAND_TIMEOUT_MS, () =>
        auth.invalidate(hashVirtualKey(secret)),
      ).catch(() => undefined);
      logger.info("public sandbox key limits updated from configuration");
    }
  }

  return {
    config,
    logger,
    redis,
    db,
    catalog,
    providers,
    auth,
    rateLimiter: new RateLimiter(redis),
    sandbox: new SandboxGuard(redis, {
      requestsPerHour: config.SANDBOX_REQUESTS_PER_HOUR,
      maxTokens: config.SANDBOX_MAX_TOKENS,
      maxInputTokens: config.SANDBOX_MAX_INPUT_TOKENS,
      models: config.sandboxModels,
      redisTimeoutMs: config.REDIS_COMMAND_TIMEOUT_MS,
    }),
    budget: new BudgetGuard(redis, db),
    breaker: new CircuitBreaker(redis, {
      failureThreshold: config.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
      windowSeconds: config.CIRCUIT_BREAKER_WINDOW_SECONDS,
      cooldownSeconds: config.CIRCUIT_BREAKER_COOLDOWN_SECONDS,
    }),
    cache,
    telemetry: new TelemetryPublisher(redis, db, logger, metrics, {
      maxLen: config.TELEMETRY_STREAM_MAXLEN,
      redisTimeoutMs: config.REDIS_COMMAND_TIMEOUT_MS,
    }),
    metrics,
    ner: config.PII_NER_URL
      ? new NerDetector(config.PII_NER_URL, {
          timeoutMs: config.PII_NER_TIMEOUT_MS,
          minScore: config.PII_NER_MIN_SCORE,
          language: config.PII_NER_LANGUAGE,
          types: config.piiEntityTypes,
        })
      : null,
  };
}

export async function closeDeps(deps: Deps): Promise<void> {
  await deps.telemetry.flush();
  await Promise.allSettled([deps.redis.quit(), deps.db.end()]);
}
