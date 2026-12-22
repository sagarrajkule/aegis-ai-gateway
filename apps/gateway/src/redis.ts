import { Redis, ReplyError } from "ioredis";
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

/** Redis could not be reached in time; callers degrade instead of failing the request. */
export class RedisUnavailableError extends Error {
  constructor(reason: string) {
    super(`redis unavailable: ${reason}`);
    this.name = "RedisUnavailableError";
  }
}

const DOWN_STATES = new Set(["reconnecting", "close", "end"]);

/**
 * Runs a Redis-backed operation with a deadline. Connection failures and timeouts become
 * RedisUnavailableError; replies from a live server (e.g. ReplyError) are rethrown unchanged.
 */
export async function withRedisDeadline<T>(
  redis: Redis,
  ms: number,
  op: () => Promise<T>,
): Promise<T> {
  if (DOWN_STATES.has(redis.status)) throw new RedisUnavailableError(redis.status);
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      op(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new RedisUnavailableError(`timeout after ${ms}ms`)), ms);
      }),
    ]);
  } catch (err) {
    if (err instanceof RedisUnavailableError || err instanceof ReplyError) throw err;
    throw new RedisUnavailableError((err as Error).message);
  } finally {
    clearTimeout(timer);
  }
}

export type { Redis };
