"use client";

import { Fragment, useEffect, useState } from "react";
import { Badge, Empty, ErrorBanner, PageHeader, cacheColor, statusColor } from "@/components/ui";
import { api } from "@/lib/api";
import { fmtInt, fmtMs, fmtTime, fmtUsd } from "@/lib/format";

interface Log {
  id: string;
  createdAt: string;
  keyName: string | null;
  endpoint: string;
  requestedModel: string;
  routedModel: string | null;
  provider: string | null;
  routingPolicy: string | null;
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
  piiCount: number;
  piiTypes: Record<string, number>;
  failovers: number;
  attempts: Array<{ provider: string; model: string; status: number | null; error?: string }>;
}

export default function LogsPage() {
  const [status, setStatus] = useState("");
  const [model, setModel] = useState("");
  const [rows, setRows] = useState<Log[]>([]);
  const [cursor, setCursor] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = async (before?: string) => {
    setLoading(true);
    const q = new URLSearchParams({ limit: "50" });
    if (status) q.set("status", status);
    if (model.trim()) q.set("model", model.trim());
    if (before) q.set("before", before);
    try {
      const res = await api<{ data: Log[]; next_cursor: string | null }>(`logs?${q}`);
      setRows((prev) => (before ? [...prev, ...res.data] : res.data));
      setCursor(res.next_cursor);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setLoading(false);
    }
  };

  useEffect(() => {
    void load();
  }, [status]);

  return (
    <>
      <PageHeader
        title="Request logs"
        subtitle="Metadata only: prompts and responses are never stored."
        actions={
          <>
            <select
              className="input w-40"
              value={status}
              onChange={(e) => setStatus(e.target.value)}
            >
              <option value="">All statuses</option>
              <option value="success">success</option>
              <option value="error">error</option>
              <option value="blocked">blocked</option>
              <option value="rate_limited">rate_limited</option>
            </select>
            <form
              onSubmit={(e) => {
                e.preventDefault();
                void load();
              }}
            >
              <input
                className="input w-48"
                placeholder="Filter by model"
                value={model}
                onChange={(e) => setModel(e.target.value)}
              />
            </form>
            <button className="btn-ghost" onClick={() => load()}>
              Refresh
            </button>
          </>
        }
      />
      <ErrorBanner error={error} />
      <div className="card overflow-x-auto p-0">
        <table className="w-full">
          <thead className="border-b border-ink-700">
            <tr>
              {[
                "Time",
                "Key",
                "Model",
                "Status",
                "Cache",
                "Latency",
                "Tokens",
                "Cost / saved",
                "PII",
                "",
              ].map((h) => (
                <th key={h} className="table-th">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-800">
            {rows.map((r) => (
              <Fragment key={r.id}>
                <tr
                  className="cursor-pointer hover:bg-ink-800/40"
                  onClick={() => setOpen(open === r.id ? null : r.id)}
                >
                  <td className="table-td text-xs text-ink-400">{fmtTime(r.createdAt)}</td>
                  <td className="table-td">{r.keyName ?? "—"}</td>
                  <td className="table-td">
                    <span className="text-white">{r.routedModel ?? r.requestedModel}</span>
                    {r.routedModel && r.routedModel !== r.requestedModel && (
                      <span className="ml-1 text-xs text-ink-400">← {r.requestedModel}</span>
                    )}
                  </td>
                  <td className="table-td">
                    <Badge color={statusColor(r.status)}>
                      {r.httpStatus} {r.status}
                    </Badge>
                  </td>
                  <td className="table-td">
                    <Badge color={cacheColor(r.cacheStatus)}>{r.cacheStatus}</Badge>
                  </td>
                  <td className="table-td">{fmtMs(r.latencyMs)}</td>
                  <td className="table-td">{fmtInt(r.promptTokens + r.completionTokens)}</td>
                  <td className="table-td text-xs">
                    {fmtUsd(r.costUsd)}
                    {r.costSavedUsd > 0 && (
                      <span className="text-aegis-400"> / {fmtUsd(r.costSavedUsd)}</span>
                    )}
                  </td>
                  <td className="table-td">
                    {r.piiCount > 0 ? <Badge color="amber">{r.piiCount}</Badge> : "—"}
                  </td>
                  <td className="table-td text-xs text-ink-400">
                    {r.failovers > 0 && `${r.failovers} failover`}
                  </td>
                </tr>
                {open === r.id && (
                  <tr className="bg-ink-950/60">
                    <td colSpan={10} className="px-5 py-4 text-xs">
                      <div className="grid gap-4 md:grid-cols-3">
                        <div className="space-y-1">
                          <div>
                            Request id: <span className="font-mono text-white">{r.id}</span>
                          </div>
                          <div>
                            Endpoint: {r.endpoint}
                            {r.stream && " (stream)"}
                          </div>
                          <div>
                            Routing: {r.routingPolicy ?? "—"} → {r.provider ?? "—"}
                          </div>
                          <div>
                            TTFB {fmtMs(r.ttfbMs)} · overhead {fmtMs(r.overheadMs)}
                          </div>
                          {r.errorCode && <div className="text-red-300">Error: {r.errorCode}</div>}
                        </div>
                        <div>
                          <div className="label">PII entities</div>
                          {Object.entries(r.piiTypes).map(([t, n]) => (
                            <div key={t}>
                              {t}: {n}
                            </div>
                          ))}
                          {!r.piiCount && <div>none</div>}
                        </div>
                        <div>
                          <div className="label">Upstream attempts</div>
                          {r.attempts.map((a, i) => (
                            <div key={i}>
                              {i + 1}. {a.provider}/{a.model}: {a.status ?? "skipped"}{" "}
                              {a.error && <span className="text-ink-400">({a.error})</span>}
                            </div>
                          ))}
                          {!r.attempts.length && <div>none (served by gateway)</div>}
                        </div>
                      </div>
                    </td>
                  </tr>
                )}
              </Fragment>
            ))}
          </tbody>
        </table>
        {!loading && !rows.length && <Empty>No requests yet.</Empty>}
      </div>
      {cursor && (
        <div className="mt-4 text-center">
          <button className="btn-ghost" disabled={loading} onClick={() => load(cursor)}>
            Load more
          </button>
        </div>
      )}
    </>
  );
}
