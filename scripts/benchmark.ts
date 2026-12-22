/**
 * Measures gateway overhead against a local mock OpenAI-compatible upstream that answers instantly.
 *
 *   pnpm benchmark                         # needs Postgres and Redis (docker compose up -d postgres redis)
 *   BENCH_REQUESTS=2000 pnpm benchmark
 *
 * The gateway runs as a separate production-mode process (built dist), so numbers include HTTP
 * parsing, auth, rate limiting, PII redaction/restoration, cache lookups and telemetry publishing.
 */
import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), "..");
const REQUESTS = Number(process.env.BENCH_REQUESTS ?? 1000);
const WARMUP = Number(process.env.BENCH_WARMUP ?? 100);
const DATABASE_URL = process.env.DATABASE_URL ?? "postgres://aegis:aegis@localhost:5432/aegis";
const REDIS_URL = process.env.REDIS_URL ?? "redis://localhost:6379";

function startUpstream(): Promise<Server> {
  const server = createServer((req, res) => {
    let raw = "";
    req.on("data", (d) => (raw += d));
    req.on("end", () => {
      const body = JSON.parse(raw || "{}") as { messages?: Array<{ content?: string }> };
      const last = body.messages?.at(-1)?.content ?? "";
      res.writeHead(200, { "content-type": "application/json" });
      res.end(
        JSON.stringify({
          id: "chatcmpl-bench",
          object: "chat.completion",
          created: Math.floor(Date.now() / 1000),
          model: "gpt-4o-mini",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content: `Noted: ${String(last).slice(0, 120)}` },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 40, completion_tokens: 20, total_tokens: 60 },
        }),
      );
    });
  });
  return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve(server)));
}

async function freePort(): Promise<number> {
  const s = createServer();
  await new Promise<void>((r) => s.listen(0, "127.0.0.1", r));
  const { port } = s.address() as AddressInfo;
  await new Promise((r) => s.close(r));
  return port;
}

function startGateway(port: number, upstreamPort: number, adminKey: string): ChildProcess {
  const dir = path.join(ROOT, "apps/gateway");
  const dist = path.join(dir, "dist/index.js");
  const args = existsSync(dist)
    ? ["--enable-source-maps", dist]
    : [path.join(dir, "node_modules/tsx/dist/cli.mjs"), "src/index.ts"];
  return spawn(process.execPath, args, {
    cwd: dir,
    stdio: ["ignore", "ignore", "inherit"],
    env: {
      PATH: process.env.PATH,
      NODE_ENV: "production",
      LOG_LEVEL: "error",
      HOST: "127.0.0.1",
      PORT: String(port),
      DATABASE_URL,
      REDIS_URL,
      ADMIN_API_KEY: adminKey,
      OPENAI_API_KEY: "sk-bench",
      OPENAI_BASE_URL: `http://127.0.0.1:${upstreamPort}/v1`,
      ENABLE_MOCK_PROVIDER: "false",
    },
  });
}

async function waitReady(base: string): Promise<void> {
  for (let i = 0; i < 150; i++) {
    try {
      if ((await fetch(`${base}/readyz`)).ok) return;
    } catch {
      /* not listening yet */
    }
    await new Promise((r) => setTimeout(r, 200));
  }
  throw new Error("gateway did not become ready (is Postgres running?)");
}

const pct = (sorted: number[], p: number) =>
  sorted[Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1)]!;

interface Result {
  name: string;
  latency: number[];
  overhead: number[];
}

