import { createHash } from "node:crypto";
import type { PiiMode, ProviderId, RoutingPolicy, TelemetryEvent } from "@aegis/core";
import { ModelCatalog, costUsd } from "@aegis/core";
import { insertRequestLogs } from "./logs.js";
import type { Db } from "./pool.js";

export const DEMO_TENANT = "demo";

/** Deterministic UUID (v4 layout) so re-running the seeder hits ON CONFLICT instead of duplicating. */
function demoUuid(name: string): string {
  const h = createHash("sha256").update(`aegis-demo:${name}`).digest("hex");
  const variant = ((parseInt(h[16]!, 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-4${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}

/** Small seeded PRNG (mulberry32): the same data is produced on every run. */
function rng(seed: number) {
  let a = seed >>> 0;
  const next = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return {
    next,
    int: (min: number, max: number) => min + Math.floor(next() * (max - min + 1)),
    pick: <T>(items: readonly T[]) => items[Math.floor(next() * items.length)]!,
    /** Log-normal-ish latency around a median. */
    latency: (median: number) =>
      Math.round(median * Math.exp((next() + next() + next() - 1.5) * 0.9)),
  };
}

const DEMO_KEYS = [
  { name: "checkout-assistant", rpm: 600, budget: 250 },
  { name: "support-copilot", rpm: 300, budget: 120 },
  { name: "internal-analytics", rpm: 120, budget: null },
  { name: "mobile-app", rpm: 900, budget: 400 },
] as const;

const MODELS = [
  { id: "gpt-4o-mini", weight: 30 },
  { id: "gemini-2.5-flash", weight: 22 },
  { id: "claude-3-5-haiku", weight: 14 },
  { id: "gpt-4o", weight: 14 },
  { id: "claude-sonnet-4", weight: 12 },
  { id: "gemini-2.5-pro", weight: 8 },
] as const;

const FAILOVER_TARGET: Record<string, string> = {
  "gpt-4o-mini": "gemini-2.5-flash",
  "gemini-2.5-flash": "gpt-4o-mini",
  "claude-3-5-haiku": "gpt-4o-mini",
  "gpt-4o": "claude-sonnet-4",
  "claude-sonnet-4": "gpt-4o",
  "gemini-2.5-pro": "gpt-4o",
};

const PII_WEIGHTS = [
  ["EMAIL", 40],
  ["PHONE", 30],
  ["CREDIT_CARD", 8],
  ["PAN", 8],
  ["AADHAAR", 5],
  ["IP_ADDRESS", 6],
  ["API_KEY", 3],
] as const;

export interface SeedOptions {
  days?: number;
  /** Average requests per day across all demo keys. */
  requestsPerDay?: number;
  now?: Date;
  tenant?: string;
}

export interface SeedResult {
  seeded: boolean;
  keys: number;
  logs: number;
}

export async function hasDemoData(db: Db, tenant = DEMO_TENANT): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM request_logs WHERE tenant = $1 LIMIT 1", [tenant]);
  return rows.length > 0;
}

export async function isRequestLogEmpty(db: Db): Promise<boolean> {
  const { rows } = await db.query("SELECT 1 FROM request_logs LIMIT 1");
  return rows.length === 0;
}

/**
 * Populates the "demo" tenant with virtual keys and `days` of time-distributed request logs
 * (cache hits, PII redactions, failovers, errors). Idempotent: does nothing if demo logs exist,
 * and deterministic ids make concurrent runs collapse via ON CONFLICT.
 */
export async function seedDemoData(db: Db, opts: SeedOptions = {}): Promise<SeedResult> {
  const tenant = opts.tenant ?? DEMO_TENANT;
  if (await hasDemoData(db, tenant)) return { seeded: false, keys: 0, logs: 0 };
  const days = opts.days ?? 7;
  const perDay = opts.requestsPerDay ?? 1200;
  const now = opts.now ?? new Date();
  const r = rng(20251222);
  const catalog = new ModelCatalog();

  const keyIds: string[] = [];
  for (const k of DEMO_KEYS) {
    const id = demoUuid(`${tenant}:key:${k.name}`);
    keyIds.push(id);
    await db.query(
      `INSERT INTO virtual_keys (id, name, tenant, key_prefix, key_hash, rpm_limit, monthly_budget_usd, metadata, created_at, last_used_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
       ON CONFLICT DO NOTHING`,
      [
        id,
        k.name,
        tenant,
        `ag-live-demo…${id.slice(-4)}`,
        // Demo keys have no usable secret: the hash is of a value that is never issued.
        createHash("sha256").update(`aegis-demo-unissued:${id}`).digest("hex"),
        k.rpm,
        k.budget,
        { demo: true },
        new Date(now.getTime() - (days + 3) * 86_400_000),
        now,
      ],
    );
  }

  const totalWeight = MODELS.reduce((n, m) => n + m.weight, 0);
  const pickModel = () => {
    let x = r.next() * totalWeight;
    for (const m of MODELS) if ((x -= m.weight) < 0) return m.id;
    return MODELS[0].id;
  };
  const piiTotal = PII_WEIGHTS.reduce((n, [, w]) => n + w, 0);
  const pickPii = () => {
    let x = r.next() * piiTotal;
    for (const [t, w] of PII_WEIGHTS) if ((x -= w) < 0) return t;
    return "EMAIL";
  };

  const events: TelemetryEvent[] = [];
  const start = now.getTime() - days * 86_400_000;
  let seq = 0;
  for (let hour = 0; hour < days * 24; hour++) {
    const hourStart = start + hour * 3_600_000;
    const local = new Date(hourStart).getUTCHours();
    // Business-hours peak (UTC+5:30 office day), quieter weekends.
    const diurnal = 0.35 + 0.65 * Math.max(0, Math.sin(((local + 5.5 - 6) / 16) * Math.PI));
    const weekend = [0, 6].includes(new Date(hourStart).getUTCDay()) ? 0.55 : 1;
    const count = Math.round((perDay / 24) * diurnal * weekend * (0.8 + 0.4 * r.next()) * 1.6);
    for (let i = 0; i < count; i++) {
      const ts = new Date(hourStart + Math.floor(r.next() * 3_600_000));
      const requested = pickModel();
      const policy = r.pick<RoutingPolicy>([
        "passthrough",
        "passthrough",
        "balanced",
        "cost-optimized",
        "high-accuracy",
      ]);
      const roll = r.next();
      const cache: TelemetryEvent["cache"] =
        roll < 0.17 ? "hit-exact" : roll < 0.26 ? "hit-semantic" : roll < 0.3 ? "bypass" : "miss";
      const statusRoll = r.next();
      const status: TelemetryEvent["status"] =
        cache.startsWith("hit") || statusRoll > 0.045
          ? "success"
          : statusRoll < 0.015
            ? "rate_limited"
            : statusRoll < 0.025
              ? "blocked"
              : "error";
      // Cost-aware routing downgrades some requests to a cheaper model.
      const routed =
        policy === "cost-optimized" && ["gpt-4o", "claude-sonnet-4"].includes(requested)
          ? "gpt-4o-mini"
          : policy === "balanced" && requested === "gemini-2.5-pro" && r.next() < 0.6
            ? "gemini-2.5-flash"
            : requested;
      const failover = status === "success" && cache === "miss" && r.next() < 0.035;
      const servedBy = failover ? FAILOVER_TARGET[routed]! : routed;
      const spec = catalog.resolve(servedBy)!;
      const requestedSpec = catalog.resolve(requested)!;
      const usage = {
        prompt_tokens: r.int(40, 1800),
        completion_tokens: r.int(15, 650),
      };
      const piiCount = r.next() < 0.32 ? r.int(1, 4) : 0;
      const piiTypes: Record<string, number> = {};
      for (let p = 0; p < piiCount; p++) {
        const t = pickPii();
        piiTypes[t] = (piiTypes[t] ?? 0) + 1;
      }
      const isHit = cache === "hit-exact" || cache === "hit-semantic";
      const ok = status === "success";
      const upstream = ok && !isHit ? r.latency(spec.tier === "frontier" ? 1900 : 750) : null;
      const overhead = isHit ? 1 + r.next() * 3 : 2 + r.next() * 6;
      const latency = isHit
        ? Math.round(overhead + r.next() * 4)
        : (upstream ?? r.latency(status === "error" ? 2500 : 5)) + Math.round(overhead);
      const stream = r.next() < 0.45;
      const cost = ok && !isHit ? costUsd(spec, usage) : 0;
      const saved = isHit
        ? costUsd(spec, usage)
        : ok && routed !== requested
          ? Math.max(0, costUsd(requestedSpec, usage) - cost)
          : 0;
      const attempts: TelemetryEvent["attempts"] = failover
        ? [
            {
              provider: catalog.resolve(routed)!.provider,
              model: routed,
              status: r.pick([429, 503, 503, 529]),
              error: "upstream unavailable",
            },
            { provider: spec.provider, model: servedBy, status: 200 },
          ]
        : ok && !isHit
          ? [{ provider: spec.provider, model: servedBy, status: 200 }]
          : status === "error"
            ? [{ provider: spec.provider, model: servedBy, status: 502, error: "upstream error" }]
            : [];
      events.push({
        id: demoUuid(`${tenant}:log:${seq++}`),
        ts: ts.toISOString(),
        keyId: r.pick(keyIds),
        tenant,
        endpoint: r.next() < 0.06 ? "embeddings" : "chat.completions",
        requestedModel: requested,
        routedModel: ok ? servedBy : status === "error" ? servedBy : null,
        provider: ok || status === "error" ? (spec.provider as ProviderId) : null,
        routingPolicy: policy,
        complexity: Number(r.next().toFixed(2)),
        stream,
        status,
        httpStatus:
          status === "success"
            ? 200
            : status === "rate_limited"
              ? 429
              : status === "blocked"
                ? 400
                : 502,
        errorCode:
          status === "rate_limited"
            ? "rate_limit_exceeded_requests"
            : status === "blocked"
              ? "pii_detected"
              : status === "error"
                ? "upstream_unavailable"
                : null,
        cache: ok ? cache : "bypass",
        latencyMs: latency,
        upstreamLatencyMs: upstream,
        ttfbMs: stream && upstream ? Math.round(upstream * 0.25) : null,
        overheadMs: Math.round(overhead * 100) / 100,
        promptTokens: ok ? usage.prompt_tokens : 0,
        completionTokens: ok ? usage.completion_tokens : 0,
        costUsd: cost,
        costSavedUsd: saved,
        piiMode: (status === "blocked" ? "block" : "redact-and-restore") as PiiMode,
        piiCount: status === "blocked" ? Math.max(1, piiCount) : piiCount,
        piiTypes: status === "blocked" && piiCount === 0 ? { EMAIL: 1 } : piiTypes,
        failovers: failover ? 1 : 0,
        attempts,
      });
    }
  }

  let logs = 0;
  for (let i = 0; i < events.length; i += 500) {
    logs += await insertRequestLogs(db, events.slice(i, i + 500));
  }
  return { seeded: true, keys: keyIds.length, logs };
}
