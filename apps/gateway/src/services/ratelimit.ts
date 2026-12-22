import type { Redis } from "ioredis";

const WINDOW_MS = 60_000;

/**
 * Sliding-window counter (Cloudflare-style): weight the previous fixed window by its overlap
 * with the sliding window. O(1) memory per key, accurate to within a few percent.
 * KEYS: rpm_curr, rpm_prev, tpm_curr, tpm_prev
 * ARGV: rpm_limit (0 = unlimited), tpm_limit (0 = unlimited), tpm_estimate, window_ms, now_ms
 * Returns: { allowed(1|0), reason(0 ok,1 rpm,2 tpm), rpm_used, tpm_used }
 */
const SCRIPT = `
local rpm_limit = tonumber(ARGV[1])
local tpm_limit = tonumber(ARGV[2])
local estimate = tonumber(ARGV[3])
local window = tonumber(ARGV[4])
local now = tonumber(ARGV[5])
local weight = (window - (now % window)) / window
local function used(curr, prev)
  return (tonumber(redis.call('GET', prev) or '0') * weight) + tonumber(redis.call('GET', curr) or '0')
end
local rpm_used = used(KEYS[1], KEYS[2])
local tpm_used = used(KEYS[3], KEYS[4])
if rpm_limit > 0 and rpm_used + 1 > rpm_limit then
  return {0, 1, math.floor(rpm_used), math.floor(tpm_used)}
end
if tpm_limit > 0 and tpm_used + estimate > tpm_limit then
  return {0, 2, math.floor(rpm_used), math.floor(tpm_used)}
end
redis.call('INCR', KEYS[1])
redis.call('PEXPIRE', KEYS[1], window * 2)
return {1, 0, math.floor(rpm_used + 1), math.floor(tpm_used)}
`;

export interface RateLimitDecision {
  allowed: boolean;
  reason?: "rpm" | "tpm";
  retryAfterSeconds: number;
  headers: Record<string, string>;
}

export class RateLimiter {
  constructor(private readonly redis: Redis) {
    redis.defineCommand("aegisRateLimit", { numberOfKeys: 4, lua: SCRIPT });
  }

  private keys(keyId: string, now: number) {
    const idx = Math.floor(now / WINDOW_MS);
    // Hash tag keeps all keys for one virtual key in the same Redis Cluster slot.
    const p = `aegis:rl:{${keyId}}`;
    return {
      rpmCurr: `${p}:rpm:${idx}`,
      rpmPrev: `${p}:rpm:${idx - 1}`,
      tpmCurr: `${p}:tpm:${idx}`,
      tpmPrev: `${p}:tpm:${idx - 1}`,
    };
  }

  async check(
    keyId: string,
    limits: { rpm: number | null; tpm: number | null },
    estimatedTokens: number,
  ): Promise<RateLimitDecision> {
    if (!limits.rpm && !limits.tpm) return { allowed: true, retryAfterSeconds: 0, headers: {} };
    const now = Date.now();
    const k = this.keys(keyId, now);
    const [allowed, reason, rpmUsed, tpmUsed] = (await (
      this.redis as unknown as AegisRedis
    ).aegisRateLimit(
      k.rpmCurr,
      k.rpmPrev,
      k.tpmCurr,
      k.tpmPrev,
      limits.rpm ?? 0,
      limits.tpm ?? 0,
      estimatedTokens,
      WINDOW_MS,
      now,
    )) as [number, number, number, number];
    const reset = Math.max(1, Math.ceil((WINDOW_MS - (now % WINDOW_MS)) / 1000));
    const headers: Record<string, string> = {};
    if (limits.rpm) {
      headers["x-ratelimit-limit-requests"] = String(limits.rpm);
      headers["x-ratelimit-remaining-requests"] = String(Math.max(0, limits.rpm - rpmUsed));
      headers["x-ratelimit-reset-requests"] = `${reset}s`;
    }
    if (limits.tpm) {
      headers["x-ratelimit-limit-tokens"] = String(limits.tpm);
      headers["x-ratelimit-remaining-tokens"] = String(Math.max(0, limits.tpm - tpmUsed));
      headers["x-ratelimit-reset-tokens"] = `${reset}s`;
    }
    if (allowed === 1) return { allowed: true, retryAfterSeconds: 0, headers };
    return {
      allowed: false,
      reason: reason === 1 ? "rpm" : "tpm",
      retryAfterSeconds: reset,
      headers: { ...headers, "retry-after": String(reset) },
    };
  }

  /** Account actual token usage once known. */
  async recordTokens(keyId: string, tokens: number): Promise<void> {
    if (tokens <= 0) return;
    const { tpmCurr } = this.keys(keyId, Date.now());
    await this.redis
      .multi()
      .incrby(tpmCurr, Math.round(tokens))
      .pexpire(tpmCurr, WINDOW_MS * 2)
      .exec();
  }
}

interface AegisRedis {
  aegisRateLimit(...args: Array<string | number>): Promise<unknown>;
}
