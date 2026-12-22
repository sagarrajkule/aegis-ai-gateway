import type { Db, VirtualKey } from "@aegis/db";
import { findKeyByHash, hashVirtualKey } from "@aegis/db";
import type { Redis } from "ioredis";
import { withRedisDeadline } from "../redis.js";

const KEY_FORMAT = /^ag-(live|test)-[A-Za-z0-9]{20,64}$/;
const CACHE_TTL_SECONDS = 60;
const NEGATIVE_TTL_SECONDS = 10;
const cacheKey = (hash: string) => `aegis:vk:${hash}`;

export function extractApiKey(headers: Headers): string | null {
  const auth = headers.get("authorization");
  if (auth) {
    const m = /^Bearer\s+(.+)$/i.exec(auth.trim());
    if (m) return m[1]!.trim();
  }
  return headers.get("x-api-key") ?? headers.get("api-key");
}

export type AuthResult =
  | { ok: true; key: VirtualKey }
  | { ok: false; reason: "missing" | "malformed" | "unknown" | "revoked" | "expired" };

/** Resolves virtual keys via a short-lived Redis cache in front of Postgres. */
export class KeyAuthenticator {
  constructor(
    private readonly db: Db,
    private readonly redis: Redis,
    private readonly redisTimeoutMs = 200,
  ) {}

  async authenticate(raw: string | null): Promise<AuthResult> {
    if (!raw) return { ok: false, reason: "missing" };
    if (!KEY_FORMAT.test(raw)) return { ok: false, reason: "malformed" };
    const hash = hashVirtualKey(raw);
    const key = await this.lookup(hash);
    if (!key) return { ok: false, reason: "unknown" };
    if (key.status !== "active") return { ok: false, reason: "revoked" };
    if (key.expiresAt && Date.parse(key.expiresAt) <= Date.now())
      return { ok: false, reason: "expired" };
    return { ok: true, key };
  }

  private async lookup(hash: string): Promise<VirtualKey | null> {
    // Redis is only a cache here: when it is unavailable, keys are resolved from Postgres.
    const cached = await withRedisDeadline(this.redis, this.redisTimeoutMs, () =>
      this.redis.get(cacheKey(hash)),
    ).catch(() => null);
    if (cached !== null) return cached === "" ? null : (JSON.parse(cached) as VirtualKey);
    const key = await findKeyByHash(this.db, hash);
    // NX: never overwrite a tombstone written by a concurrent revocation.
    await withRedisDeadline(this.redis, this.redisTimeoutMs, () =>
      this.redis.set(
        cacheKey(hash),
        key ? JSON.stringify(key) : "",
        "EX",
        key ? CACHE_TTL_SECONDS : NEGATIVE_TTL_SECONDS,
        "NX",
      ),
    ).catch(() => undefined);
    return key;
  }

  /** Revocation leaves a negative tombstone so in-flight lookups cannot re-cache the old key. */
  async invalidate(hash: string, revoked = false): Promise<void> {
    if (revoked) await this.redis.set(cacheKey(hash), "", "EX", CACHE_TTL_SECONDS);
    else await this.redis.del(cacheKey(hash));
  }
}
