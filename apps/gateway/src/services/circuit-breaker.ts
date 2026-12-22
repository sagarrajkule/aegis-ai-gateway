import type { ProviderId } from "@aegis/core";
import type { Redis } from "ioredis";

export type CircuitState = "closed" | "open" | "half-open";

export interface CircuitBreakerOptions {
  failureThreshold: number;
  windowSeconds: number;
  cooldownSeconds: number;
}

/**
 * KEYS: fails, open, halfopen
 * ARGV: now_ms, window_ms, threshold, cooldown_ms
 * Records a failure; trips the breaker when the sliding-window count reaches the threshold,
 * or immediately if the failure was a half-open probe. Returns 1 if the breaker (re)opened.
 */
const RECORD_FAILURE = `
local now = tonumber(ARGV[1])
local window = tonumber(ARGV[2])
local threshold = tonumber(ARGV[3])
local cooldown = tonumber(ARGV[4])
local trip = function()
  redis.call('SET', KEYS[2], now, 'PX', cooldown)
  redis.call('SET', KEYS[3], 1, 'PX', cooldown * 10)
  redis.call('DEL', KEYS[1])
  return 1
end
if redis.call('EXISTS', KEYS[3]) == 1 and redis.call('EXISTS', KEYS[2]) == 0 then
  return trip()
end
redis.call('ZADD', KEYS[1], now, now .. ':' .. math.random(1, 1000000))
redis.call('ZREMRANGEBYSCORE', KEYS[1], 0, now - window)
redis.call('PEXPIRE', KEYS[1], window)
if redis.call('ZCARD', KEYS[1]) >= threshold then
  return trip()
end
return 0
`;

/** Distributed (Redis-backed) circuit breaker shared by all gateway replicas. */
export class CircuitBreaker {
  constructor(
    private readonly redis: Redis,
    private readonly opts: CircuitBreakerOptions,
  ) {
    redis.defineCommand("aegisCbFailure", { numberOfKeys: 3, lua: RECORD_FAILURE });
  }

  private keys(p: ProviderId) {
    const base = `aegis:cb:{${p}}`;
    return {
      fails: `${base}:fails`,
      open: `${base}:open`,
      halfOpen: `${base}:halfopen`,
      probe: `${base}:probe`,
    };
  }

  /** Whether a request may be sent to this provider now. In half-open state only one probe is admitted at a time. */
  async allow(p: ProviderId): Promise<boolean> {
    const k = this.keys(p);
    const [open, halfOpen] = await this.redis.mget(k.open, k.halfOpen);
    if (open) return false;
    if (!halfOpen) return true;
    const acquired = await this.redis.set(k.probe, "1", "PX", 10_000, "NX");
    return acquired === "OK";
  }

  async recordSuccess(p: ProviderId): Promise<void> {
    const k = this.keys(p);
    if (await this.redis.exists(k.halfOpen)) await this.redis.del(k.halfOpen, k.probe, k.fails);
  }

  /** Returns true if this failure opened the circuit. */
  async recordFailure(p: ProviderId): Promise<boolean> {
    const k = this.keys(p);
    const res = await (
      this.redis as unknown as { aegisCbFailure(...a: Array<string | number>): Promise<number> }
    ).aegisCbFailure(
      k.fails,
      k.open,
      k.halfOpen,
      Date.now(),
      this.opts.windowSeconds * 1000,
      this.opts.failureThreshold,
      this.opts.cooldownSeconds * 1000,
    );
    await this.redis.del(k.probe);
    return res === 1;
  }

  async state(
    p: ProviderId,
  ): Promise<{ state: CircuitState; recentFailures: number; openUntil: string | null }> {
    const k = this.keys(p);
    const [[, open], [, pttl], [, halfOpen], [, fails]] = (await this.redis
      .multi()
      .get(k.open)
      .pttl(k.open)
      .exists(k.halfOpen)
      .zcount(k.fails, Date.now() - this.opts.windowSeconds * 1000, "+inf")
      .exec()) as Array<[unknown, unknown]> as [
      [unknown, string | null],
      [unknown, number],
      [unknown, number],
      [unknown, number],
    ];
    if (open)
      return {
        state: "open",
        recentFailures: fails,
        openUntil: new Date(Date.now() + Math.max(0, pttl)).toISOString(),
      };
    return { state: halfOpen ? "half-open" : "closed", recentFailures: fails, openUntil: null };
  }

  async reset(p: ProviderId): Promise<void> {
    const k = this.keys(p);
    await this.redis.del(k.fails, k.open, k.halfOpen, k.probe);
  }
}
