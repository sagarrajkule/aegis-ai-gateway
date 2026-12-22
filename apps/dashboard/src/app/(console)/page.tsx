"use client";

import { useState } from "react";
import {
  Area,
  AreaChart,
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  Line,
  LineChart,
  ResponsiveContainer,
  Tooltip,
  XAxis,
  YAxis,
} from "recharts";
import { ErrorBanner, PageHeader, Stat } from "@/components/ui";
import { useApi } from "@/lib/api";
import { fmtInt, fmtMs, fmtPct, fmtUsd } from "@/lib/format";

interface Overview {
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
interface Point {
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
interface ModelRow {
  model: string;
  provider: string | null;
  requests: number;
  promptTokens: number;
  completionTokens: number;
  costUsd: number;
  latencyP95: number | null;
  errorRate: number;
}

const RANGES = ["1h", "24h", "7d", "30d"] as const;
const axis = { stroke: "#8a93a8", fontSize: 11 };
const tooltip = {
  contentStyle: { background: "#0f131c", border: "1px solid #323a4d", borderRadius: 8 },
};

export default function OverviewPage() {
  const [range, setRange] = useState<(typeof RANGES)[number]>("24h");
  const overview = useApi<Overview>(`stats/overview?range=${range}`, 10_000);
  const series = useApi<{ data: Point[] }>(`stats/timeseries?range=${range}`, 10_000);
  const models = useApi<{ data: ModelRow[] }>(`stats/models?range=${range}`, 30_000);
  const o = overview.data;
  const hits = o ? o.cacheHitsExact + o.cacheHitsSemantic : 0;
  const tick = (ts: string) => {
    const d = new Date(ts);
    return range === "1h" || range === "24h"
      ? d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
      : d.toLocaleDateString([], { month: "short", day: "numeric" });
  };
  const points = (series.data?.data ?? []).map((p) => ({ ...p, label: tick(p.ts) }));

  return (
    <>
      <PageHeader
        title="Overview"
        subtitle="Live gateway telemetry (auto-refreshing)"
        actions={RANGES.map((r) => (
          <button
            key={r}
            onClick={() => setRange(r)}
            className={r === range ? "btn-primary py-1.5" : "btn-ghost py-1.5"}
          >
            {r}
          </button>
        ))}
      />
      <ErrorBanner error={overview.error} />
      <div className="grid grid-cols-2 gap-4 lg:grid-cols-4">
        <Stat
          label="Requests"
          value={fmtInt(o?.requests)}
          hint={
            o ? `${fmtInt(o.errors)} errors · ${fmtInt(o.rateLimited)} rate-limited` : undefined
          }
        />
        <Stat
          label="Cost saved"
          accent
          value={fmtUsd(o?.costSavedUsd)}
          hint={o ? `spent ${fmtUsd(o.costUsd)}` : undefined}
        />
        <Stat
          label="Cache hit rate"
          value={o && o.requests ? fmtPct(hits / o.requests) : "—"}
          hint={
            o
              ? `${fmtInt(o.cacheHitsExact)} exact · ${fmtInt(o.cacheHitsSemantic)} semantic`
              : undefined
          }
        />
        <Stat
          label="PII redacted"
          value={fmtInt(o?.piiRedactions)}
          hint={o ? `${fmtInt(o.blocked)} requests blocked` : undefined}
        />
        <Stat
          label="Latency p50 / p95"
          value={o ? `${fmtMs(o.latencyP50)} / ${fmtMs(o.latencyP95)}` : "—"}
          hint={o ? `p99 ${fmtMs(o.latencyP99)}` : undefined}
        />
        <Stat
          label="Gateway overhead p95"
          value={fmtMs(o?.overheadP95)}
          hint="time spent inside Aegis"
        />
        <Stat
          label="Tokens"
          value={o ? fmtInt(o.promptTokens + o.completionTokens) : "—"}
          hint={o ? `${fmtInt(o.promptTokens)} in · ${fmtInt(o.completionTokens)} out` : undefined}
        />
        <Stat label="Failovers" value={fmtInt(o?.failovers)} hint="cross-provider retries" />
      </div>

      <div className="mt-6 grid gap-4 xl:grid-cols-2">
        <div className="card h-80">
          <div className="mb-3 text-sm font-medium text-white">Traffic</div>
          <ResponsiveContainer width="100%" height="90%">
            <AreaChart data={points}>
              <CartesianGrid stroke="#222938" vertical={false} />
              <XAxis dataKey="label" {...axis} />
              <YAxis {...axis} allowDecimals={false} />
              <Tooltip {...tooltip} />
              <Legend />
              <Area
                type="monotone"
                dataKey="requests"
                stroke="#2dd4bf"
                fill="#2dd4bf33"
                name="requests"
              />
              <Area
                type="monotone"
                dataKey="cacheHits"
                stroke="#38bdf8"
                fill="#38bdf833"
                name="cache hits"
              />
              <Area
                type="monotone"
                dataKey="errors"
                stroke="#f87171"
                fill="#f8717133"
                name="errors"
              />
            </AreaChart>
          </ResponsiveContainer>
        </div>
        <div className="card h-80">
          <div className="mb-3 text-sm font-medium text-white">Latency (ms)</div>
          <ResponsiveContainer width="100%" height="90%">
            <LineChart data={points}>
              <CartesianGrid stroke="#222938" vertical={false} />
              <XAxis dataKey="label" {...axis} />
              <YAxis {...axis} />
              <Tooltip {...tooltip} />
              <Legend />
              <Line
                type="monotone"
                dataKey="latencyP50"
                stroke="#2dd4bf"
                dot={{ r: 2 }}
                connectNulls
                name="p50"
              />
              <Line
                type="monotone"
                dataKey="latencyP95"
                stroke="#fbbf24"
                dot={{ r: 2 }}
                connectNulls
                name="p95"
              />
            </LineChart>
          </ResponsiveContainer>
        </div>
        <div className="card h-80">
          <div className="mb-3 text-sm font-medium text-white">Spend vs. saved (USD)</div>
          <ResponsiveContainer width="100%" height="90%">
            <BarChart data={points}>
              <CartesianGrid stroke="#222938" vertical={false} />
              <XAxis dataKey="label" {...axis} />
              <YAxis {...axis} />
              <Tooltip {...tooltip} formatter={(v) => fmtUsd(Number(v))} />
              <Legend />
              <Bar dataKey="costUsd" fill="#8a93a8" name="spent" />
              <Bar dataKey="costSavedUsd" fill="#2dd4bf" name="saved" />
            </BarChart>
          </ResponsiveContainer>
        </div>
        <div className="card h-80 overflow-auto">
          <div className="mb-3 text-sm font-medium text-white">PII redactions by type</div>
          <div className="space-y-2">
            {Object.entries(o?.piiByType ?? {})
              .sort((a, b) => b[1] - a[1])
              .map(([type, n]) => {
                const max = Math.max(...Object.values(o!.piiByType));
                return (
                  <div key={type}>
                    <div className="flex justify-between text-xs">
                      <span>{type}</span>
                      <span className="text-white">{fmtInt(n)}</span>
                    </div>
                    <div className="mt-1 h-2 rounded bg-ink-800">
                      <div
                        className="h-2 rounded bg-aegis-500"
                        style={{ width: `${(n / max) * 100}%` }}
                      />
                    </div>
                  </div>
                );
              })}
            {!Object.keys(o?.piiByType ?? {}).length && (
              <div className="text-sm text-ink-400">No PII detected in this range.</div>
            )}
          </div>
        </div>
      </div>

      <div className="card mt-6 overflow-x-auto p-0">
        <div className="px-5 pt-5 text-sm font-medium text-white">Models</div>
        <table className="mt-3 w-full">
          <thead className="border-b border-ink-700">
            <tr>
              {[
                "Model",
                "Provider",
                "Requests",
                "Tokens in / out",
                "Cost",
                "p95",
                "Error rate",
              ].map((h) => (
                <th key={h} className="table-th">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-800">
            {(models.data?.data ?? []).map((m) => (
              <tr key={m.model}>
                <td className="table-td font-medium text-white">{m.model}</td>
                <td className="table-td">{m.provider ?? "—"}</td>
                <td className="table-td">{fmtInt(m.requests)}</td>
                <td className="table-td">
                  {fmtInt(m.promptTokens)} / {fmtInt(m.completionTokens)}
                </td>
                <td className="table-td">{fmtUsd(m.costUsd)}</td>
                <td className="table-td">{fmtMs(m.latencyP95)}</td>
                <td className="table-td">{fmtPct(m.errorRate)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </>
  );
}
