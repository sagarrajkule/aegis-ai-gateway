import type { CacheStatus, PiiMode, ProviderId, RoutingPolicy } from "./types.js";

export const TELEMETRY_STREAM = "aegis:telemetry";

/** One record per gateway request. Published to Redis Streams, persisted by the worker. */
export interface TelemetryEvent {
  id: string;
  ts: string;
  keyId: string | null;
  tenant: string | null;
  endpoint: "chat.completions" | "embeddings";
  requestedModel: string;
  routedModel: string | null;
  provider: ProviderId | null;
  routingPolicy: RoutingPolicy | null;
  complexity: number | null;
  stream: boolean;
  status: "success" | "error" | "blocked" | "rate_limited";
  httpStatus: number;
  errorCode: string | null;
  cache: CacheStatus;
  latencyMs: number;
  upstreamLatencyMs: number | null;
  ttfbMs: number | null;
  overheadMs: number | null;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  costSavedUsd: number;
  piiMode: PiiMode;
  piiCount: number;
  piiTypes: Record<string, number>;
  failovers: number;
  attempts: Array<{ provider: ProviderId; model: string; status: number | null; error?: string }>;
}
