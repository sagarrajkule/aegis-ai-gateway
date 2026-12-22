import { randomUUID } from "node:crypto";
import { createVirtualKey, generateVirtualKey } from "@aegis/db";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { createApp } from "../src/app.js";
import { buildDeps, closeDeps } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import type { Deps } from "../src/types.js";

const ADMIN = "test-admin-key-0123456789";
let deps: Deps;
let app: ReturnType<typeof createApp>;
let secret: string;
const tenant = `t-${randomUUID().slice(0, 8)}`;

const chat = (body: Record<string, unknown>, headers: Record<string, string> = {}, key = secret) =>
  app.request("/v1/chat/completions", {
    method: "POST",
    headers: { authorization: `Bearer ${key}`, "content-type": "application/json", ...headers },
    body: JSON.stringify({ model: "mock-fast", ...body }),
  });

const user = (content: string) => [{ role: "user", content }];

beforeAll(async () => {
  const config = loadConfig({
    NODE_ENV: "test",
    DATABASE_URL: process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis",
    REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
    ADMIN_API_KEY: ADMIN,
    ENABLE_MOCK_PROVIDER: "true",
    MOCK_LATENCY_MS: "0",
    CIRCUIT_BREAKER_FAILURE_THRESHOLD: "2",
  });
  deps = await buildDeps(config, createLogger("silent"));
  app = createApp(deps);
  ({ secret } = await createVirtualKey(deps.db, { name: "test", tenant }));
});

afterAll(async () => {
  await deps.cache.flush(tenant);
  await deps.breaker.reset("mock");
  await closeDeps(deps);
});

describe("auth", () => {
  it("rejects missing and unknown keys with OpenAI error envelopes", async () => {
    const missing = await app.request("/v1/models");
    expect(missing.status).toBe(401);
    expect((await missing.json()).error.type).toBe("authentication_error");
    const unknown = await chat({ messages: user("hi") }, {}, `ag-live-${"x".repeat(32)}`);
    expect(unknown.status).toBe(401);
  });

  it("protects admin routes", async () => {
    expect((await app.request("/admin/keys")).status).toBe(401);
    const ok = await app.request("/admin/keys", { headers: { authorization: `Bearer ${ADMIN}` } });
    expect(ok.status).toBe(200);
  });
});

