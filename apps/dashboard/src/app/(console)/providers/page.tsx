"use client";

import { Badge, ErrorBanner, PageHeader, statusColor } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { fmtTime } from "@/lib/format";

interface Provider {
  id: string;
  configured: boolean;
  circuit: { state: string; recentFailures: number; openUntil: string | null };
  models: string[];
}

interface GatewayConfig {
  defaults: Record<string, string>;
  cache: {
    enabled: boolean;
    ttlSeconds: number;
    semantic: boolean;
    threshold: number;
    embeddings: string;
  };
  circuitBreaker: { failureThreshold: number; windowSeconds: number; cooldownSeconds: number };
}

export default function ProvidersPage() {
  const providers = useApi<{ data: Provider[] }>("providers", 5000);
  const config = useApi<GatewayConfig>("config");
  const reset = async (id: string) => {
    await api(`providers/${id}/reset`, { method: "POST" });
    await providers.reload();
  };
  const c = config.data;
  return (
    <>
      <PageHeader
        title="Providers"
        subtitle="Upstream availability and distributed circuit-breaker state (refreshes every 5s)."
      />
      <ErrorBanner error={providers.error} />
      <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
        {(providers.data?.data ?? []).map((p) => (
          <div key={p.id} className="card">
            <div className="flex items-center justify-between">
              <div className="text-lg font-semibold capitalize text-white">{p.id}</div>
              {p.configured ? (
                <Badge color={statusColor(p.circuit.state)}>circuit {p.circuit.state}</Badge>
              ) : (
                <Badge>not configured</Badge>
              )}
            </div>
            <div className="mt-3 text-xs text-ink-400">
              {p.circuit.recentFailures} recent failures
              {p.circuit.openUntil && ` · open until ${fmtTime(p.circuit.openUntil)}`}
            </div>
            <div className="mt-3 flex flex-wrap gap-1">
              {p.models.map((m) => (
                <Badge key={m}>{m}</Badge>
              ))}
            </div>
            {p.configured && p.circuit.state !== "closed" && (
              <button className="btn-ghost mt-4 w-full" onClick={() => reset(p.id)}>
                Reset circuit
              </button>
            )}
          </div>
        ))}
      </div>
      {c && (
        <div className="card mt-6 grid gap-6 text-sm md:grid-cols-3">
          <div>
            <div className="label">Defaults</div>
            {Object.entries(c.defaults).map(([k, v]) => (
              <div key={k}>
                {k}: <span className="text-white">{v}</span>
              </div>
            ))}
          </div>
          <div>
            <div className="label">Cache</div>
            <div>
              exact:{" "}
              <span className="text-white">
                {c.cache.enabled ? `on (TTL ${c.cache.ttlSeconds}s)` : "off"}
              </span>
            </div>
            <div>
              semantic:{" "}
              <span className="text-white">
                {c.cache.semantic
                  ? `on (cosine ≥ ${c.cache.threshold}, ${c.cache.embeddings})`
                  : "off"}
              </span>
            </div>
          </div>
          <div>
            <div className="label">Circuit breaker</div>
            <div>
              trip after <span className="text-white">{c.circuitBreaker.failureThreshold}</span>{" "}
              failures in {c.circuitBreaker.windowSeconds}s
            </div>
            <div>
              cooldown <span className="text-white">{c.circuitBreaker.cooldownSeconds}s</span>
            </div>
          </div>
        </div>
      )}
    </>
  );
}
