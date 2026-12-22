export function gatewayUrl(): string {
  return (process.env.GATEWAY_URL ?? "http://localhost:8080").replace(/\/$/, "");
}

export function adminKey(): string {
  const key = process.env.ADMIN_API_KEY;
  if (!key) throw new Error("ADMIN_API_KEY is not configured for the dashboard");
  return key;
}

/** Headers safe to relay from the gateway back to the browser. */
export function relayHeaders(src: Headers): Headers {
  const out = new Headers();
  src.forEach((v, k) => {
    if (
      k === "content-type" ||
      k === "retry-after" ||
      k.startsWith("x-aegis-") ||
      k.startsWith("x-ratelimit-") ||
      k === "x-request-id"
    )
      out.set(k, v);
  });
  return out;
}
