/**
 * Measures telemetry worker throughput: pre-fills a private Redis stream with synthetic events,
 * then times TelemetryConsumers draining it into Postgres.
 *
 *   pnpm benchmark:worker                    # needs Postgres and Redis (docker compose up -d postgres redis)
 *   BENCH_EVENTS=200000 BENCH_CONSUMERS=4 pnpm benchmark:worker
 *
 * Inserted rows use a unique tenant and are deleted afterwards.
 */
import { randomUUID } from "node:crypto";
import os from "node:os";
import type { TelemetryEvent } from "@aegis/core";
import { createPool, migrate } from "@aegis/db";
import { Redis } from "ioredis";
import pino from "pino";
import { TelemetryConsumer } from "../src/consumer.js";

const EVENTS = Number(process.env.BENCH_EVENTS ?? 50_000);
const CONSUMERS = Number(process.env.BENCH_CONSUMERS ?? 1);
const BATCH = Number(process.env.WORKER_BATCH_SIZE ?? 500);
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

const run = randomUUID().slice(0, 8);
const tenant = `bench-${run}`;
const stream = `aegis:bench:${run}`;

function event(i: number): TelemetryEvent {
  return {
    id: randomUUID(),
    ts: new Date().toISOString(),
    keyId: null,
    tenant,
    endpoint: "chat.completions",
    requestedModel: "gpt-4o-mini",
    routedModel: "gpt-4o-mini",
    provider: "openai",
    routingPolicy: "balanced",
    complexity: 0.2,
    stream: i % 3 === 0,
    status: "success",
    httpStatus: 200,
    errorCode: null,
    cache: i % 4 === 0 ? "exact" : "miss",
    latencyMs: 120 + (i % 50),
    upstreamLatencyMs: 110,
    ttfbMs: null,
    overheadMs: 2.1,
    promptTokens: 120,
    completionTokens: 80,
    costUsd: 0.00007,
    costSavedUsd: 0,
    piiMode: "redact-and-restore",
    piiCount: i % 5 === 0 ? 1 : 0,
    piiTypes: i % 5 === 0 ? { EMAIL: 1 } : {},
    failovers: 0,
    attempts: [{ provider: "openai", model: "gpt-4o-mini", status: 200 }],
  } as TelemetryEvent;
}

async function main() {
  const db = createPool(DATABASE_URL, { max: CONSUMERS + 2, applicationName: "aegis-bench" });
  await migrate(db);
  const producer = new Redis(REDIS_URL);
  const conns = Array.from({ length: CONSUMERS }, () => new Redis(REDIS_URL));
  const logger = pino({ level: "warn" });
  const cleanup = async () => {
    await db.query("DELETE FROM request_logs WHERE tenant = $1", [tenant]);
    await producer.del(stream);
  };
  const onSigint = () => {
    console.error("\ninterrupted; removing benchmark rows");
    void cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSigint);

  try {
    const t0 = performance.now();
    for (let i = 0; i < EVENTS; i += 1000) {
      const p = producer.pipeline();
      for (let j = i; j < Math.min(i + 1000, EVENTS); j++)
        p.xadd(stream, "*", "e", JSON.stringify(event(j)));
      const failed = (await p.exec())?.find(([err]) => err);
      if (failed) throw new Error(`prefill XADD failed: ${failed[0]!.message}`);
    }
    const produceS = (performance.now() - t0) / 1000;

    const consumers = conns.map(
      (r, i) =>
        new TelemetryConsumer(r, db, logger, {
          group: "bench",
          consumer: `bench-${i}`,
          batchSize: BATCH,
          blockMs: 100,
          claimIdleMs: 60_000,
          stream,
        }),
    );
    await consumers[0]!.ensureGroup();
    const t1 = performance.now();
    const loops = consumers.map((c) => c.run());
    const count = (f: (c: TelemetryConsumer) => number) => consumers.reduce((n, c) => n + f(c), 0);
    let consumeS = 0;
    try {
      while (count((c) => c.stats.processed) < EVENTS) {
        if (count((c) => c.stats.failedBatches) > 0)
          throw new Error("a telemetry batch failed to persist; see the worker log above");
        await new Promise((r) => setTimeout(r, 20));
      }
      consumeS = (performance.now() - t1) / 1000;
    } finally {
      for (const c of consumers) c.stop();
      await Promise.allSettled(loops);
    }

    const { rows } = await db.query<{ n: string }>(
      "SELECT count(*) AS n FROM request_logs WHERE tenant = $1",
      [tenant],
    );
    const cpu = os.cpus()[0]?.model ?? "unknown CPU";
    console.log(
      `\nTelemetry worker throughput (${os.cpus().length} vCPU ${cpu}, Node ${process.version})`,
    );
    console.log(
      `events: ${EVENTS}, consumers: ${CONSUMERS}, batch size: ${BATCH}, rows written: ${rows[0]?.n}`,
    );
    console.log(`| Stage | Time | Throughput |\n|---|---|---|`);
    console.log(
      `| Gateway-side XADD (pipelined) | ${produceS.toFixed(2)} s | ${Math.round(EVENTS / produceS).toLocaleString("en-US")} events/s |`,
    );
    console.log(
      `| Worker drain to Postgres | ${consumeS.toFixed(2)} s | ${Math.round(EVENTS / consumeS).toLocaleString("en-US")} events/s |`,
    );
  } finally {
    process.off("SIGINT", onSigint);
    await cleanup();
    await Promise.all([producer.quit(), ...conns.map((c) => c.quit())]);
    await db.end();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
