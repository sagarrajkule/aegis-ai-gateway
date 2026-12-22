import type { TelemetryEvent } from "@aegis/core";
import { TELEMETRY_STREAM } from "@aegis/core";
import type { Redis } from "ioredis";
import type { Logger } from "../logger.js";

/** Fire-and-forget publisher: never blocks or fails the request path. */
export class TelemetryPublisher {
  constructor(
    private readonly redis: Redis,
    private readonly logger: Logger,
    private readonly maxLen: number,
  ) {}

  publish(event: TelemetryEvent): void {
    this.redis
      .xadd(TELEMETRY_STREAM, "MAXLEN", "~", String(this.maxLen), "*", "e", JSON.stringify(event))
      .catch((err: Error) =>
        this.logger.warn({ err: err.message, requestId: event.id }, "telemetry publish failed"),
      );
  }
}
