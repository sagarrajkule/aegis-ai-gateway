import { ModelCatalog } from "@aegis/core";
import { createPool, createVirtualKey, findKeyByHash, hashVirtualKey, migrate } from "@aegis/db";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import { ProviderRegistry } from "./providers/registry.js";
import { createRedis } from "./redis.js";
import { KeyAuthenticator } from "./services/auth.js";
import { BudgetGuard } from "./services/budget.js";
import { ResponseCache } from "./services/cache.js";
import { CircuitBreaker } from "./services/circuit-breaker.js";
import { createEmbedder } from "./services/embeddings.js";
import { Metrics } from "./services/metrics.js";
import { RateLimiter } from "./services/ratelimit.js";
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
  const redis = createRedis(config.REDIS_URL, logger, "aegis-gateway");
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

  if (config.BOOTSTRAP_VIRTUAL_KEY) {
    const secret = config.BOOTSTRAP_VIRTUAL_KEY;
    if (!/^ag-(live|test)-[A-Za-z0-9]{32}$/.test(secret)) {
      throw new Error("BOOTSTRAP_VIRTUAL_KEY must match ag-(live|test)-<32 base62 chars>");
    }
    if (!(await findKeyByHash(db, hashVirtualKey(secret)))) {
      await createVirtualKey(db, { name: "bootstrap", tenant: "default" }, secret);
      logger.info("bootstrap virtual key created");
    }
  }

  return {
    config,
    logger,
    redis,
    db,
    catalog,
    providers,
    auth: new KeyAuthenticator(db, redis, config.REDIS_COMMAND_TIMEOUT_MS),
    rateLimiter: new RateLimiter(redis),
    budget: new BudgetGuard(redis, db),
    breaker: new CircuitBreaker(redis, {
      failureThreshold: config.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
      windowSeconds: config.CIRCUIT_BREAKER_WINDOW_SECONDS,
      cooldownSeconds: config.CIRCUIT_BREAKER_COOLDOWN_SECONDS,
    }),
    cache,
    telemetry: new TelemetryPublisher(redis, logger, config.TELEMETRY_STREAM_MAXLEN),
    metrics,
  };
}

export async function closeDeps(deps: Deps): Promise<void> {
  await Promise.allSettled([deps.redis.quit(), deps.db.end()]);
}
