"use client";

import { useEffect, useRef, useState } from "react";
import { Badge, ErrorBanner, PageHeader } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { aegisHeaders, readChatStream } from "@/lib/sse";

const SAMPLE =
  "Hi, I'm Priya. Email me at priya.sharma@example.com or call +91 98765 43210. My card is 4111 1111 1111 1111 and PAN ABCPE1234F. Summarize this in one line.";

interface Meta {
  status: number;
  headers: Record<string, string>;
  ms: number;
}

export default function PlaygroundPage() {
  const models = useApi<{ data: Array<{ id: string; available: boolean }> }>("models");
  const [key, setKey] = useState("");
  const [model, setModel] = useState("auto");
  const [policy, setPolicy] = useState("balanced");
  const [piiMode, setPiiMode] = useState("redact-and-restore");
  const [cache, setCache] = useState("default");
  const [stream, setStream] = useState(true);
  const [outage, setOutage] = useState(false);
  const [prompt, setPrompt] = useState(SAMPLE);
  const [redacted, setRedacted] = useState("");
  const [output, setOutput] = useState("");
  const [meta, setMeta] = useState<Meta | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);

  useEffect(() => setKey(localStorage.getItem("aegis.playground.key") ?? ""), []);
  useEffect(() => {
    const t = setTimeout(async () => {
      if (!prompt.trim()) return setRedacted("");
      try {
        const r = await api<{ redacted: string }>("pii/preview", {
          method: "POST",
          body: JSON.stringify({ text: prompt }),
        });
        setRedacted(piiMode === "off" ? prompt : r.redacted);
      } catch {
        /* preview is best-effort */
      }
    }, 250);
    return () => clearTimeout(t);
  }, [prompt, piiMode]);

  const run = async () => {
    localStorage.setItem("aegis.playground.key", key);
    abort.current?.abort();
    abort.current = new AbortController();
    setBusy(true);
    setError(null);
    setOutput("");
    setMeta(null);
    const t0 = performance.now();
    try {
      const res = await fetch("/api/playground", {
        method: "POST",
        signal: abort.current.signal,
        headers: {
          "content-type": "application/json",
          "x-playground-key": key,
          "x-aegis-routing-policy": policy,
          "x-aegis-pii-mode": piiMode,
          "x-aegis-cache-control": cache,
          ...(outage ? { "x-aegis-simulate-outage": "true" } : {}),
        },
        body: JSON.stringify({ model, stream, messages: [{ role: "user", content: prompt }] }),
      });
      setMeta({ status: res.status, headers: aegisHeaders(res.headers), ms: 0 });
      if (!res.ok) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      }
      if (stream && res.body) {
        await readChatStream(res.body, (d) => setOutput((o) => o + d));
      } else {
        const body = await res.json();
        setOutput(body.choices?.[0]?.message?.content ?? "");
      }
      setMeta((m) => (m ? { ...m, ms: Math.round(performance.now() - t0) } : m));
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const select = (label: string, value: string, set: (v: string) => void, options: string[]) => (
    <div>
      <label className="label">{label}</label>
      <select className="input" value={value} onChange={(e) => set(e.target.value)}>
        {options.map((o) => (
          <option key={o}>{o}</option>
        ))}
      </select>
    </div>
  );

  return (
    <>
      <PageHeader
        title="Playground"
        subtitle="See exactly what reaches the provider and what comes back to your app."
      />
      <div className="card mb-4 grid gap-4 md:grid-cols-6">
        <div className="md:col-span-2">
          <label className="label">Virtual key</label>
          <input
            className="input font-mono"
            type="password"
            value={key}
            onChange={(e) => setKey(e.target.value)}
            placeholder="ag-live-…"
          />
        </div>
        {select("Model", model, setModel, [
          "auto",
          ...(models.data?.data ?? []).filter((m) => m.available).map((m) => m.id),
        ])}
        {select("Routing", policy, setPolicy, [
          "passthrough",
          "balanced",
          "cost-optimized",
          "high-accuracy",
        ])}
        {select("PII mode", piiMode, setPiiMode, [
          "redact-and-restore",
          "redact-only",
          "block",
          "off",
        ])}
        {select("Cache", cache, setCache, ["default", "bypass", "force-refresh"])}
      </div>
      <ErrorBanner error={error} />
      <div className="grid gap-4 xl:grid-cols-2">
        <div className="card flex flex-col">
          <div className="mb-2 text-sm font-medium text-white">Your prompt</div>
          <textarea
            className="input min-h-48 flex-1 font-mono"
            value={prompt}
            onChange={(e) => setPrompt(e.target.value)}
          />
          <div className="mt-4 mb-2 flex items-center justify-between text-sm font-medium text-white">
            <span>What the provider sees</span>
            {piiMode === "block" && redacted !== prompt && (
              <Badge color="red">will be blocked</Badge>
            )}
          </div>
          <pre
            className="min-h-24 whitespace-pre-wrap rounded-lg border border-ink-700 bg-ink-950 p-3 font-mono text-sm text-amber-200"
            data-testid="redacted-preview"
          >
            {redacted}
          </pre>
          <div className="mt-4 flex items-center gap-3">
            <button className="btn-primary" disabled={busy || !key || !prompt.trim()} onClick={run}>
              {busy ? "Running…" : "Send"}
            </button>
            {busy && (
              <button className="btn-ghost" onClick={() => abort.current?.abort()}>
                Stop
              </button>
            )}
            <label className="flex items-center gap-2 text-sm text-ink-400">
              <input
                type="checkbox"
                checked={stream}
                onChange={(e) => setStream(e.target.checked)}
              />{" "}
              Stream
            </label>
            <label
              className="flex items-center gap-2 text-sm text-ink-400"
              title="Requires an ag-test- key. The primary model fails with 503 and the gateway fails over; the shared circuit breaker is not affected."
            >
              <input
                type="checkbox"
                role="switch"
                checked={outage}
                onChange={(e) => setOutage(e.target.checked)}
              />{" "}
              Simulate Provider Outage (503)
            </label>
          </div>
        </div>
        <div className="card flex flex-col">
          <div className="mb-2 text-sm font-medium text-white">Response returned to your app</div>
          <pre
            className="min-h-48 flex-1 whitespace-pre-wrap rounded-lg border border-ink-700 bg-ink-950 p-3 font-mono text-sm text-emerald-200"
            data-testid="response-output"
          >
            {output}
          </pre>
          {meta && (
            <div className="mt-4 flex flex-wrap gap-2 text-xs">
              <Badge color={meta.status < 400 ? "green" : "red"}>HTTP {meta.status}</Badge>
              {meta.ms > 0 && <Badge>{meta.ms} ms</Badge>}
              {Object.entries(meta.headers)
                .filter(([k]) => k !== "request-id")
                .map(([k, v]) => (
                  <Badge
                    key={k}
                    color={
                      k === "cache" && v.startsWith("hit")
                        ? "blue"
                        : k === "failovers" && v !== "0"
                          ? "amber"
                          : "gray"
                    }
                  >
                    {k}: {v}
                  </Badge>
                ))}
            </div>
          )}
        </div>
      </div>
    </>
  );
}
