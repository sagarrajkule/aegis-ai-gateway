import { adminKey, gatewayUrl, relayHeaders } from "@/lib/gateway";

export const dynamic = "force-dynamic";

type Ctx = { params: Promise<{ path: string[] }> };

/** Server-side proxy to the gateway admin API; the admin key never reaches the browser. */
async function proxy(req: Request, ctx: Ctx): Promise<Response> {
  const { path } = await ctx.params;
  if (path.some((p) => p === ".." || p.includes("/")))
    return new Response("bad path", { status: 400 });
  const url = new URL(req.url);
  const target = `${gatewayUrl()}/admin/${path.map(encodeURIComponent).join("/")}${url.search}`;
  try {
    const upstream = await fetch(target, {
      method: req.method,
      headers: { authorization: `Bearer ${adminKey()}`, "content-type": "application/json" },
      body: req.method === "GET" || req.method === "HEAD" ? undefined : await req.text(),
      cache: "no-store",
      signal: AbortSignal.timeout(15_000),
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: relayHeaders(upstream.headers),
    });
  } catch (err) {
    return Response.json(
      { error: { message: `Gateway unreachable: ${(err as Error).message}`, type: "api_error" } },
      { status: 502 },
    );
  }
}

export { proxy as GET, proxy as POST, proxy as PATCH, proxy as DELETE };
