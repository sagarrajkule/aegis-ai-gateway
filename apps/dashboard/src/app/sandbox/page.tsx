"use client";

import Link from "next/link";
import { useRef, useState } from "react";
import { Badge, ErrorBanner } from "@/components/ui";
import { aegisHeaders, readChatStream } from "@/lib/sse";

const SAMPLE =
  "Hi, I'm Priya. Email me at priya.sharma@example.com or call +91 98765 43210. Summarize this in one line.";

const SHOWN = ["model", "provider", "pii-redacted", "failovers", "cache", "sandbox-remaining"];

export default function SandboxPage() {
  const [prompt, setPrompt] = useState(SAMPLE);
  const [outage, setOutage] = useState(false);
  const [output, setOutput] = useState("");
  const [meta, setMeta] = useState<{ status: number; headers: Record<string, string> } | null>(
    null,
  );
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const abort = useRef<AbortController | null>(null);

  const run = async () => {
    abort.current?.abort();
    abort.current = new AbortController();
    setBusy(true);
    setError(null);
    setOutput("");
    setMeta(null);
    try {
      const res = await fetch("/api/sandbox", {
        method: "POST",
        signal: abort.current.signal,
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ prompt, simulateOutage: outage }),
      });
      setMeta({ status: res.status, headers: aegisHeaders(res.headers) });
      if (!res.ok || !res.body) {
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error?.message ?? `HTTP ${res.status}`);
      }
      await readChatStream(res.body, (d) => setOutput((o) => o + d));
    } catch (e) {
      if ((e as Error).name !== "AbortError") setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const failovers = Number(meta?.headers.failovers ?? 0);
  return (
    <main className="mx-auto max-w-4xl px-6 py-10">
      <div className="mb-6 flex items-start justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold text-white">AegisAI Gateway sandbox</h1>
          <p className="mt-1 text-sm text-ink-400">
            Your prompt is PII-redacted before it reaches the model and restored in the reply. Each
            visitor gets a small hourly quota, short answers and low-cost models.
          </p>
        </div>
        <Link href="/login" className="btn-ghost shrink-0">
          Operator login
        </Link>
      </div>
      <ErrorBanner error={error} />
      <div className="card">
        <label className="label" htmlFor="sandbox-prompt">
          Prompt
        </label>
        <textarea
          id="sandbox-prompt"
          className="input min-h-32 font-mono"
          maxLength={4000}
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
        />
        <div className="mt-4 flex flex-wrap items-center gap-4">
          <button className="btn-primary" disabled={busy || !prompt.trim()} onClick={run}>
            {busy ? "Running…" : "Send"}
          </button>
          {busy && (
            <button className="btn-ghost" onClick={() => abort.current?.abort()}>
              Stop
            </button>
          )}
          <label className="flex items-center gap-2 text-sm text-ink-300">
            <input
              type="checkbox"
              role="switch"
              checked={outage}
              onChange={(e) => setOutage(e.target.checked)}
            />
            Simulate Provider Outage (503)
          </label>
        </div>
      </div>
      <div className="card mt-4">
        <div className="mb-2 text-sm font-medium text-white">Response</div>
        <pre
          className="min-h-32 whitespace-pre-wrap rounded-lg border border-ink-700 bg-ink-950 p-3 font-mono text-sm text-emerald-200"
          data-testid="sandbox-output"
        >
          {output}
        </pre>
        {meta && (
          <div className="mt-4 flex flex-wrap gap-2 text-xs">
            <Badge color={meta.status < 400 ? "green" : "red"}>HTTP {meta.status}</Badge>
            {failovers > 0 && <Badge color="amber">failover triggered</Badge>}
            {SHOWN.filter((k) => meta.headers[k] != null).map((k) => (
              <Badge key={k}>
                {k}: {meta.headers[k]}
              </Badge>
            ))}
          </div>
        )}
      </div>
    </main>
  );
}
