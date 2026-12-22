import type { Db } from "@aegis/db";
import { monthToDateSpend } from "@aegis/db";
import type { Redis } from "ioredis";
import { GatewayError } from "../errors.js";

const MICRO = 1_000_000;

/**
 * Budgets are hard caps, so they fail closed: when Redis (where spend is counted) is
 * unavailable, budgeted keys are refused rather than served with uncounted spend.
 */
export const budgetUnavailable = () =>
  new GatewayError(
    503,
    "Budget enforcement is temporarily unavailable for this key. Retry shortly.",
    "service_unavailable",
    "budget_unavailable",
    { "retry-after": "5" },
  );
const TTL_SECONDS = 40 * 24 * 3600;

const INCR_IF_EXISTS = `
if redis.call('EXISTS', KEYS[1]) == 1 then
  return redis.call('INCRBY', KEYS[1], ARGV[1])
end
return nil
`;

// Admits a request only if its estimated cost fits in the remaining budget, and holds that
// estimate against the counter so concurrent requests cannot jointly overshoot the cap.
const RESERVE = `
local v = redis.call('GET', KEYS[1])
if not v then return nil end
local spent = tonumber(v)
local est = tonumber(ARGV[2])
if spent + est > tonumber(ARGV[1]) then return {0, spent} end
return {1, redis.call('INCRBY', KEYS[1], est)}
`;

/** A cost estimate held against a key's monthly spend until the request settles. */
export interface Reservation {
  counter: string;
  micro: number;
}

/**
 * Hard monthly USD caps. Spend is tracked in Redis (integer micro-dollars) and lazily
 * seeded from Postgres on a cold cache, so it survives Redis restarts.
 */
export class BudgetGuard {
  constructor(
    private readonly redis: Redis,
    private readonly db: Db,
  ) {
    redis.defineCommand("aegisIncrIfExists", { numberOfKeys: 1, lua: INCR_IF_EXISTS });
    redis.defineCommand("aegisBudgetReserve", { numberOfKeys: 1, lua: RESERVE });
  }

  private key(keyId: string, d = new Date()): string {
    return `aegis:spend:{${keyId}}:${d.toISOString().slice(0, 7)}`;
  }

  async spentUsd(keyId: string): Promise<number> {
    const k = this.key(keyId);
    const v = await this.redis.get(k);
    if (v !== null) return Number(v) / MICRO;
    const fromDb = await monthToDateSpend(this.db, keyId);
    await this.redis.set(k, Math.round(fromDb * MICRO), "EX", TTL_SECONDS, "NX");
    return Number((await this.redis.get(k)) ?? 0) / MICRO;
  }

  async check(
    keyId: string,
    budgetUsd: number | null,
  ): Promise<{ allowed: boolean; spentUsd: number }> {
    if (budgetUsd == null) return { allowed: true, spentUsd: 0 };
    const spentUsd = await this.spentUsd(keyId);
    return { allowed: spentUsd < budgetUsd, spentUsd };
  }

  /**
   * Reserves `estimateUsd` if it fits in the remaining budget. Returns null for keys
   * without a budget. Settle every reservation exactly once with `settle`.
   */
  async reserve(
    keyId: string,
    budgetUsd: number | null,
    estimateUsd: number,
  ): Promise<{ allowed: boolean; spentUsd: number; reservation: Reservation | null }> {
    if (budgetUsd == null) return { allowed: true, spentUsd: 0, reservation: null };
    const counter = this.key(keyId);
    const micro = Math.max(0, Math.ceil(estimateUsd * MICRO));
    const run = () =>
      (
        this.redis as unknown as {
          aegisBudgetReserve(
            k: string,
            budget: number,
            est: number,
          ): Promise<[number, number] | null>;
        }
      ).aegisBudgetReserve(counter, Math.floor(budgetUsd * MICRO), micro);
    let res = await run();
    if (res === null) {
      await this.spentUsd(keyId); // seed the counter from Postgres, then retry
      res = await run();
    }
    if (res === null) throw new Error("budget counter unavailable");
    const [ok, spent] = res;
    return ok === 1
      ? { allowed: true, spentUsd: (spent - micro) / MICRO, reservation: { counter, micro } }
      : { allowed: false, spentUsd: spent / MICRO, reservation: null };
  }

  /** Replaces a reservation with the actual cost (0 refunds it). */
  async settle(reservation: Reservation, actualUsd: number): Promise<void> {
    const delta = Math.ceil(Math.max(0, actualUsd) * MICRO) - reservation.micro;
    if (delta === 0) return;
    await (
      this.redis as unknown as { aegisIncrIfExists(k: string, v: number): Promise<unknown> }
    ).aegisIncrIfExists(reservation.counter, delta);
  }

  async record(keyId: string, costUsd: number): Promise<void> {
    if (costUsd <= 0) return;
    await (
      this.redis as unknown as { aegisIncrIfExists(k: string, v: number): Promise<unknown> }
    ).aegisIncrIfExists(this.key(keyId), Math.ceil(costUsd * MICRO));
  }
}
