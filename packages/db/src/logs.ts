import type { TelemetryEvent } from "@aegis/core";
import type { Db } from "./pool.js";

const COLUMNS = [
  "id",
  "created_at",
  "key_id",
  "tenant",
  "endpoint",
  "requested_model",
  "routed_model",
  "provider",
  "routing_policy",
  "complexity",
  "stream",
  "status",
  "http_status",
  "error_code",
  "cache_status",
  "latency_ms",
  "upstream_latency_ms",
  "ttfb_ms",
  "overhead_ms",
  "prompt_tokens",
  "completion_tokens",
  "cost_usd",
  "cost_saved_usd",
  "pii_mode",
  "pii_count",
  "pii_types",
  "failovers",
  "attempts",
] as const;

function toRow(e: TelemetryEvent): unknown[] {
  return [
    e.id,
    e.ts,
    e.keyId,
    e.tenant,
    e.endpoint,
    e.requestedModel,
    e.routedModel,
    e.provider,
    e.routingPolicy,
    e.complexity,
    e.stream,
    e.status,
    e.httpStatus,
    e.errorCode,
    e.cache,
    Math.round(e.latencyMs),
    e.upstreamLatencyMs == null ? null : Math.round(e.upstreamLatencyMs),
    e.ttfbMs == null ? null : Math.round(e.ttfbMs),
    e.overheadMs,
    e.promptTokens,
    e.completionTokens,
    e.costUsd,
    e.costSavedUsd,
    e.piiMode,
    e.piiCount,
    JSON.stringify(e.piiTypes ?? {}),
    e.failovers,
    JSON.stringify(e.attempts ?? []),
  ];
}

/** Idempotent multi-row insert (stream redeliveries are ignored via ON CONFLICT). */
export async function insertRequestLogs(db: Db, events: TelemetryEvent[]): Promise<number> {
  // Postgres allows at most 65,535 bind parameters per statement.
  const maxRows = Math.floor(65_535 / COLUMNS.length);
  if (events.length > maxRows) {
    let inserted = 0;
    for (let i = 0; i < events.length; i += maxRows)
      inserted += await insertRequestLogs(db, events.slice(i, i + maxRows));
    return inserted;
  }
  if (events.length === 0) return 0;
  const values: unknown[] = [];
  const tuples: string[] = [];
  for (const e of events) {
    const row = toRow(e);
    const base = values.length;
    values.push(...row);
    tuples.push(`(${row.map((_, i) => `$${base + i + 1}`).join(", ")})`);
  }
  const res = await db.query(
    `INSERT INTO request_logs (${COLUMNS.join(", ")}) VALUES ${tuples.join(", ")} ON CONFLICT (id) DO NOTHING`,
    values,
  );
  return res.rowCount ?? 0;
}

export interface RequestLog {
  id: string;
  createdAt: string;
  keyId: string | null;
  keyName: string | null;
  tenant: string | null;
  endpoint: string;
  requestedModel: string;
  routedModel: string | null;
  provider: string | null;
  routingPolicy: string | null;
  complexity: number | null;
  stream: boolean;
  status: string;
  httpStatus: number;
  errorCode: string | null;
  cacheStatus: string;
  latencyMs: number;
  ttfbMs: number | null;
  overheadMs: number | null;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  costSavedUsd: number;
  piiMode: string | null;
  piiCount: number;
  piiTypes: Record<string, number>;
  failovers: number;
  attempts: unknown[];
}

export interface ListLogsOptions {
  limit?: number;
  /** ISO timestamp cursor: return rows strictly older than this. */
  before?: string;
  keyId?: string;
  status?: string;
  model?: string;
}

export async function listRequestLogs(db: Db, opts: ListLogsOptions = {}): Promise<RequestLog[]> {
  const limit = Math.min(Math.max(opts.limit ?? 50, 1), 500);
  const { rows } = await db.query(
    `SELECT l.*, k.name AS key_name FROM request_logs l
       LEFT JOIN virtual_keys k ON k.id = l.key_id
      WHERE ($1::timestamptz IS NULL OR l.created_at < $1)
        AND ($2::uuid IS NULL OR l.key_id = $2)
        AND ($3::text IS NULL OR l.status = $3)
        AND ($4::text IS NULL OR l.routed_model = $4 OR l.requested_model = $4)
      ORDER BY l.created_at DESC
      LIMIT $5`,
    [opts.before ?? null, opts.keyId ?? null, opts.status ?? null, opts.model ?? null, limit],
  );
  return rows.map((r) => ({
    id: r.id,
    createdAt: r.created_at.toISOString(),
    keyId: r.key_id,
    keyName: r.key_name,
    tenant: r.tenant,
    endpoint: r.endpoint,
    requestedModel: r.requested_model,
    routedModel: r.routed_model,
    provider: r.provider,
    routingPolicy: r.routing_policy,
    complexity: r.complexity,
    stream: r.stream,
    status: r.status,
    httpStatus: r.http_status,
    errorCode: r.error_code,
    cacheStatus: r.cache_status,
    latencyMs: r.latency_ms,
    ttfbMs: r.ttfb_ms,
    overheadMs: r.overhead_ms,
    promptTokens: r.prompt_tokens,
    completionTokens: r.completion_tokens,
    costUsd: r.cost_usd,
    costSavedUsd: r.cost_saved_usd,
    piiMode: r.pii_mode,
    piiCount: r.pii_count,
    piiTypes: r.pii_types,
    failovers: r.failovers,
    attempts: r.attempts,
  }));
}

export async function pruneRequestLogs(db: Db, retentionDays: number): Promise<number> {
  const res = await db.query(
    "DELETE FROM request_logs WHERE created_at < now() - make_interval(days => $1)",
    [retentionDays],
  );
  return res.rowCount ?? 0;
}
