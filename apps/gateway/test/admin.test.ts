import { randomUUID } from "node:crypto";
import { insertRequestLogs } from "@aegis/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { buildDeps, closeDeps } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import type { Deps } from "../src/types.js";

const ADMIN = "test-admin-key-0123456789";
const tenant = `adm-${randomUUID().slice(0, 8)}`;
let deps: Deps;
let app: ReturnType<typeof createApp>;

const admin = (
  path: string,
  init: { method?: string; body?: unknown; header?: "x-admin-key" } = {},
) =>
  app.request(`/admin${path}`, {
    method: init.method ?? "GET",
    headers: {
      "content-type": "application/json",
      ...(init.header === "x-admin-key"
        ? { "x-admin-key": ADMIN }
        : { authorization: `Bearer ${ADMIN}` }),
    },
    body: init.body === undefined ? undefined : JSON.stringify(init.body),
  });

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis",
    REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
    ADMIN_API_KEY: ADMIN,
    ENABLE_MOCK_PROVIDER: "true",
    MOCK_LATENCY_MS: "0",
  });
  deps = await buildDeps(config, createLogger("silent"));
  app = createApp(deps);
});

afterAll(async () => {
  await deps.db.query("DELETE FROM request_logs WHERE tenant = $1", [tenant]);
  await deps.db.query("DELETE FROM virtual_keys WHERE tenant = $1", [tenant]);
  await closeDeps(deps);
});

