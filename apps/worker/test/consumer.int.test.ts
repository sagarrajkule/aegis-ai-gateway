import { randomUUID } from "node:crypto";
import type { TelemetryEvent } from "@aegis/core";
import { createPool, createVirtualKey, getKey, migrate, type Db } from "@aegis/db";
import { Redis } from "ioredis";
import pino from "pino";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { TelemetryConsumer, type ConsumerOptions } from "../src/consumer.js";

const tenant = `w-${randomUUID().slice(0, 8)}`;
const logger = pino({ level: "silent" });
let db: Db;
let redis: Redis;
const streams: string[] = [];

function event(over: Partial<TelemetryEvent> = {}): TelemetryEvent {
  return {
    id: randomUUID(),
    ts: new Date().toISOString(),
    keyId: null,
    tenant,
    endpoint: "chat.completions",
    requestedModel: "m",
    routedModel: "m",
    provider: "openai",
    routingPolicy: null,
    complexity: null,
    stream: false,
    status: "success",
    httpStatus: 200,
    errorCode: null,
    cache: "miss",
    latencyMs: 10,
    upstreamLatencyMs: 5,
    ttfbMs: null,
    overheadMs: 1,
    promptTokens: 1,
    completionTokens: 1,
    costUsd: 0,
    costSavedUsd: 0,
    piiMode: "off",
    piiCount: 0,
    piiTypes: {},
    failovers: 0,
    attempts: [],
    ...over,
  };
}

function options(over: Partial<ConsumerOptions> = {}): ConsumerOptions {
  const stream = `aegis:test:telemetry:${randomUUID()}`;
  streams.push(stream);
  return {
    group: "g",
    consumer: "c1",
    batchSize: 50,
    blockMs: 50,
    claimIdleMs: 60_000,
    stream,
    ...over,
  };
}

const publish = (stream: string, ...events: TelemetryEvent[]) =>
  Promise.all(events.map((e) => redis.xadd(stream, "*", "e", JSON.stringify(e))));

const rowCount = async (ids: string[]) =>
  (await db.query("SELECT count(*)::int AS n FROM request_logs WHERE id = ANY($1)", [ids])).rows[0]
    .n as number;

async function runUntil(consumer: TelemetryConsumer, done: () => boolean | Promise<boolean>) {
  const loop = consumer.run();
  const deadline = Date.now() + 8_000;
  while (!(await done()) && Date.now() < deadline) await new Promise((r) => setTimeout(r, 25));
  consumer.stop();
  await loop;
}

beforeAll(async () => {
  db = createPool(process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis", {
    max: 2,
  });
  await migrate(db);
  redis = new Redis(process.env.REDIS_URL ?? "redis://localhost:6379", { maxRetriesPerRequest: 1 });
});

afterAll(async () => {
  if (streams.length) await redis.del(...streams);
  await db.query("DELETE FROM request_logs WHERE tenant = $1", [tenant]);
  await db.query("DELETE FROM virtual_keys WHERE tenant = $1", [tenant]);
  redis.disconnect();
  await db.end();
});

describe("TelemetryConsumer", () => {
  it("persists events, acks them, drops poison entries and touches keys", async () => {
    const { key } = await createVirtualKey(db, { name: "worker-test", tenant });
    const opts = options();
    const consumer = new TelemetryConsumer(redis, db, logger, opts);
    const events = [event({ keyId: key.id }), event(), event()];
    await consumer.ensureGroup();
    await consumer.ensureGroup(); // BUSYGROUP is tolerated
    await publish(opts.stream!, ...events);
    await redis.xadd(opts.stream!, "*", "e", "{not json");

    await runUntil(consumer, () => consumer.stats.processed >= 3 && consumer.stats.poison >= 1);

    expect(await rowCount(events.map((e) => e.id))).toBe(3);
    expect(consumer.stats).toMatchObject({ processed: 3, poison: 1, failedBatches: 0 });
    const [pending] = (await redis.xpending(opts.stream!, "g")) as [number];
    expect(pending).toBe(0);
    expect(await consumer.lag()).toBe(0);
    expect((await getKey(db, key.id))!.lastUsedAt).not.toBeNull();
  });

  it("reclaims entries left pending by a crashed consumer", async () => {
    const opts = options({ claimIdleMs: 50 });
    const crashed = new TelemetryConsumer(redis, db, logger, { ...opts, consumer: "crashed" });
    await crashed.ensureGroup();
    const events = [event(), event()];
    await publish(opts.stream!, ...events);
    // Delivered to "crashed" but never acked.
    await redis.xreadgroup("GROUP", "g", "crashed", "COUNT", 10, "STREAMS", opts.stream!, ">");
    await new Promise((r) => setTimeout(r, 100));

    const consumer = new TelemetryConsumer(redis, db, logger, opts);
    await runUntil(consumer, () => consumer.stats.processed >= 2);
    expect(await rowCount(events.map((e) => e.id))).toBe(2);
  });

  it("retries a batch after a transient database failure", async () => {
    const opts = options({ claimIdleMs: 50 });
    const flaky = {
      query: vi
        .fn()
        .mockRejectedValueOnce(new Error("connection reset"))
        .mockImplementation((text: string, values: unknown[]) => db.query(text, values)),
    } as unknown as Db;
    const consumer = new TelemetryConsumer(redis, flaky, logger, opts);
    const ev = event();
    await consumer.ensureGroup();
    await publish(opts.stream!, ev);

    await runUntil(consumer, () => consumer.stats.processed >= 1);
    expect(consumer.stats.failedBatches).toBe(1);
    expect(await rowCount([ev.id])).toBe(1);
  });

  it("drops only the rows Postgres rejects as invalid", async () => {
    const opts = options();
    const consumer = new TelemetryConsumer(redis, db, logger, opts);
    await consumer.ensureGroup();
    const good = event();
    const bad = event({ httpStatus: 99_999 }); // smallint overflow: SQLSTATE 22003
    const handled = await consumer.processBatch([
      ["1-0", ["e", JSON.stringify(good)]],
      ["2-0", ["e", JSON.stringify(bad)]],
    ]);
    expect(handled).toBe(2);
    expect(await rowCount([good.id])).toBe(1);
    expect(await rowCount([bad.id])).toBe(0);
    expect(consumer.stats).toMatchObject({ processed: 1, poison: 1 });
    expect(await consumer.processBatch([])).toBe(0);
  });

  it("rethrows non-data errors so the batch stays pending", async () => {
    const opts = options();
    const err = Object.assign(new Error("too many connections"), { code: "53300" });
    const broken = { query: vi.fn().mockRejectedValue(err) } as unknown as Db;
    const consumer = new TelemetryConsumer(redis, broken, logger, opts);
    await expect(consumer.processBatch([["1-0", ["e", JSON.stringify(event())]]])).rejects.toBe(
      err,
    );
  });

  it("reports no lag for a stream that does not exist", async () => {
    const consumer = new TelemetryConsumer(redis, db, logger, options());
    expect(await consumer.lag()).toBeNull();
  });
});
