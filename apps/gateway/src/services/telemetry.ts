import type { TelemetryEvent } from "@aegis/core";
import { TELEMETRY_STREAM } from "@aegis/core";
import type { Db } from "@aegis/db";
import { insertRequestLogs } from "@aegis/db";
import type { Redis } from "ioredis";
import type { Logger } from "../logger.js";
import { withRedisDeadline } from "../redis.js";
import type { Metrics } from "./metrics.js";

/**
 * Fire-and-forget publisher: never blocks or fails the request path. Events normally go to
 * the Redis stream for the worker; when Redis is unavailable they are written straight to
 * Postgres so request logs and spend are not lost. The insert is idempotent, so an event
 * that reached the stream after a timeout is not duplicated when the worker persists it.
 */
export class TelemetryPublisher {
  constructor(
    private readonly redis: Redis,
    private readonly db: Db,
    private readonly logger: Logger,
    private readonly metrics: Metrics,
    private readonly opts: { maxLen: number; redisTimeoutMs: number },
  ) {}

  private readonly inFlight = new Set<Promise<void>>();

  publish(event: TelemetryEvent): void {
    const p = this.send(event).finally(() => this.inFlight.delete(p));
    this.inFlight.add(p);
  }

  /** Waits for in-flight events (including Postgres fallbacks) so shutdown does not lose them. */
  async flush(): Promise<void> {
    await Promise.allSettled([...this.inFlight]);
  }

  /** Resolves once the event is stored (or dropped); exposed for tests. */
  async send(event: TelemetryEvent): Promise<void> {
    try {
      await withRedisDeadline(this.redis, this.opts.redisTimeoutMs, () =>
        this.redis.xadd(
          TELEMETRY_STREAM,
          "MAXLEN",
          "~",
          String(this.opts.maxLen),
          "*",
          "e",
          JSON.stringify(event),
        ),
      );
      return;
    } catch (err) {
      this.logger.warn(
        { err: (err as Error).message, requestId: event.id },
        "telemetry stream unavailable; writing to postgres",
      );
    }
    try {
      await insertRequestLogs(this.db, [event]);
      this.metrics.telemetryFallback.inc({ outcome: "postgres" });
    } catch (err) {
      this.metrics.telemetryFallback.inc({ outcome: "dropped" });
      this.logger.error(
        { err: (err as Error).message, requestId: event.id },
        "telemetry dropped: redis and postgres unavailable",
      );
    }
  }
}
