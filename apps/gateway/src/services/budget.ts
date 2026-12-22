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

  async record(keyId: string, costUsd: number): Promise<void> {
    if (costUsd <= 0) return;
    await (
      this.redis as unknown as { aegisIncrIfExists(k: string, v: number): Promise<unknown> }
    ).aegisIncrIfExists(this.key(keyId), Math.ceil(costUsd * MICRO));
  }
}
