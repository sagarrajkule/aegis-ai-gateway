import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { migrate } from "./migrate.js";
import { createPool, type Db } from "./pool.js";
import { seedDemoData } from "./seed.js";

const tenant = `demo-test-${randomUUID().slice(0, 8)}`;
let db: Db;

beforeAll(async () => {
  db = createPool(process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis", {
    max: 2,
  });
  await migrate(db);
});

afterAll(async () => {
  await db.query("DELETE FROM request_logs WHERE tenant = $1", [tenant]);
  await db.query("DELETE FROM virtual_keys WHERE tenant = $1", [tenant]);
  await db.end();
});

describe("seedDemoData", () => {
  it("seeds a week of varied telemetry once", async () => {
    const first = await seedDemoData(db, { tenant, requestsPerDay: 120 });
    expect(first.seeded).toBe(true);
    expect(first.keys).toBe(4);
    expect(first.logs).toBeGreaterThan(500);

    const { rows } = await db.query<{
      days: number;
      exact: number;
      semantic: number;
      failovers: number;
      pii: number;
    }>(
      `SELECT count(DISTINCT date_trunc('day', created_at))::int AS days,
              count(*) FILTER (WHERE cache_status = 'hit-exact')::int AS exact,
              count(*) FILTER (WHERE cache_status = 'hit-semantic')::int AS semantic,
              count(*) FILTER (WHERE failovers > 0)::int AS failovers,
              COALESCE(sum(pii_count), 0)::int AS pii
         FROM request_logs WHERE tenant = $1`,
      [tenant],
    );
    const stats = rows[0]!;
    expect(stats.days).toBeGreaterThanOrEqual(7);
    expect(stats.exact).toBeGreaterThan(0);
    expect(stats.semantic).toBeGreaterThan(0);
    expect(stats.failovers).toBeGreaterThan(0);
    expect(stats.pii).toBeGreaterThan(0);

    const again = await seedDemoData(db, { tenant, requestsPerDay: 120 });
    expect(again.seeded).toBe(false);
    const count = await db.query<{ n: number }>(
      "SELECT count(*)::int AS n FROM request_logs WHERE tenant = $1",
      [tenant],
    );
    expect(count.rows[0]!.n).toBe(first.logs);
  });
});
