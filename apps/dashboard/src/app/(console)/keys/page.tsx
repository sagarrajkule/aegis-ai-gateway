"use client";

import { useState, type FormEvent } from "react";
import { Badge, Empty, ErrorBanner, PageHeader, statusColor } from "@/components/ui";
import { api, useApi } from "@/lib/api";
import { fmtTime, fmtUsd } from "@/lib/format";

interface VirtualKey {
  id: string;
  name: string;
  tenant: string;
  keyPrefix: string;
  status: string;
  rpmLimit: number | null;
  tpmLimit: number | null;
  monthlyBudgetUsd: number | null;
  allowedModels: string[];
  routingPolicy: string | null;
  piiMode: string | null;
  lastUsedAt: string | null;
  createdAt: string;
}

interface KeyUsage {
  keyId: string;
  requests: number;
  costUsd: number;
}

const numOrNull = (v: FormDataEntryValue | null) =>
  v === null || String(v).trim() === "" ? null : Number(v);

function CreateKey({ onCreated }: { onCreated: (secret: string) => void }) {
  const [open, setOpen] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: FormEvent<HTMLFormElement>) => {
    e.preventDefault();
    const f = new FormData(e.currentTarget);
    const models = String(f.get("allowedModels") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ secret: string }>("keys", {
        method: "POST",
        body: JSON.stringify({
          name: f.get("name"),
          tenant: f.get("tenant") || undefined,
          environment: f.get("environment"),
          rpmLimit: numOrNull(f.get("rpmLimit")),
          tpmLimit: numOrNull(f.get("tpmLimit")),
          monthlyBudgetUsd: numOrNull(f.get("monthlyBudgetUsd")),
          allowedModels: models,
          routingPolicy: f.get("routingPolicy") || null,
          piiMode: f.get("piiMode") || null,
        }),
      });
      setOpen(false);
      onCreated(res.secret);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!open)
    return (
      <button className="btn-primary" onClick={() => setOpen(true)}>
        Create key
      </button>
    );
  return (
    <div className="fixed inset-0 z-20 flex items-center justify-center bg-black/60 p-4">
      <form onSubmit={submit} className="card w-full max-w-2xl space-y-4">
        <h2 className="text-lg font-semibold text-white">Create virtual key</h2>
        <ErrorBanner error={error} />
        <div className="grid grid-cols-2 gap-4">
          <div>
            <label className="label">Name</label>
            <input
              name="name"
              className="input"
              required
              maxLength={120}
              placeholder="checkout-service"
            />
          </div>
          <div>
            <label className="label">Tenant</label>
            <input name="tenant" className="input" placeholder="default" pattern="[\w.\-]+" />
          </div>
          <div>
            <label className="label">Requests / min</label>
            <input
              name="rpmLimit"
              type="number"
              min={1}
              className="input"
              placeholder="unlimited"
            />
          </div>
          <div>
            <label className="label">Tokens / min</label>
            <input
              name="tpmLimit"
              type="number"
              min={1}
              className="input"
              placeholder="unlimited"
            />
          </div>
          <div>
            <label className="label">Monthly budget (USD)</label>
            <input
              name="monthlyBudgetUsd"
              type="number"
              min={0}
              step="0.01"
              className="input"
              placeholder="unlimited"
            />
          </div>
          <div>
            <label className="label">Environment</label>
            <select name="environment" className="input">
              <option value="live">live (ag-live-)</option>
              <option value="test">test (ag-test-)</option>
            </select>
          </div>
          <div>
            <label className="label">Routing policy</label>
            <select name="routingPolicy" className="input">
              <option value="">gateway default</option>
              <option>passthrough</option>
              <option>balanced</option>
              <option>cost-optimized</option>
              <option>high-accuracy</option>
            </select>
          </div>
          <div>
            <label className="label">PII mode (enforced)</label>
            <select name="piiMode" className="input">
              <option value="">client / gateway default</option>
              <option>redact-and-restore</option>
              <option>redact-only</option>
              <option>block</option>
              <option>off</option>
            </select>
          </div>
          <div className="col-span-2">
            <label className="label">Allowed models (comma separated, empty = all)</label>
            <input
              name="allowedModels"
              className="input"
              placeholder="gpt-4o-mini, gemini-2.5-flash"
            />
          </div>
        </div>
        <div className="flex justify-end gap-2">
          <button type="button" className="btn-ghost" onClick={() => setOpen(false)}>
            Cancel
          </button>
          <button className="btn-primary" disabled={busy}>
            {busy ? "Creating…" : "Create"}
          </button>
        </div>
      </form>
    </div>
  );
}