async function run(
  name: string,
  base: string,
  key: string,
  prompt: (i: number) => string,
  expectCache: string,
): Promise<Result> {
  const latency: number[] = [];
  const overhead: number[] = [];
  for (let i = -WARMUP; i < REQUESTS; i++) {
    const t0 = performance.now();
    const res = await fetch(`${base}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: prompt(i) }],
      }),
    });
    await res.arrayBuffer();
    const dt = performance.now() - t0;
    if (!res.ok) throw new Error(`${name}: HTTP ${res.status}`);
    const cache = res.headers.get("x-aegis-cache");
    if (i >= 0 && cache !== expectCache)
      throw new Error(`${name}: expected cache ${expectCache}, got ${cache}`);
    if (i < 0) continue;
    latency.push(dt);
    const oh = res.headers.get("x-aegis-overhead-ms");
    if (oh) overhead.push(Number(oh));
  }
  return { name, latency: latency.sort((a, b) => a - b), overhead: overhead.sort((a, b) => a - b) };
}

const fmt = (n: number) => n.toFixed(2);

async function main() {
  const adminKey = randomBytes(24).toString("hex");
  const upstream = await startUpstream();
  const upstreamPort = (upstream.address() as AddressInfo).port;
  const port = await freePort();
  const base = `http://127.0.0.1:${port}`;
  const gateway = startGateway(port, upstreamPort, adminKey);
  const admin = (p: string, init: RequestInit = {}) =>
    fetch(`${base}/admin${p}`, {
      ...init,
      headers: { authorization: `Bearer ${adminKey}`, "content-type": "application/json" },
    });
  const tenant = `bench-${randomBytes(4).toString("hex")}`;
  let keyId: string | undefined;
  try {
    await waitReady(base);
    const created = (await (
      await admin("/keys", { method: "POST", body: JSON.stringify({ name: "benchmark", tenant }) })
    ).json()) as { key: { id: string }; secret: string };
    keyId = created.key.id;
    const key = created.secret;

    // Random pseudo-words keep each prompt distinct enough to miss the semantic cache too.
    const words = () =>
      Array.from({ length: 16 }, () =>
        Array.from(randomBytes(6), (b) => String.fromCharCode(97 + (b % 26))).join(""),
      ).join(" ");
    const miss = await run(
      "Cache miss + PII redaction",
      base,
      key,
      (i) =>
        `Customer user${i}.${randomBytes(3).toString("hex")}@example.com (phone +1 415 555 ${String(1000 + (i % 9000))}) writes: ${words()}`,
      "miss",
    );
    const fixed = "My email is jane.doe@example.com. Summarize the refund policy in one line.";
    const hit = await run("Exact Redis cache hit", base, key, () => fixed, "hit-exact");

    const rows = [miss, hit];
    console.log(
      `\nAegisAI Gateway benchmark — ${REQUESTS} sequential requests per scenario (${WARMUP} warm-up), ` +
        `Node ${process.version}, ${os.cpus().length}× ${os.cpus()[0]?.model.trim()}\n`,
    );
    console.log(
      "| Scenario | p50 (ms) | p95 (ms) | p99 (ms) | Gateway overhead p50 / p95 / p99 (ms) |",
    );
    console.log("| --- | --- | --- | --- | --- |");
    for (const r of rows) {
      const oh = r.overhead.length
        ? `${fmt(pct(r.overhead, 50))} / ${fmt(pct(r.overhead, 95))} / ${fmt(pct(r.overhead, 99))}`
        : "— (no upstream call)";
      console.log(
        `| ${r.name} | ${fmt(pct(r.latency, 50))} | ${fmt(pct(r.latency, 95))} | ${fmt(pct(r.latency, 99))} | ${oh} |`,
      );
    }
    console.log(
      "\np50/p95/p99 are end-to-end client latencies over loopback HTTP; the upstream answers in well under 1 ms. " +
        "Gateway overhead is the server-reported x-aegis-overhead-ms (total time minus upstream time).",
    );
  } finally {
    if (keyId) await admin(`/keys/${keyId}`, { method: "DELETE" }).catch(() => undefined);
    await admin(`/cache?tenant=${tenant}`, { method: "DELETE" }).catch(() => undefined);
    gateway.kill("SIGTERM");
    upstream.close();
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : err);
  process.exit(1);
});
