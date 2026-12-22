import type { ModelCatalog } from "@aegis/core";
import type { Db, VirtualKey } from "@aegis/db";
import type { Redis } from "ioredis";
import type { Config } from "./config.js";
import type { Logger } from "./logger.js";
import type { ProviderRegistry } from "./providers/registry.js";
import type { KeyAuthenticator } from "./services/auth.js";
import type { BudgetGuard } from "./services/budget.js";
import type { ResponseCache } from "./services/cache.js";
import type { CircuitBreaker } from "./services/circuit-breaker.js";
import type { Metrics } from "./services/metrics.js";
import type { NerDetector } from "./services/ner.js";
import type { RateLimiter } from "./services/ratelimit.js";
import type { SandboxGuard } from "./services/sandbox.js";
import type { TelemetryPublisher } from "./services/telemetry.js";

export interface Deps {
  config: Config;
  logger: Logger;
  redis: Redis;
  db: Db;
  catalog: ModelCatalog;
  providers: ProviderRegistry;
  auth: KeyAuthenticator;
  rateLimiter: RateLimiter;
  sandbox: SandboxGuard;
  budget: BudgetGuard;
  breaker: CircuitBreaker;
  cache: ResponseCache;
  telemetry: TelemetryPublisher;
  ner: NerDetector | null;
  metrics: Metrics;
}

export interface AppEnv {
  Variables: {
    requestId: string;
    startedAt: number;
    key: VirtualKey;
  };
}
