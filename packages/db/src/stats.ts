import type { Db } from "./pool.js";

export const STAT_RANGES = {
  "1h": { interval: "1 hour", bucket: "1 minute" },
  "24h": { interval: "24 hours", bucket: "30 minutes" },
  "7d": { interval: "7 days", bucket: "6 hours" },
  "30d": { interval: "30 days", bucket: "1 day" },
} as const;
export type StatRange = keyof typeof STAT_RANGES;

export interface OverviewStats {
  requests: number;
  errors: number;
  blocked: number;
  rateLimited: number;
  cacheHitsExact: number;
  cacheHitsSemantic: number;
  latencyP50: number | null;
  latencyP95: number | null;
  latencyP99: number | null;
  overheadP95: number | null;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  costSavedUsd: number;
  piiRedactions: number;
  failovers: number;
  piiByType: Record<string, number>;
}

export async function overviewStats(
  db: Db,
  range: StatRange,
  keyId?: string,
): Promise<OverviewStats> {
  const { interval } = STAT_RANGES[range];
  const params = [interval, keyId ?? null];
  const where = `created_at >= now() - $1::interval AND ($2::uuid IS NULL OR key_id = $2)`;
  const [main, pii] = await Promise.all([
    db.query(
      `SELECT
         count(*)::int                                                   AS requests,
         count(*) FILTER (WHERE status = 'error')::int                   AS errors,
         count(*) FILTER (WHERE status = 'blocked')::int                 AS blocked,
         count(*) FILTER (WHERE status = 'rate_limited')::int            AS rate_limited,
         count(*) FILTER (WHERE cache_status = 'hit-exact')::int         AS cache_exact,
         count(*) FILTER (WHERE cache_status = 'hit-semantic')::int      AS cache_semantic,
         percentile_cont(0.50) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'success') AS p50,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'success') AS p95,
         percentile_cont(0.99) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'success') AS p99,
         percentile_cont(0.95) WITHIN GROUP (ORDER BY overhead_ms) FILTER (WHERE overhead_ms IS NOT NULL) AS overhead_p95,
         COALESCE(sum(prompt_tokens), 0)::bigint                         AS prompt_tokens,
         COALESCE(sum(completion_tokens), 0)::bigint                     AS completion_tokens,
         COALESCE(sum(cost_usd), 0)                                      AS cost,
         COALESCE(sum(cost_saved_usd), 0)                                AS cost_saved,
         COALESCE(sum(pii_count), 0)::bigint                             AS pii,
         COALESCE(sum(failovers), 0)::bigint                             AS failovers
       FROM request_logs WHERE ${where}`,
      params,
    ),
    db.query<{ type: string; n: number }>(
      `SELECT t.key AS type, sum(t.value::int)::int AS n
         FROM request_logs, jsonb_each_text(pii_types) AS t
        WHERE ${where}
        GROUP BY t.key ORDER BY n DESC`,
      params,
    ),
  ]);
  const r = main.rows[0];
  const round = (v: number | null) => (v == null ? null : Math.round(v * 10) / 10);
  return {
    requests: r.requests,
    errors: r.errors,
    blocked: r.blocked,
    rateLimited: r.rate_limited,
    cacheHitsExact: r.cache_exact,
    cacheHitsSemantic: r.cache_semantic,
    latencyP50: round(r.p50),
    latencyP95: round(r.p95),
    latencyP99: round(r.p99),
    overheadP95: round(r.overhead_p95),
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    costUsd: r.cost,
    costSavedUsd: r.cost_saved,
    piiRedactions: r.pii,
    failovers: r.failovers,
    piiByType: Object.fromEntries(pii.rows.map((p) => [p.type, p.n])),
  };
}

export interface TimeseriesPoint {
  ts: string;
  requests: number;
  errors: number;
  cacheHits: number;
  latencyP50: number | null;
  latencyP95: number | null;
  costUsd: number;
  costSavedUsd: number;
  piiRedactions: number;
}

