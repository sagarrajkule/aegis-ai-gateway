import type { ReactNode } from "react";

export function PageHeader({
  title,
  subtitle,
  actions,
}: {
  title: string;
  subtitle?: string;
  actions?: ReactNode;
}) {
  return (
    <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
      <div>
        <h1 className="text-2xl font-semibold text-white">{title}</h1>
        {subtitle && <p className="mt-1 text-sm text-ink-400">{subtitle}</p>}
      </div>
      {actions && <div className="flex items-center gap-2">{actions}</div>}
    </div>
  );
}

export function Stat({
  label,
  value,
  hint,
  accent,
}: {
  label: string;
  value: ReactNode;
  hint?: ReactNode;
  accent?: boolean;
}) {
  return (
    <div className="card">
      <div className="text-xs font-medium uppercase tracking-wide text-ink-400">{label}</div>
      <div className={`mt-2 text-2xl font-semibold ${accent ? "text-aegis-400" : "text-white"}`}>
        {value}
      </div>
      {hint && <div className="mt-1 text-xs text-ink-400">{hint}</div>}
    </div>
  );
}

const BADGE: Record<string, string> = {
  green: "bg-emerald-500/10 text-emerald-300 border-emerald-500/30",
  red: "bg-red-500/10 text-red-300 border-red-500/30",
  amber: "bg-amber-500/10 text-amber-300 border-amber-500/30",
  blue: "bg-sky-500/10 text-sky-300 border-sky-500/30",
  gray: "bg-ink-800 text-ink-200 border-ink-600",
};

export function Badge({
  children,
  color = "gray",
}: {
  children: ReactNode;
  color?: keyof typeof BADGE;
}) {
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-xs font-medium ${BADGE[color]}`}
    >
      {children}
    </span>
  );
}

export function statusColor(status: string): keyof typeof BADGE {
  if (status === "success" || status === "active" || status === "closed") return "green";
  if (status === "blocked" || status === "rate_limited" || status === "half-open") return "amber";
  if (status === "error" || status === "revoked" || status === "open") return "red";
  return "gray";
}

export function cacheColor(cache: string): keyof typeof BADGE {
  if (cache.startsWith("hit")) return "blue";
  return "gray";
}

export function ErrorBanner({ error }: { error: string | null }) {
  if (!error) return null;
  return (
    <div className="mb-4 rounded-lg border border-red-500/30 bg-red-500/10 px-4 py-3 text-sm text-red-200">
      {error}
    </div>
  );
}

export function Empty({ children }: { children: ReactNode }) {
  return <div className="py-10 text-center text-sm text-ink-400">{children}</div>;
}