describe("chat completions", () => {
  it("validates the request body", async () => {
    const res = await chat({ messages: [] });
    expect(res.status).toBe(400);
    expect((await res.json()).error.param).toBe("messages");
  });

  it("redacts PII upstream and restores it in the response", async () => {
    const res = await chat(
      { messages: user("Contact jane@corp.io or 4111 1111 1111 1111") },
      { "x-aegis-cache-control": "bypass" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aegis-pii-redacted")).toBe("2");
    const body = await res.json();
    expect(body.choices[0].message.content).toContain("jane@corp.io");
    expect(body.choices[0].message.content).toContain("4111 1111 1111 1111");
  });

  it("redact-only returns placeholders", async () => {
    const res = await chat(
      { messages: user("Contact jane@corp.io") },
      { "x-aegis-pii-mode": "redact-only", "x-aegis-cache-control": "bypass" },
    );
    const body = await res.json();
    expect(body.choices[0].message.content).toContain("[EMAIL_1]");
    expect(body.choices[0].message.content).not.toContain("jane@corp.io");
  });

  it("block mode rejects requests containing PII", async () => {
    const res = await chat(
      { messages: user("my ssn is 123-45-6789") },
      { "x-aegis-pii-mode": "block" },
    );
    expect(res.status).toBe(400);
    expect((await res.json()).error.code).toBe("pii_detected");
  });

  it("serves exact and semantic cache hits", async () => {
    const prompt = `What is the capital of France? ${randomUUID()}`;
    const first = await chat({ messages: user(prompt) });
    expect(first.headers.get("x-aegis-cache")).toBe("miss");
    await new Promise((r) => setTimeout(r, 50));
    const second = await chat({ messages: user(prompt) });
    expect(second.headers.get("x-aegis-cache")).toBe("hit-exact");
    if (deps.cache.semanticEnabled) {
      const third = await chat({ messages: user(prompt.toUpperCase() + "?") });
      expect(third.headers.get("x-aegis-cache")).toBe("hit-semantic");
    }
    const bypass = await chat({ messages: user(prompt) }, { "x-aegis-cache-control": "bypass" });
    expect(bypass.headers.get("x-aegis-cache")).toBe("bypass");
  });

  it("streams SSE and rehydrates placeholders split across chunks", async () => {
    const res = await chat(
      {
        stream: true,
        stream_options: { include_usage: true },
        messages: user("email alice@example.org now"),
      },
      { "x-aegis-cache-control": "bypass" },
    );
    expect(res.headers.get("content-type")).toContain("text/event-stream");
    const text = await res.text();
    let content = "";
    let sawUsage = false;
    for (const line of text.split("\n")) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      const chunk = JSON.parse(line.slice(6));
      for (const ch of chunk.choices) content += ch.delta.content ?? "";
      if (chunk.usage) sawUsage = true;
    }
    expect(text.trim().endsWith("data: [DONE]")).toBe(true);
    expect(content).toContain("alice@example.org");
    expect(content).not.toMatch(/\[EMAIL_\d+\]/);
    expect(sawUsage).toBe(true);
  });

  it("never leaks placeholders when the provider splits them across SSE chunks", async () => {
    const mock = deps.providers.get("mock")!;
    const pieces = ["Reach me at [EMA", "IL_1] or [PHO", "NE_1", "] today [EMA", "IL_1]"];
    vi.spyOn(mock, "chatStream").mockImplementationOnce(async ({ model }) =>
      (async function* () {
        const base = { id: "c1", object: "chat.completion.chunk" as const, created: 0 };
        for (const content of pieces)
          yield {
            ...base,
            model: model.id,
            choices: [{ index: 0, delta: { content }, finish_reason: null }],
          };
        yield {
          ...base,
          model: model.id,
          choices: [{ index: 0, delta: {}, finish_reason: "stop" as const }],
        };
      })(),
    );
    const res = await chat(
      { stream: true, messages: user("I am bob@example.net, phone +91-9876543210") },
      { "x-aegis-cache-control": "bypass" },
    );
    const deltas: string[] = [];
    for (const line of (await res.text()).split("\n")) {
      if (!line.startsWith("data: ") || line === "data: [DONE]") continue;
      for (const ch of JSON.parse(line.slice(6)).choices)
        if (ch.delta.content) deltas.push(ch.delta.content);
    }
    for (const d of deltas) expect(d).not.toMatch(/\[(EMA|PHO|EMAIL|PHONE)/);
    expect(deltas.join("")).toBe(
      "Reach me at bob@example.net or +91-9876543210 today bob@example.net",
    );
  });

  it("routes 'auto' by complexity", async () => {
    const simple = await chat(
      { model: "auto", messages: user("hi") },
      { "x-aegis-cache-control": "bypass" },
    );
    expect(simple.headers.get("x-aegis-model")).toBe("mock-fast");
    const hard = await chat(
      {
        model: "auto",
        messages: user(
          "Analyze step by step and prove the time complexity of this algorithm:\n```python\ndef f(n):\n  return sum(i*j for i in range(n) for j in range(n))\n```",
        ),
      },
      { "x-aegis-cache-control": "bypass", "x-aegis-routing-policy": "high-accuracy" },
    );
    expect(hard.headers.get("x-aegis-model")).toBe("mock-frontier");
  });

  it("fails over to the next candidate on retryable upstream errors", async () => {
    const res = await chat(
      { model: "auto", messages: user("[[mock:fail:503:mock-fast]] hello") },
      { "x-aegis-cache-control": "bypass", "x-aegis-routing-policy": "cost-optimized" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aegis-model")).toBe("mock-frontier");
    await deps.breaker.reset("mock");
  });

  it("returns 404 for unknown models", async () => {
    const res = await chat({ model: "no-such-model", messages: user("hi") });
    expect(res.status).toBe(404);
  });
});

describe("governance", () => {
  it("enforces RPM limits with OpenAI-style headers", async () => {
    const created = await app.request("/admin/keys", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ name: "limited", tenant, rpmLimit: 2 }),
    });
    expect(created.status).toBe(201);
    const { secret: limited } = await created.json();
    const statuses: number[] = [];
    for (let i = 0; i < 3; i++)
      statuses.push(
        (await chat({ messages: user(`r${i}`) }, { "x-aegis-cache-control": "bypass" }, limited))
          .status,
      );
    expect(statuses).toEqual([200, 200, 429]);
  });

  it("refuses requests whose worst-case cost exceeds the remaining budget", async () => {
    const { secret: small } = await createVirtualKey(deps.db, {
      name: "small",
      tenant,
      monthlyBudgetUsd: 0.001,
    });
    const big = await chat({ messages: user("hi"), max_tokens: 100_000 }, {}, small);
    expect(big.status).toBe(402);
    expect((await big.json()).error.code).toBe("budget_exceeded");
    const ok = await chat({ messages: user("hi"), max_tokens: 5 }, {}, small);
    expect(ok.status).toBe(200);
  });

  it("holds reservations against concurrent requests and settles to actual cost", async () => {
    const keyId = randomUUID();
    const counter = `aegis:spend:{${keyId}}:${new Date().toISOString().slice(0, 7)}`;
    const a = await deps.budget.reserve(keyId, 0.001, 0.0006);
    expect(a.allowed).toBe(true);
    // A concurrent request that would fit alone is refused while the first is in flight.
    expect((await deps.budget.reserve(keyId, 0.001, 0.0006)).allowed).toBe(false);
    await deps.budget.settle(a.reservation!, 0.0001);
    expect(await deps.redis.get(counter)).toBe("100");
    const b = await deps.budget.reserve(keyId, 0.001, 0.0006);
    expect(b.allowed).toBe(true);
    await deps.budget.settle(b.reservation!, 0); // refund
    expect(await deps.redis.get(counter)).toBe("100");
    await deps.redis.del(counter);
  });

  it("enforces monthly budgets", async () => {
    const { secret: broke } = await createVirtualKey(deps.db, {
      name: "broke",
      tenant,
      monthlyBudgetUsd: 0,
    });
    const res = await chat({ messages: user("hi") }, {}, broke);
    expect(res.status).toBe(402);
    expect((await res.json()).error.code).toBe("budget_exceeded");
  });

  it("revoked keys stop working immediately", async () => {
    const { key, secret: s } = await createVirtualKey(deps.db, { name: "revoke-me", tenant });
    expect(
      (await chat({ messages: user("hi") }, { "x-aegis-cache-control": "bypass" }, s)).status,
    ).toBe(200);
    const del = await app.request(`/admin/keys/${key.id}`, {
      method: "DELETE",
      headers: { authorization: `Bearer ${ADMIN}` },
    });
    expect(del.status).toBe(200);
    expect((await chat({ messages: user("hi") }, {}, s)).status).toBe(401);
  });

  it("allowed-model scopes are enforced", async () => {
    const { secret: scoped } = await createVirtualKey(deps.db, {
      name: "scoped",
      tenant,
      allowedModels: ["mock-fast"],
    });
    expect((await chat({ model: "mock-frontier", messages: user("hi") }, {}, scoped)).status).toBe(
      403,
    );
  });
});

describe("ops", () => {
  it("exposes health, readiness and metrics", async () => {
    expect((await app.request("/healthz")).status).toBe(200);
    expect((await app.request("/readyz")).status).toBe(200);
    const metrics = await app.request("/metrics");
    expect(await metrics.text()).toContain("aegis_requests_total");
  });

  it("previews PII redaction via the admin API", async () => {
    const res = await app.request("/admin/pii/preview", {
      method: "POST",
      headers: { authorization: `Bearer ${ADMIN}`, "content-type": "application/json" },
      body: JSON.stringify({ text: "PAN ABCPE1234F" }),
    });
    expect((await res.json()).redacted).toBe("PAN [PAN_1]");
  });
});

describe("simulated outage", () => {
  it("fails over without tripping the shared circuit breaker (test keys only)", async () => {
    const { secret: testKey } = await createVirtualKey(
      deps.db,
      { name: "outage", tenant },
      generateVirtualKey("test"),
    );
    const recordFailure = vi.spyOn(deps.breaker, "recordFailure");
    const res = await chat(
      { model: "auto", messages: user("hello") },
      { "x-aegis-simulate-outage": "true" },
      testKey,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aegis-model")).toBe("mock-frontier");
    expect(res.headers.get("x-aegis-failovers")).toBe("1");
    expect(res.headers.get("x-aegis-cache")).toBe("bypass");
    expect(recordFailure).not.toHaveBeenCalled();
    recordFailure.mockRestore();

    const live = await chat({ messages: user("hello") }, { "x-aegis-simulate-outage": "true" });
    expect(live.status).toBe(403);
    expect((await live.json()).error.code).toBe("simulate_outage_not_allowed");
  });
});

describe("public sandbox", () => {
  let sandboxKey: string;
  const ip = `10.${Math.floor(Math.random() * 250)}.${Math.floor(Math.random() * 250)}.7`;
  const sandboxChat = (body: Record<string, unknown>, headers: Record<string, string> = {}) =>
    chat(body, { "x-aegis-client-ip": ip, ...headers }, sandboxKey);

  beforeAll(async () => {
    ({ secret: sandboxKey } = await createVirtualKey(deps.db, {
      name: "sandbox",
      tenant: `${tenant}-sandbox`,
      metadata: { sandbox: true },
    }));
  });

  it("forces cheap models and caps max_tokens", async () => {
    const mock = deps.providers.get("mock")!;
    const spy = vi.spyOn(mock, "chat");
    const res = await sandboxChat({
      model: "gpt-4o",
      max_tokens: 5000,
      messages: user("hi there"),
    });
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aegis-model")).toBe("mock-fast");
    expect(res.headers.get("x-aegis-sandbox-remaining")).toBe("9");
    expect(spy.mock.calls[0]![0].body.max_tokens).toBe(300);
    spy.mockRestore();
  });

  it("demonstrates failover and rejects oversized prompts", async () => {
    const res = await sandboxChat(
      { messages: user("failover please") },
      { "x-aegis-simulate-outage": "true" },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aegis-model")).toBe("mock-frontier");
    expect(res.headers.get("x-aegis-failovers")).toBe("1");
    const long = await sandboxChat({ messages: user("word ".repeat(5000)) });
    expect(long.status).toBe(400);
    expect((await long.json()).error.code).toBe("sandbox_prompt_too_long");
  });

  it("limits each IP to 10 requests per hour", async () => {
    // Three requests above already counted against this IP.
    for (let i = 0; i < 7; i++)
      expect((await sandboxChat({ messages: user(`q${i}`) })).status).toBe(200);
    const blocked = await sandboxChat({ messages: user("one more") });
    expect(blocked.status).toBe(429);
    expect((await blocked.json()).error.code).toBe("sandbox_rate_limited");
    expect(blocked.headers.get("retry-after")).toBeTruthy();
    const other = await chat(
      { messages: user("different visitor") },
      { "x-aegis-client-ip": `192.0.2.${Math.floor(Math.random() * 250)}` },
      sandboxKey,
    );
    expect(other.status).not.toBe(429);
  });
});
