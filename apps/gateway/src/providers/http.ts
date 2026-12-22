import type { ProviderId } from "@aegis/core";
import { UpstreamError } from "./types.js";

export async function postJson(
  provider: ProviderId,
  url: string,
  headers: Record<string, string>,
  body: unknown,
  signal: AbortSignal,
): Promise<Response> {
  let res: Response;
  try {
    res = await fetch(url, {
      method: "POST",
      headers: { "content-type": "application/json", ...headers },
      body: JSON.stringify(body),
      signal,
    });
  } catch (err) {
    const e = err as Error;
    const reason =
      e.name === "TimeoutError" ? "timed out" : e.name === "AbortError" ? "aborted" : e.message;
    throw new UpstreamError(provider, null, `${provider} request failed: ${reason}`);
  }
  if (!res.ok) {
    const text = await res.text().catch(() => "");
    let parsed: unknown = text;
    try {
      parsed = JSON.parse(text);
    } catch {
      /* keep raw text */
    }
    throw new UpstreamError(
      provider,
      res.status,
      `${provider} returned HTTP ${res.status}: ${extractMessage(parsed)}`,
      parsed,
    );
  }
  return res;
}

function extractMessage(body: unknown): string {
  if (body && typeof body === "object") {
    const b = body as { error?: { message?: string } | string; message?: string };
    if (typeof b.error === "object" && b.error?.message) return b.error.message;
    if (typeof b.error === "string") return b.error;
    if (b.message) return b.message;
  }
  return typeof body === "string" ? body.slice(0, 500) : "unknown error";
}

export function nowSeconds(): number {
  return Math.floor(Date.now() / 1000);
}

export function randomId(prefix: string): string {
  return `${prefix}${crypto.randomUUID().replace(/-/g, "").slice(0, 24)}`;
}
