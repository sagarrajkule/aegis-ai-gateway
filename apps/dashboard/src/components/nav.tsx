"use client";

import Link from "next/link";
import { usePathname, useRouter } from "next/navigation";

const LINKS = [
  { href: "/", label: "Overview" },
  { href: "/playground", label: "Playground" },
  { href: "/logs", label: "Request logs" },
  { href: "/keys", label: "Virtual keys" },
  { href: "/providers", label: "Providers" },
];

export function Nav() {
  const pathname = usePathname();
  const router = useRouter();
  const logout = async () => {
    await fetch("/api/auth/logout", { method: "POST" });
    router.push("/login");
  };
  return (
    <aside className="flex w-60 shrink-0 flex-col border-r border-ink-700 bg-ink-900">
      <div className="flex items-center gap-2 px-5 py-5">
        <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-aegis-500 font-bold text-ink-950">
          A
        </div>
        <div>
          <div className="text-sm font-semibold text-white">AegisAI</div>
          <div className="text-xs text-ink-400">Control plane</div>
        </div>
      </div>
      <nav className="flex-1 space-y-1 px-3">
        {LINKS.map((l) => {
          const active = l.href === "/" ? pathname === "/" : pathname.startsWith(l.href);
          return (
            <Link
              key={l.href}
              href={l.href}
              className={`block rounded-lg px-3 py-2 text-sm ${active ? "bg-ink-800 font-medium text-white" : "text-ink-400 hover:bg-ink-800 hover:text-ink-200"}`}
            >
              {l.label}
            </Link>
          );
        })}
      </nav>
      <button
        onClick={logout}
        className="m-3 rounded-lg px-3 py-2 text-left text-sm text-ink-400 hover:bg-ink-800 hover:text-ink-200"
      >
        Sign out
      </button>
    </aside>
  );
}
