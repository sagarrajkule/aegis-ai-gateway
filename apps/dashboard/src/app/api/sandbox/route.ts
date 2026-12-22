import { gatewayUrl, relayHeaders } from "@/lib/gateway";

export const dynamic = "force-dynamic";

const MAX_PROMPT_CHARS = 4000;

/**
 * The client IP as seen by the proxy in front of the dashboard. Load balancers and Vercel append
 * the real address as the last X-Forwarded-For entry; earlier entries are client-controlled.
 */
function clientIp(req: Request): string {
  const header = process.env.SANDBOX_CLIENT_IP_HEADER ?? "x-forwarded-for";
  const value = req.headers.get(header) ?? "";
  return (
    value
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean)
      .pop() ?? "unknown"
  );
}

/** Public, unauthenticated demo: relays a single prompt to the gateway with the server-held sandbox key. */
export async function POST(req: Request) {
  const key = process.env.SANDBOX_VIRTUAL_KEY;
  if (!key)
    return Response.json(
      { error: { message: "The public sandbox is not enabled." } },
      { status: 404 },
    );
  const input = (await req.json().catch(() => null)) as {
    prompt?: unknown;
    simulateOutage?: unknown;
  } | null;
  const prompt = typeof input?.prompt === "string" ? input.prompt.trim() : "";
  if (!prompt || prompt.length > MAX_PROMPT_CHARS)
    return Response.json(
      { error: { message: `Enter a prompt of up to ${MAX_PROMPT_CHARS} characters.` } },
      { status: 400 },
    );
  const headers: Record<string, string> = {
    authorization: `Bearer ${key}`,
    "content-type": "application/json",
    "x-aegis-client-ip": clientIp(req),
  };
  if (input?.simulateOutage === true) headers["x-aegis-simulate-outage"] = "true";
  try {
    const upstream = await fetch(`${gatewayUrl()}/v1/chat/completions`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: prompt }],
      }),
      cache: "no-store",
      signal: req.signal,
    });
    return new Response(upstream.body, {
      status: upstream.status,
      headers: relayHeaders(upstream.headers),
    });
  } catch {
    return Response.json({ error: { message: "The sandbox is unavailable." } }, { status: 502 });
  }
}
