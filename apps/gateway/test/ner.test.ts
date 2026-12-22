import { randomUUID } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { createVirtualKey } from "@aegis/db";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createApp } from "../src/app.js";
import { buildDeps, closeDeps } from "../src/bootstrap.js";
import { loadConfig } from "../src/config.js";
import { createLogger } from "../src/logger.js";
import type { Deps } from "../src/types.js";

// Fake Presidio Analyzer: tags "Alice Johnson" as PERSON and "Baker Street" as LOCATION.
const seen: string[] = [];
let failing = false;
const analyzer: Server = createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (failing) {
      res.writeHead(500).end();
      return;
    }
    const { text } = JSON.parse(raw) as { text: string };
    seen.push(text);
    const out = [
      ["Alice Johnson", "PERSON"],
      ["Baker Street", "LOCATION"],
    ]
      .filter(([v]) => text.includes(v!))
      .map(([v, type]) => ({
        entity_type: type,
        start: [...text.slice(0, text.indexOf(v!))].length,
        end: [...text.slice(0, text.indexOf(v!))].length + v!.length,
        score: 0.85,
      }));
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(out));
  });
});

const apps: Array<{ deps: Deps; app: ReturnType<typeof createApp>; secret: string }> = [];

async function boot(extra: Record<string, string>) {
  const url = `http://127.0.0.1:${(analyzer.address() as AddressInfo).port}`;
  const deps = await buildDeps(
    loadConfig({
      NODE_ENV: "test",
      DATABASE_URL: process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis",
      REDIS_URL: process.env.REDIS_URL ?? "redis://localhost:6379",
      ADMIN_API_KEY: "test-admin-key-0123456789",
      ENABLE_MOCK_PROVIDER: "true",
      MOCK_LATENCY_MS: "0",
      PII_NER_URL: url,
      ...extra,
    }),
    createLogger("silent"),
  );
  const { secret } = await createVirtualKey(deps.db, {
    name: "ner",
    tenant: `t-${randomUUID().slice(0, 8)}`,
  });
  const entry = { deps, app: createApp(deps), secret };
  apps.push(entry);
  return entry;
}

beforeAll(() => new Promise<void>((r) => analyzer.listen(0, "127.0.0.1", r)));
afterAll(async () => {
  for (const a of apps) await closeDeps(a.deps);
  await new Promise((r) => analyzer.close(r));
});

const chat = (
  a: { app: ReturnType<typeof createApp>; secret: string },
  content: string,
  headers: Record<string, string> = {},
) =>
  a.app.request("/v1/chat/completions", {
    method: "POST",
    headers: {
      authorization: `Bearer ${a.secret}`,
      "content-type": "application/json",
      "x-aegis-cache-control": "bypass",
      ...headers,
    },
    body: JSON.stringify({ model: "mock-fast", messages: [{ role: "user", content }] }),
  });

describe("model-based PII detection (PII_NER_URL)", () => {
  it("redacts names and locations upstream and restores them for the client", async () => {
    const a = await boot({});
    const res = await chat(a, "I am Alice Johnson from Baker Street, mail alice@example.com");
    expect(res.status).toBe(200);
    expect(res.headers.get("x-aegis-pii-redacted")).toBe("3");
    const body = (await res.json()) as { choices: Array<{ message: { content: string } }> };
    expect(body.choices[0]!.message.content).toContain(
      "I am Alice Johnson from Baker Street, mail alice@example.com",
    );
    expect(seen.at(-1)).toBe("I am Alice Johnson from Baker Street, mail alice@example.com");

    const redactOnly = await chat(a, "Hi, I am Alice Johnson", {
      "x-aegis-pii-mode": "redact-only",
    });
    const ro = (await redactOnly.json()) as { choices: Array<{ message: { content: string } }> };
    expect(ro.choices[0]!.message.content).toContain("Hi, I am [PERSON_1]");
  });

  it("falls back to regex-only redaction when the detector fails", async () => {
    const a = await boot({});
    failing = true;
    try {
      const res = await chat(a, "Alice Johnson, alice@example.com");
      expect(res.status).toBe(200);
      expect(res.headers.get("x-aegis-pii-redacted")).toBe("1");
    } finally {
      failing = false;
    }
  });

  it("refuses requests when PII_NER_FAIL_CLOSED is set and the detector fails", async () => {
    const a = await boot({ PII_NER_FAIL_CLOSED: "true" });
    failing = true;
    try {
      const res = await chat(a, "Alice Johnson");
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: { code: string } }).error.code).toBe(
        "pii_detector_unavailable",
      );
    } finally {
      failing = false;
    }
  });
});