describe("admin API", () => {
  it("rejects a wrong admin key and accepts x-admin-key", async () => {
    const wrong = await app.request("/admin/keys", { headers: { authorization: "Bearer nope" } });
    expect(wrong.status).toBe(401);
    expect((await admin("/config", { header: "x-admin-key" })).status).toBe(200);
  });

  it("manages the key lifecycle", async () => {
    const created = await admin("/keys", {
      method: "POST",
      body: { name: "lifecycle", tenant, environment: "test", rpmLimit: 5, piiMode: "block" },
    });
    expect(created.status).toBe(201);
    const { key, secret } = await created.json();
    expect(secret).toMatch(/^ag-test-/);
    expect(key).toMatchObject({
      name: "lifecycle",
      tenant,
      rpmLimit: 5,
      piiMode: "block",
      status: "active",
    });

    expect((await (await admin(`/keys/${key.id}`)).json()).id).toBe(key.id);
    const listed = (await (await admin(`/keys?tenant=${tenant}`)).json()).data;
    expect(listed.map((k: { id: string }) => k.id)).toEqual([key.id]);

    const patched = await admin(`/keys/${key.id}`, {
      method: "PATCH",
      body: { rpmLimit: null, monthlyBudgetUsd: 2 },
    });
    expect(await patched.json()).toMatchObject({ rpmLimit: null, monthlyBudgetUsd: 2 });

    const revoked = await admin(`/keys/${key.id}`, { method: "DELETE" });
    expect((await revoked.json()).status).toBe("revoked");
    const call = await app.request("/v1/models", {
      headers: { authorization: `Bearer ${secret}` },
    });
    expect(call.status).toBe(401);
    expect((await (await admin(`/keys?tenant=${tenant}`)).json()).data).toEqual([]);
    expect(
      (await (await admin(`/keys?tenant=${tenant}&include_revoked=true`)).json()).data,
    ).toHaveLength(1);
  });

  it("validates key input and returns 404 for unknown ids", async () => {
    expect((await admin("/keys", { method: "POST", body: {} })).status).toBe(400);
    expect(
      (await admin("/keys", { method: "POST", body: { name: "x", tenant: "bad tenant!" } })).status,
    ).toBe(400);
    expect((await admin("/keys", { method: "POST", body: { name: "x", unknown: 1 } })).status).toBe(
      400,
    );
    const compact = await admin("/keys", {
      method: "POST",
      body: { name: "compact-offset", expiresAt: "2099-01-01T00:00:00+0530" },
    });
    expect(compact.status).toBe(201);
    const { key } = (await compact.json()) as { key: { expiresAt: string } };
    expect(new Date(key.expiresAt).toISOString()).toBe("2098-12-31T18:30:00.000Z");
    for (const id of [randomUUID(), "not-a-uuid"]) {
      expect((await admin(`/keys/${id}`)).status).toBe(404);
      expect((await admin(`/keys/${id}`, { method: "PATCH", body: { name: "y" } })).status).toBe(
        404,
      );
      expect((await admin(`/keys/${id}`, { method: "DELETE" })).status).toBe(404);
    }
  });

  it("serves stats and paginated logs", async () => {
    const { key } = await (
      await admin("/keys", { method: "POST", body: { name: "stats", tenant } })
    ).json();
    // Seed logs directly: the Redis -> Postgres worker is not running under test.
    const now = Date.now();
    await insertRequestLogs(
      deps.db,
      [0, 1, 2].map((i) => ({
        id: randomUUID(),
        ts: new Date(now - i * 1000).toISOString(),
        keyId: key.id,
        tenant,
        endpoint: "chat.completions" as const,
        requestedModel: "mock-fast",
        routedModel: "mock-fast",
        provider: "mock" as const,
        routingPolicy: null,
        complexity: null,
        stream: false,
        status: "success" as const,
        httpStatus: 200,
        errorCode: null,
        cache: "miss" as const,
        latencyMs: 10,
        upstreamLatencyMs: 5,
        ttfbMs: null,
        overheadMs: 1,
        promptTokens: 3,
        completionTokens: 2,
        costUsd: 0,
        costSavedUsd: 0,
        piiMode: "off" as const,
        piiCount: 0,
        piiTypes: {},
        failovers: 0,
        attempts: [],
      })),
    );
    const overview = await (await admin(`/stats/overview?range=1h&key_id=${key.id}`)).json();
    expect(overview.requests).toBe(3);
    expect(
      (await (await admin(`/stats/timeseries?key_id=${key.id}`)).json()).data.length,
    ).toBeGreaterThan(0);
    expect(
      (await (await admin(`/stats/models?range=7d&key_id=${key.id}`)).json()).data[0].requests,
    ).toBe(3);
    const usage = (await (await admin("/stats/keys?range=30d")).json()).data;
    expect(usage.find((u: { keyId: string }) => u.keyId === key.id).requests).toBe(3);
    expect((await admin("/stats/overview?range=2y")).status).toBe(400);

    const page = await (await admin(`/logs?key_id=${key.id}&limit=2`)).json();
    expect(page.data).toHaveLength(2);
    expect(page.next_cursor).toBe(page.data[1].createdAt);
    const rest = await (
      await admin(`/logs?key_id=${key.id}&before=${encodeURIComponent(page.next_cursor)}`)
    ).json();
    expect(rest.data).toHaveLength(1);
    expect(rest.next_cursor).toBeNull();
  });

  it("lists providers and models and resets circuits", async () => {
    const providers = (await (await admin("/providers")).json()).data;
    expect(providers.find((p: { id: string }) => p.id === "mock")).toMatchObject({
      configured: true,
      circuit: { state: "closed" },
    });
    const reset = await admin("/providers/mock/reset", { method: "POST" });
    expect(await reset.json()).toMatchObject({ id: "mock", circuit: { state: "closed" } });
    expect((await admin("/providers/nope/reset", { method: "POST" })).status).toBe(404);
    const models = (await (await admin("/models")).json()).data;
    expect(
      models.some((m: { id: string; available: boolean }) => m.id === "mock-fast" && m.available),
    ).toBe(true);
  });

  it("reports config and flushes a tenant's cache", async () => {
    const config = await (await admin("/config")).json();
    expect(config.providers).toContain("mock");
    expect(config.options.piiModes).toContain("redact-and-restore");
    const flushed = await admin(`/cache?tenant=${tenant}`, { method: "DELETE" });
    expect(typeof (await flushed.json()).deleted).toBe("number");
  });
});
