import { Redis } from "ioredis";
import type { Logger } from "./logger.js";

export function createRedis(url: string, logger: Logger, name = "aegis"): Redis {
  const redis = new Redis(url, {
    connectionName: name,
    maxRetriesPerRequest: 2,
    enableAutoPipelining: true,
    retryStrategy: (times) => Math.min(times * 200, 5_000),
  });
  redis.on("error", (err) => logger.warn({ err: err.message }, "redis error"));
  return redis;
}

export type { Redis };
