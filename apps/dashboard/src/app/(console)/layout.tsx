import type { ReactNode } from "react";
import { Nav } from "@/components/nav";

export default function ConsoleLayout({ children }: { children: ReactNode }) {
  return (
    <div className="flex min-h-screen">
      <Nav />
      <main className="min-w-0 flex-1 px-8 py-8">{children}</main>
    </div>
  );
}
