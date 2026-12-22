import { randomUUID } from "node:crypto";
import type { TelemetryEvent } from "@aegis/core";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createVirtualKey, type VirtualKey } from "./keys.js";
import { insertRequestLogs, listRequestLogs, pruneRequestLogs } from "./logs.js";
import { migrate } from "./migrate.js";
import { createPool, type Db } from "./pool.js";
import { keyUsage, modelBreakdown, overviewStats, timeseriesStats } from "./stats.js";

const tenant = `stats-${randomUUID().slice(0, 8)}`;
let db: Db;
let key: VirtualKey;

function event(over: Partial<TelemetryEvent>): TelemetryEvent {
  return {
    id: randomUUID(),
    ts: new Date().toISOString(),
    keyId: key.id,
    tenant,
    endpoint: "chat.completions",
    requestedModel: "auto",
    routedModel: "m1",
    provider: "openai",
    routingPolicy: "balanced",
    complexity: 0.2,
    stream: false,
    status: "success",
    httpStatus: 200,
    errorCode: null,
    cache: "miss",
    latencyMs: 100,
    upstreamLatencyMs: 90,
    ttfbMs: null,
    overheadMs: 2,
    promptTokens: 10,
    completionTokens: 5,
    costUsd: 0.01,
    costSavedUsd: 0,
    piiMode: "redact-and-restore",
    piiCount: 0,
    piiTypes: {},
    failovers: 0,
    attempts: [],
    ...over,
  };
}

beforeAll(async () => {
  db = createPool(process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis", {
    max: 2,
  });
  await migrate(db);
  ({ key } = await createVirtualKey(db, { name: "stats", tenant, monthlyBudgetUsd: 5 }));
  const events = [
    event({
      cache: "hit-exact",
      costUsd: 0,
      costSavedUsd: 0.02,
      piiCount: 2,
      piiTypes: { EMAIL: 2 },
    }),
    event({ latencyMs: 200, costUsd: 0.02, piiCount: 1, piiTypes: { PHONE: 1 } }),
    event({ routedModel: "m2", provider: "anthropic", latencyMs: 300, costUsd: 0.03 }),
    event({
      status: "error",
      httpStatus: 502,
      latencyMs: 50,
      costUsd: 0,
      failovers: 1,
      promptTokens: 0,
      completionTokens: 0,
    }),
    event({
      status: "rate_limited",
      httpStatus: 429,
      routedModel: null,
      provider: null,
      latencyMs: 1,
      costUsd: 0,
    }),
  ];
  const now = Date.now();
  events.forEach((e, i) => (e.ts = new Date(now - i * 1000).toISOString()));
  await insertRequestLogs(db, events);
});

afterAll(async () => {
  await db.query("DELETE FROM request_logs WHERE tenant = $1", [tenant]);
  await db.query("DELETE FROM virtual_keys WHERE tenant = $1", [tenant]);
  await db.end();
});

describe("dashboard stats", () => {
  it("aggregates the overview for one key", async () => {
    const o = await overviewStats(db, "1h", key.id);
    expect(o).toMatchObject({
      requests: 5,
      errors: 1,
      blocked: 0,
      rateLimited: 1,
      cacheHitsExact: 1,
      cacheHitsSemantic: 0,
      latencyP50: 200,
      promptTokens: 40,
      completionTokens: 20,
      piiRedactions: 3,
      failovers: 1,
      piiByType: { EMAIL: 2, PHONE: 1 },
    });
    expect(o.costUsd).toBeCloseTo(0.05);
    expect(o.costSavedUsd).toBeCloseTo(0.02);
    expect(o.latencyP95).toBeGreaterThan(200);
    expect(o.overheadP95).toBe(2);
  });

  it("returns an empty overview for a key with no traffic", async () => {
    const o = await overviewStats(db, "24h", randomUUID());
    expect(o).toMatchObject({ requests: 0, latencyP50: null, costUsd: 0, piiByType: {} });
  });

  it("fills every time bucket and sums per bucket", async () => {
    const points = await timeseriesStats(db, "1h", key.id);
    expect(points.length).toBeGreaterThanOrEqual(60);
    expect(points.reduce((s, p) => s + p.requests, 0)).toBe(5);
    expect(points.reduce((s, p) => s + p.errors, 0)).toBe(2);
    expect(points.reduce((s, p) => s + p.cacheHits, 0)).toBe(1);
    expect(points.reduce((s, p) => s + p.piiRedactions, 0)).toBe(3);
    const busy = points.find((p) => p.requests > 0)!;
    expect(busy.latencyP50).not.toBeNull();
    expect(new Date(busy.ts).toISOString()).toBe(busy.ts);
  });

  it("breaks traffic down by model", async () => {
    const rows = await modelBreakdown(db, "1h", key.id);
    const m1 = rows.find((r) => r.model === "m1")!;
    const m2 = rows.find((r) => r.model === "m2")!;
    expect(m1).toMatchObject({ provider: "openai", requests: 3 });
    expect(m1.errorRate).toBeCloseTo(1 / 3);
    expect(m2).toMatchObject({ provider: "anthropic", requests: 1, errorRate: 0 });
    expect(m2.costUsd).toBeCloseTo(0.03);
    expect(rows.find((r) => r.model === "auto")?.requests).toBe(1);
  });

  it("reports per-key usage against the budget", async () => {
    const usage = (await keyUsage(db, "1h")).find((u) => u.keyId === key.id)!;
    expect(usage).toMatchObject({ name: "stats", tenant, requests: 5, monthlyBudgetUsd: 5 });
    expect(usage.costUsd).toBeCloseTo(0.05);
    expect(usage.monthToDateUsd).toBeCloseTo(0.05);
  });

  it("lists and filters request logs with a cursor", async () => {
    const page = await listRequestLogs(db, { keyId: key.id, limit: 2 });
    expect(page).toHaveLength(2);
    const rest = await listRequestLogs(db, {
      keyId: key.id,
      before: page[1]!.createdAt,
      limit: 10,
    });
    expect(rest).toHaveLength(3);
    expect(rest.every((r) => r.createdAt < page[1]!.createdAt)).toBe(true);
    expect(await listRequestLogs(db, { keyId: key.id, status: "error" })).toHaveLength(1);
    expect(await listRequestLogs(db, { keyId: key.id, model: "m2" })).toHaveLength(1);
  });

  it("prunes only logs older than the retention window", async () => {
    const old = event({ ts: new Date(Date.now() - 40 * 86_400_000).toISOString() });
    // Prune inside a rolled-back transaction so other tenants' old logs survive the test.
    const client = await db.connect();
    try {
      await client.query("BEGIN");
      const tx = client as unknown as Db;
      await insertRequestLogs(tx, [old]);
      expect(await pruneRequestLogs(tx, 30)).toBeGreaterThanOrEqual(1);
      expect(await listRequestLogs(tx, { keyId: key.id, limit: 10 })).toHaveLength(5);
    } finally {
      await client.query("ROLLBACK");
      client.release();
    }
  });
});
