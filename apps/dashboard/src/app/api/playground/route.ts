import { gatewayUrl, relayHeaders } from "@/lib/gateway";

export const dynamic = "force-dynamic";

/** Relays playground requests (including SSE) to the gateway using the virtual key chosen in the UI. */
export async function POST(req: Request) {
  const key = req.headers.get("x-playground-key");
  if (!key) return Response.json({ error: { message: "Enter a virtual key" } }, { status: 400 });
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
  };
  for (const h of [
    "x-aegis-routing-policy",
    "x-aegis-pii-mode",
    "x-aegis-cache-control",
    "x-aegis-simulate-outage",
  ]) {
    const v = req.headers.get(h);
    if (v) headers[h] = v;
  }
  try {
    const upstream = await fetch(`${gatewayUrl()}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: await req.text(),
      cache: "no-store",
      signal: req.signal,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: relayHeaders(upstream.headers),
    });
  } catch (err) {
    return Response.json(
      { error: { message: `Gateway unreachable: ${(err as Error).message}` } },
      { status: 502 },
    );
  }
}
