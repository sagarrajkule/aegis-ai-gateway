import { createServer } from "node:http";
import { hostname } from "node:os";
import { createPool, migrate, pruneRequestLogs } from "@aegis/db";
import { Redis } from "ioredis";
import pino from "pino";
import client from "prom-client";
import { loadConfig } from "./config.js";
import { TelemetryConsumer } from "./consumer.js";

async function main() {
  const config = loadConfig();
  const logger = pino({
    name: "aegis-worker",
    level: config.LOG_LEVEL,
    timestamp: pino.stdTimeFunctions.isoTime,
  });
  const db = createPool(config.DATABASE_URL, {
    max: config.DATABASE_POOL_MAX,
    applicationName: "aegis-worker",
  });
  if (config.RUN_MIGRATIONS) await migrate(db);
  // Dedicated connection: XREADGROUP BLOCK holds it.
  const redis = new Redis(config.REDIS_URL, {
    connectionName: "aegis-worker",
    maxRetriesPerRequest: null,
  });
  redis.on("error", (err) => logger.warn({ err: err.message }, "redis error"));

  const consumer = new TelemetryConsumer(redis, db, logger, {
    group: config.WORKER_GROUP,
    consumer: config.WORKER_CONSUMER ?? `${hostname()}-${process.pid}`,
    batchSize: config.WORKER_BATCH_SIZE,
    blockMs: config.WORKER_BLOCK_MS,
    claimIdleMs: config.WORKER_CLAIM_IDLE_MS,
  });

  const registry = new client.Registry();
  client.collectDefaultMetrics({ register: registry, prefix: "aegis_worker_" });
  new client.Gauge({
    name: "aegis_worker_events_processed_total",
    help: "Telemetry events persisted",
    registers: [registry],
    collect() {
      this.set(consumer.stats.processed);
    },
  });
  new client.Gauge({
    name: "aegis_worker_failed_batches_total",
    help: "Failed batches",
    registers: [registry],
    collect() {
      this.set(consumer.stats.failedBatches);
    },
  });
  new client.Gauge({
    name: "aegis_worker_stream_lag",
    help: "Entries not yet delivered to the consumer group",
    registers: [registry],
    async collect() {
      this.set((await consumer.lag()) ?? 0);
    },
  });

  const server = createServer(async (req, res) => {
    if (req.url === "/healthz")
      return void res.writeHead(200, { "content-type": "application/json" }).end('{"status":"ok"}');
    if (req.url === "/readyz") {
      const ok = await Promise.all([redis.ping(), db.query("SELECT 1")]).then(
        () => true,
        () => false,
      );
      return void res
        .writeHead(ok ? 200 : 503, { "content-type": "application/json" })
        .end(JSON.stringify({ status: ok ? "ready" : "not_ready", stats: consumer.stats }));
    }
    if (req.url === "/metrics")
      return void res
        .writeHead(200, { "content-type": registry.contentType })
        .end(await registry.metrics());
    res.writeHead(404).end();
  });
  server.listen(config.WORKER_PORT, () =>
    logger.info({ port: config.WORKER_PORT }, "worker health server listening"),
  );

  const prune = async () => {
    try {
      const deleted = await pruneRequestLogs(db, config.LOG_RETENTION_DAYS);
      if (deleted)
        logger.info({ deleted, retentionDays: config.LOG_RETENTION_DAYS }, "pruned request logs");
    } catch (err) {
      logger.warn({ err: (err as Error).message }, "log pruning failed");
    }
  };
  void prune();
  const pruneTimer = setInterval(prune, 60 * 60 * 1000);
  pruneTimer.unref();

  const loop = consumer.run();
  logger.info({ group: config.WORKER_GROUP }, "telemetry worker started");

  const shutdown = async (signal: string) => {
    logger.info({ signal }, "shutting down");
    consumer.stop();
    setTimeout(() => process.exit(1), 15_000).unref();
    await loop.catch(() => undefined);
    server.close();
    await Promise.allSettled([redis.quit(), db.end()]);
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
