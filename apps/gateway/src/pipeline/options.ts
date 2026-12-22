import type { CacheControl, PiiMode, RoutingPolicy } from "@aegis/core";
import { CACHE_CONTROLS, PII_MODES, ROUTING_POLICIES } from "@aegis/core";
import type { VirtualKey } from "@aegis/db";
import type { Config } from "../config.js";
import { errors } from "../errors.js";

export interface RequestOptions {
  policy: RoutingPolicy;
  piiMode: PiiMode;
  cacheControl: CacheControl;
}

function headerEnum<T extends string>(
  headers: Headers,
  name: string,
  allowed: readonly T[],
): T | undefined {
  const v = headers.get(name)?.trim().toLowerCase();
  if (!v) return undefined;
  if (!(allowed as readonly string[]).includes(v)) {
    throw errors.badRequest(
      `Invalid ${name} header '${v}'. Expected one of: ${allowed.join(", ")}.`,
      "invalid_header",
    );
  }
  return v as T;
}

/**
 * Precedence: routing & cache = header > key default > gateway default.
 * PII mode set on a key is a governance control and cannot be overridden by clients.
 */
export function resolveOptions(headers: Headers, key: VirtualKey, config: Config): RequestOptions {
  const policyHeader = headerEnum(headers, "x-aegis-routing-policy", ROUTING_POLICIES);
  const piiHeader = headerEnum(headers, "x-aegis-pii-mode", PII_MODES);
  const cacheHeader = headerEnum(headers, "x-aegis-cache-control", CACHE_CONTROLS);
  return {
    policy: policyHeader ?? key.routingPolicy ?? config.DEFAULT_ROUTING_POLICY,
    piiMode: key.piiMode ?? piiHeader ?? config.DEFAULT_PII_MODE,
    cacheControl: config.CACHE_ENABLED ? (cacheHeader ?? config.DEFAULT_CACHE_CONTROL) : "bypass",
  };
}