export async function timeseriesStats(
  db: Db,
  range: StatRange,
  keyId?: string,
): Promise<TimeseriesPoint[]> {
  const { interval, bucket } = STAT_RANGES[range];
  const { rows } = await db.query(
    `WITH buckets AS (
       SELECT generate_series(
         date_bin($2::interval, now() - $1::interval, TIMESTAMPTZ '2000-01-01'),
         date_bin($2::interval, now(), TIMESTAMPTZ '2000-01-01'),
         $2::interval) AS ts
     ), agg AS (
       SELECT date_bin($2::interval, created_at, TIMESTAMPTZ '2000-01-01') AS ts,
              count(*)::int AS requests,
              count(*) FILTER (WHERE status <> 'success')::int AS errors,
              count(*) FILTER (WHERE cache_status LIKE 'hit-%')::int AS cache_hits,
              percentile_cont(0.50) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'success') AS p50,
              percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) FILTER (WHERE status = 'success') AS p95,
              COALESCE(sum(cost_usd), 0) AS cost,
              COALESCE(sum(cost_saved_usd), 0) AS cost_saved,
              COALESCE(sum(pii_count), 0)::int AS pii
         FROM request_logs
        WHERE created_at >= now() - $1::interval AND ($3::uuid IS NULL OR key_id = $3)
        GROUP BY 1
     )
     SELECT b.ts, COALESCE(a.requests, 0) AS requests, COALESCE(a.errors, 0) AS errors,
            COALESCE(a.cache_hits, 0) AS cache_hits, a.p50, a.p95,
            COALESCE(a.cost, 0) AS cost, COALESCE(a.cost_saved, 0) AS cost_saved, COALESCE(a.pii, 0) AS pii
       FROM buckets b LEFT JOIN agg a ON a.ts = b.ts
      ORDER BY b.ts`,
    [interval, bucket, keyId ?? null],
  );
  return rows.map((r) => ({
    ts: r.ts.toISOString(),
    requests: r.requests,
    errors: r.errors,
    cacheHits: r.cache_hits,
    latencyP50: r.p50 == null ? null : Math.round(r.p50),
    latencyP95: r.p95 == null ? null : Math.round(r.p95),
    costUsd: r.cost,
    costSavedUsd: r.cost_saved,
    piiRedactions: r.pii,
  }));
}

export interface ModelBreakdown {
  model: string;
  provider: string | null;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyP95: number | null;
  errorRate: number;
}

export async function modelBreakdown(
  db: Db,
  range: StatRange,
  keyId?: string,
): Promise<ModelBreakdown[]> {
  const { rows } = await db.query(
    `SELECT COALESCE(routed_model, requested_model) AS model, provider,
            count(*)::int AS requests,
            COALESCE(sum(prompt_tokens), 0)::bigint AS prompt_tokens,
            COALESCE(sum(completion_tokens), 0)::bigint AS completion_tokens,
            COALESCE(sum(cost_usd), 0) AS cost,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95,
            avg(CASE WHEN status = 'error' THEN 1 ELSE 0 END)::float AS error_rate
       FROM request_logs
      WHERE created_at >= now() - $1::interval AND ($2::uuid IS NULL OR key_id = $2)
      GROUP BY 1, 2 ORDER BY requests DESC LIMIT 50`,
    [STAT_RANGES[range].interval, keyId ?? null],
  );
  return rows.map((r) => ({
    model: r.model,
    provider: r.provider,
    requests: r.requests,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    costUsd: r.cost,
    latencyP95: r.p95 == null ? null : Math.round(r.p95),
    errorRate: r.error_rate,
  }));
}

export interface KeyUsage {
  keyId: string;
  name: string;
  tenant: string;
  requests: number;
  costUsd: number;
  monthToDateUsd: number;
  monthlyBudgetUsd: number | null;
}

export async function keyUsage(db: Db, range: StatRange): Promise<KeyUsage[]> {
  const { rows } = await db.query(
    `SELECT k.id, k.name, k.tenant, k.monthly_budget_usd,
            count(l.id) FILTER (WHERE l.created_at >= now() - $1::interval)::int AS requests,
            COALESCE(sum(l.cost_usd) FILTER (WHERE l.created_at >= now() - $1::interval), 0) AS cost,
            COALESCE(sum(l.cost_usd) FILTER (
              WHERE l.created_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'), 0) AS mtd
       FROM virtual_keys k
       LEFT JOIN request_logs l ON l.key_id = k.id
             AND l.created_at >= LEAST(now() - $1::interval, date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc')
      WHERE k.status = 'active'
      GROUP BY k.id ORDER BY cost DESC, requests DESC`,
    [STAT_RANGES[range].interval],
  );
  return rows.map((r) => ({
    keyId: r.id,
    name: r.name,
    tenant: r.tenant,
    requests: r.requests,
    costUsd: r.cost,
    monthToDateUsd: r.mtd,
    monthlyBudgetUsd: r.monthly_budget_usd,
  }));
}