export default function KeysPage() {
  const [showRevoked, setShowRevoked] = useState(false);
  const keys = useApi<{ data: VirtualKey[] }>(`keys${showRevoked ? "?include_revoked=true" : ""}`);
  const usage = useApi<{ data: KeyUsage[] }>("stats/keys?range=30d");
  const [secret, setSecret] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const usageById = new Map((usage.data?.data ?? []).map((u) => [u.keyId, u]));

  const revoke = async (k: VirtualKey) => {
    if (!confirm(`Revoke "${k.name}"? Applications using it will stop working immediately.`))
      return;
    try {
      await api(`keys/${k.id}`, { method: "DELETE" });
      await keys.reload();
    } catch (err) {
      setError((err as Error).message);
    }
  };

  return (
    <>
      <PageHeader
        title="Virtual keys"
        subtitle="Scoped ag-live- keys with rate limits, budgets, model allow-lists and enforced PII policy."
        actions={
          <>
            <label className="flex items-center gap-2 text-sm text-ink-400">
              <input
                type="checkbox"
                checked={showRevoked}
                onChange={(e) => setShowRevoked(e.target.checked)}
              />{" "}
              Show revoked
            </label>
            <CreateKey
              onCreated={(s) => {
                setSecret(s);
                void keys.reload();
              }}
            />
          </>
        }
      />
      <ErrorBanner error={error ?? keys.error} />
      {secret && (
        <div className="card mb-6 border-aegis-500/40">
          <div className="text-sm font-medium text-white">
            Copy your new key now. It will not be shown again.
          </div>
          <div className="mt-3 flex items-center gap-2">
            <code
              className="flex-1 truncate rounded-lg bg-ink-950 px-3 py-2 font-mono text-sm text-aegis-400"
              data-testid="new-key-secret"
            >
              {secret}
            </code>
            <button className="btn-ghost" onClick={() => navigator.clipboard.writeText(secret)}>
              Copy
            </button>
            <button className="btn-ghost" onClick={() => setSecret(null)}>
              Done
            </button>
          </div>
        </div>
      )}
      <div className="card overflow-x-auto p-0">
        <table className="w-full">
          <thead className="border-b border-ink-700">
            <tr>
              {[
                "Name",
                "Key",
                "Tenant",
                "Status",
                "Limits",
                "Budget (30d spend)",
                "Policy",
                "Last used",
                "",
              ].map((h) => (
                <th key={h} className="table-th">
                  {h}
                </th>
              ))}
            </tr>
          </thead>
          <tbody className="divide-y divide-ink-800">
            {(keys.data?.data ?? []).map((k) => {
              const u = usageById.get(k.id);
              return (
                <tr key={k.id} className="hover:bg-ink-800/40">
                  <td className="table-td font-medium text-white">{k.name}</td>
                  <td className="table-td font-mono text-xs">{k.keyPrefix}</td>
                  <td className="table-td">{k.tenant}</td>
                  <td className="table-td">
                    <Badge color={statusColor(k.status)}>{k.status}</Badge>
                  </td>
                  <td className="table-td text-xs">
                    {k.rpmLimit ?? "∞"} rpm · {k.tpmLimit ?? "∞"} tpm
                  </td>
                  <td className="table-td text-xs">
                    {k.monthlyBudgetUsd == null ? "∞" : fmtUsd(k.monthlyBudgetUsd)} (
                    {fmtUsd(u?.costUsd ?? 0)})
                  </td>
                  <td className="table-td text-xs">
                    {k.routingPolicy ?? "default"} · {k.piiMode ?? "default"}
                  </td>
                  <td className="table-td text-xs text-ink-400">{fmtTime(k.lastUsedAt)}</td>
                  <td className="table-td text-right">
                    {k.status === "active" && (
                      <button className="btn-danger py-1" onClick={() => revoke(k)}>
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {!keys.loading && !keys.data?.data.length && (
          <Empty>No keys yet. Create one to start routing traffic.</Empty>
        )}
      </div>
    </>
  );
}
