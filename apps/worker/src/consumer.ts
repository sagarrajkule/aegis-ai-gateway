import type { TelemetryEvent } from "@aegis/core";
import { TELEMETRY_STREAM } from "@aegis/core";
import type { Db } from "@aegis/db";
import { insertRequestLogs, touchKeys } from "@aegis/db";
import type { Redis } from "ioredis";
import type pino from "pino";

type StreamEntry = [id: string, fields: string[]];

/** Postgres SQLSTATE classes 22 (data exception) and 23 (integrity violation) will never succeed on retry. */
function isDataError(err: unknown): boolean {
  const code = (err as { code?: unknown }).code;
  return typeof code === "string" && (code.startsWith("22") || code.startsWith("23"));
}

export interface ConsumerOptions {
  group: string;
  consumer: string;
  batchSize: number;
  blockMs: number;
  claimIdleMs: number;
  stream?: string;
}

export interface ConsumerStats {
  processed: number;
  failedBatches: number;
  poison: number;
  lastBatchAt: number | null;
}

/** Parses stream entries; returns valid events plus ids of malformed (poison) entries. */
export function decodeEntries(entries: StreamEntry[]): {
  events: TelemetryEvent[];
  ids: string[];
  poison: string[];
} {
  const events: TelemetryEvent[] = [];
  const ids: string[] = [];
  const poison: string[] = [];
  for (const [id, fields] of entries) {
    const idx = fields.indexOf("e");
    try {
      const ev = JSON.parse(fields[idx + 1] ?? "") as TelemetryEvent;
      if (idx < 0 || typeof ev.id !== "string" || typeof ev.ts !== "string")
        throw new Error("invalid event");
      events.push(ev);
      ids.push(id);
    } catch {
      poison.push(id);
    }
  }
  return { events, ids, poison };
}

/**
 * At-least-once Redis Streams consumer: entries are acked only after the Postgres insert commits
 * (inserts are idempotent on event id). Entries left pending by crashed consumers are reclaimed.
 */
export class TelemetryConsumer {
  readonly stats: ConsumerStats = { processed: 0, failedBatches: 0, poison: 0, lastBatchAt: null };
  private running = false;
  private readonly stream: string;

  constructor(
    private readonly redis: Redis,
    private readonly db: Db,
    private readonly logger: pino.Logger,
    private readonly opts: ConsumerOptions,
  ) {
    this.stream = opts.stream ?? TELEMETRY_STREAM;
  }

  async ensureGroup(): Promise<void> {
    try {
      await this.redis.xgroup("CREATE", this.stream, this.opts.group, "0", "MKSTREAM");
    } catch (err) {
      if (!(err as Error).message.includes("BUSYGROUP")) throw err;
    }
  }

  /** Processes one batch. Returns the number of entries handled. */
  async processBatch(entries: StreamEntry[]): Promise<number> {
    if (!entries.length) return 0;
    const { events, ids, poison } = decodeEntries(entries);
    if (events.length) {
      try {
        await insertRequestLogs(this.db, events);
      } catch (err) {
        if (!isDataError(err)) throw err;
        // A row violates a constraint: insert one by one and drop only the offending entries.
        for (let i = events.length - 1; i >= 0; i--) {
          try {
            await insertRequestLogs(this.db, [events[i]!]);
          } catch (rowErr) {
            if (!isDataError(rowErr)) throw rowErr;
            this.logger.warn(
              { id: events[i]!.id, err: (rowErr as Error).message },
              "dropping invalid telemetry event",
            );
            poison.push(ids[i]!);
            ids.splice(i, 1);
            events.splice(i, 1);
          }
        }
      }
      const lastUsed = new Map<string, Date>();
      for (const ev of events) {
        if (!ev.keyId) continue;
        const ts = new Date(ev.ts);
        const prev = lastUsed.get(ev.keyId);
        if (!prev || ts > prev) lastUsed.set(ev.keyId, ts);
      }
      if (lastUsed.size) await touchKeys(this.db, lastUsed);
    }
    if (poison.length) {
      this.stats.poison += poison.length;
      this.logger.warn({ count: poison.length }, "dropping malformed telemetry entries");
    }
    const ack = [...ids, ...poison];
    await this.redis.xack(this.stream, this.opts.group, ...ack);
    this.stats.processed += events.length;
    this.stats.lastBatchAt = Date.now();
    return ack.length;
  }

  private async claimStale(): Promise<StreamEntry[]> {
    const res = (await this.redis.xautoclaim(
      this.stream,
      this.opts.group,
      this.opts.consumer,
      this.opts.claimIdleMs,
      "0-0",
      "COUNT",
      this.opts.batchSize,
    )) as [string, StreamEntry[], string[]?];
    return (res[1] ?? []).filter((e) => Array.isArray(e[1]));
  }

  private async readNew(): Promise<StreamEntry[]> {
    const res = (await this.redis.xreadgroup(
      "GROUP",
      this.opts.group,
      this.opts.consumer,
      "COUNT",
      this.opts.batchSize,
      "BLOCK",
      this.opts.blockMs,
      "STREAMS",
      this.stream,
      ">",
    )) as Array<[string, StreamEntry[]]> | null;
    return res?.[0]?.[1] ?? [];
  }

  async run(): Promise<void> {
    await this.ensureGroup();
    this.running = true;
    let backoff = 500;
    let lastClaim = 0;
    while (this.running) {
      try {
        let entries: StreamEntry[] = [];
        if (Date.now() - lastClaim > this.opts.claimIdleMs / 2) {
          lastClaim = Date.now();
          entries = await this.claimStale();
          if (entries.length)
            this.logger.info({ count: entries.length }, "reclaimed pending telemetry entries");
        }
        if (!entries.length) entries = await this.readNew();
        await this.processBatch(entries);
        backoff = 500;
      } catch (err) {
        if (!this.running) break;
        this.stats.failedBatches++;
        this.logger.error(
          { err: (err as Error).message, backoffMs: backoff },
          "telemetry batch failed; will retry",
        );
        await new Promise((r) => setTimeout(r, backoff));
        backoff = Math.min(backoff * 2, 30_000);
        // Force a reclaim pass so the un-acked batch is retried.
        lastClaim = 0;
        this.opts.claimIdleMs = Math.min(this.opts.claimIdleMs, 5_000);
      }
    }
  }

  stop(): void {
    this.running = false;
  }

  async lag(): Promise<number | null> {
    try {
      const groups = (await this.redis.xinfo("GROUPS", this.stream)) as Array<
        Array<string | number>
      >;
      for (const g of groups) {
        const m: Record<string, string | number> = {};
        for (let i = 0; i < g.length; i += 2) m[String(g[i])] = g[i + 1]!;
        if (m.name === this.opts.group) return Number(m.lag ?? m.pending ?? 0);
      }
    } catch {
      /* stream may not exist yet */
    }
    return null;
  }
}
