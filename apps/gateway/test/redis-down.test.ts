import { randomUUID } from "node:crypto";
import { createVirtualKey } from "@aegis/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { buildDeps, closeDeps } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import type { Deps } from "../src/types.js";

// Nothing listens on this port, so every Redis operation fails.
const DEAD_REDIS = "redis://127.0.0.1:6399";

let deps: Deps;
let app: ReturnType<typeof createApp>;
let secret: string;
let budgeted: string;

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis",
    REDIS_URL: DEAD_REDIS,
    ADMIN_API_KEY: "test-admin-key-0123456789",
    ENABLE_MOCK_PROVIDER: "true",
    MOCK_LATENCY_MS: "0",
  });
  deps = await buildDeps(config, createLogger("silent"));
  app = createApp(deps);
  ({ secret } = await createVirtualKey(deps.db, {
    name: "redis-down",
    tenant: `t-${randomUUID().slice(0, 8)}`,
    rpmLimit: 5,
  }));
  ({ secret: budgeted } = await createVirtualKey(deps.db, {
    name: "redis-down-budgeted",
    tenant: `t-${randomUUID().slice(0, 8)}`,
    monthlyBudgetUsd: 10,
  }));
});

afterAll(async () => {
  await closeDeps(deps);
});

const chat = (body: Record<string, unknown>, key = secret) =>
  app.request("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
    body: JSON.stringify({
      model: "mock-fast",
      messages: [{ role: "user", content: "Email me at dana@example.com" }],
      ...body,
    }),
  });

describe("redis unavailable (fail-open, budgets fail closed)", () => {
  it("still serves completions, with PII restored and the cache bypassed", async () => {
    const t0 = performance.now();
    const res = await chat({});
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aegis-cache")).toBe("bypass-redis-error");
    const body = await res.json();
    expect(body.choices[0].message.content).toContain("dana@example.com");
    expect(performance.now() - t0).toBeLessThan(3000);
  });

  it("writes request logs straight to Postgres", async () => {
    const res = await chat({});
    expect(res.status).toBe(200);
    const id = res.headers.get("x-request-id");
    let rows: { status: string; key_id: string }[] = [];
    for (let i = 0; i < 50 && rows.length === 0; i++) {
      await new Promise((r) => setTimeout(r, 50));
      ({ rows } = await deps.db.query("SELECT status, key_id FROM request_logs WHERE id = $1", [
        id,
      ]));
    }
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe("success");
  });

  it("streams completions", async () => {
    const res = await chat({ stream: true });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aegis-cache")).toBe("bypass-redis-error");
    const text = await res.text();
    expect(text).toContain("data: [DONE]");
  });

  const embed = (key: string) =>
    app.request("/v1/embeddings", {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "mock-embed", input: "hello" }),
    });

  it("still serves embeddings for rate-limited keys", async () => {
    expect((await embed(secret)).status).toBe(200);
  });

  it("refuses budgeted keys (budgets fail closed) instead of serving uncounted spend", async () => {
    for (const res of [await chat({}, budgeted), await embed(budgeted)]) {
      expect(res.status).toBe(503);
      expect(res.headers.get("retry-after")).toBe("5");
      expect((await res.json()).error.code).toBe("budget_unavailable");
    }
  });

  it("reports degraded readiness without failing it", async () => {
    const res = await app.request("/readyz");
    expect(res.status).toBe(200);
    expect((await res.json()).status).toBe("degraded");
  });
});
