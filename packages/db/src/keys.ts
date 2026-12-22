import { createHash, randomBytes } from "node:crypto";
import type { PiiMode, RoutingPolicy } from "@aegis/core";
import type { Db } from "./pool.js";

export interface VirtualKey {
  id: string;
  name: string;
  tenant: string;
  keyPrefix: string;
  status: "active" | "revoked";
  rpmLimit: number | null;
  tpmLimit: number | null;
  monthlyBudgetUsd: number | null;
  allowedModels: string[];
  routingPolicy: RoutingPolicy | null;
  piiMode: PiiMode | null;
  metadata: Record<string, unknown>;
  expiresAt: string | null;
  lastUsedAt: string | null;
  createdAt: string;
  updatedAt: string;
  revokedAt: string | null;
}

export interface VirtualKeyInput {
  name: string;
  tenant?: string;
  rpmLimit?: number | null;
  tpmLimit?: number | null;
  monthlyBudgetUsd?: number | null;
  allowedModels?: string[];
  routingPolicy?: RoutingPolicy | null;
  piiMode?: PiiMode | null;
  metadata?: Record<string, unknown>;
  expiresAt?: string | null;
}

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** 32 base62 chars ≈ 190 bits of entropy. */
export function generateVirtualKey(env: "live" | "test" = "live"): string {
  const bytes = randomBytes(48);
  let out = "";
  for (const b of bytes) {
    // Rejection sampling avoids modulo bias (248 = 4 * 62).
    if (b < 248) out += BASE62[b % 62];
    if (out.length === 32) break;
  }
  return out.length === 32 ? `ag-${env}-${out}` : generateVirtualKey(env);
}

/** Keys are high-entropy random secrets, so a fast unsalted SHA-256 is appropriate. */
export function hashVirtualKey(key: string): string {
  return createHash("sha256").update(key).digest("hex");
}

export function keyPrefix(key: string): string {
  return `${key.slice(0, 12)}…${key.slice(-4)}`;
}

interface KeyRow {
  id: string;
  name: string;
  tenant: string;
  key_prefix: string;
  status: "active" | "revoked";
  rpm_limit: number | null;
  tpm_limit: number | null;
  monthly_budget_usd: number | null;
  allowed_models: string[];
  routing_policy: RoutingPolicy | null;
  pii_mode: PiiMode | null;
  metadata: Record<string, unknown>;
  expires_at: Date | null;
  last_used_at: Date | null;
  created_at: Date;
  updated_at: Date;
  revoked_at: Date | null;
}

const iso = (d: Date | null) => (d ? d.toISOString() : null);

function toKey(r: KeyRow): VirtualKey {
  return {
    id: r.id,
    name: r.name,
    tenant: r.tenant,
    keyPrefix: r.key_prefix,
    status: r.status,
    rpmLimit: r.rpm_limit,
    tpmLimit: r.tpm_limit,
    monthlyBudgetUsd: r.monthly_budget_usd,
    allowedModels: r.allowed_models,
    routingPolicy: r.routing_policy,
    piiMode: r.pii_mode,
    metadata: r.metadata,
    expiresAt: iso(r.expires_at),
    lastUsedAt: iso(r.last_used_at),
    createdAt: r.created_at.toISOString(),
    updatedAt: r.updated_at.toISOString(),
    revokedAt: iso(r.revoked_at),
  };
}

export async function createVirtualKey(
  db: Db,
  input: VirtualKeyInput,
  plaintext: string = generateVirtualKey(),
): Promise<{ key: VirtualKey; secret: string }> {
  const { rows } = await db.query<KeyRow>(
    `INSERT INTO virtual_keys
       (name, tenant, key_prefix, key_hash, rpm_limit, tpm_limit, monthly_budget_usd, allowed_models,
        routing_policy, pii_mode, metadata, expires_at)
     VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)
     RETURNING *`,
    [
      input.name,
      input.tenant ?? "default",
      keyPrefix(plaintext),
      hashVirtualKey(plaintext),
      input.rpmLimit ?? null,
      input.tpmLimit ?? null,
      input.monthlyBudgetUsd ?? null,
      input.allowedModels ?? [],
      input.routingPolicy ?? null,
      input.piiMode ?? null,
      input.metadata ?? {},
      input.expiresAt ?? null,
    ],
  );
  return { key: toKey(rows[0]!), secret: plaintext };
}

export async function findKeyByHash(db: Db, hash: string): Promise<VirtualKey | null> {
  const { rows } = await db.query<KeyRow>("SELECT * FROM virtual_keys WHERE key_hash = $1", [hash]);
  return rows[0] ? toKey(rows[0]) : null;
}

export async function getKey(db: Db, id: string): Promise<VirtualKey | null> {
  const { rows } = await db.query<KeyRow>("SELECT * FROM virtual_keys WHERE id = $1", [id]);
  return rows[0] ? toKey(rows[0]) : null;
}

export async function getKeyHash(db: Db, id: string): Promise<string | null> {
  const { rows } = await db.query<{ key_hash: string }>(
    "SELECT key_hash FROM virtual_keys WHERE id = $1",
    [id],
  );
  return rows[0]?.key_hash ?? null;
}

export async function listKeys(
  db: Db,
  opts: { tenant?: string; includeRevoked?: boolean } = {},
): Promise<VirtualKey[]> {
  const { rows } = await db.query<KeyRow>(
    `SELECT * FROM virtual_keys
      WHERE ($1::text IS NULL OR tenant = $1) AND ($2 OR status = 'active')
      ORDER BY created_at DESC`,
    [opts.tenant ?? null, opts.includeRevoked ?? true],
  );
  return rows.map(toKey);
}

const UPDATABLE: Record<keyof VirtualKeyInput, string> = {
  name: "name",
  tenant: "tenant",
  rpmLimit: "rpm_limit",
  tpmLimit: "tpm_limit",
  monthlyBudgetUsd: "monthly_budget_usd",
  allowedModels: "allowed_models",
  routingPolicy: "routing_policy",
  piiMode: "pii_mode",
  metadata: "metadata",
  expiresAt: "expires_at",
};

export async function updateKey(
  db: Db,
  id: string,
  patch: Partial<VirtualKeyInput>,
): Promise<VirtualKey | null> {
  const sets: string[] = [];
  const values: unknown[] = [];
  for (const [field, column] of Object.entries(UPDATABLE)) {
    const value = patch[field as keyof VirtualKeyInput];
    if (value === undefined) continue;
    values.push(value);
    sets.push(`${column} = $${values.length}`);
  }
  if (sets.length === 0) return getKey(db, id);
  values.push(id);
  const { rows } = await db.query<KeyRow>(
    `UPDATE virtual_keys SET ${sets.join(", ")}, updated_at = now() WHERE id = $${values.length} RETURNING *`,
    values,
  );
  return rows[0] ? toKey(rows[0]) : null;
}

export async function revokeKey(db: Db, id: string): Promise<VirtualKey | null> {
  const { rows } = await db.query<KeyRow>(
    `UPDATE virtual_keys SET status = 'revoked', revoked_at = now(), updated_at = now()
      WHERE id = $1 RETURNING *`,
    [id],
  );
  return rows[0] ? toKey(rows[0]) : null;
}

export async function touchKeys(db: Db, usage: Map<string, Date>): Promise<void> {
  if (usage.size === 0) return;
  await db.query(
    `UPDATE virtual_keys k SET last_used_at = GREATEST(COALESCE(k.last_used_at, u.ts), u.ts)
       FROM unnest($1::uuid[], $2::timestamptz[]) AS u(id, ts)
      WHERE k.id = u.id`,
    [[...usage.keys()], [...usage.values()]],
  );
}

/** Month-to-date spend in USD (UTC calendar month). */
export async function monthToDateSpend(db: Db, keyId: string): Promise<number> {
  const { rows } = await db.query<{ spend: number | null }>(
    `SELECT COALESCE(SUM(cost_usd), 0) AS spend FROM request_logs
      WHERE key_id = $1 AND created_at >= date_trunc('month', now() AT TIME ZONE 'utc') AT TIME ZONE 'utc'`,
    [keyId],
  );
  return rows[0]?.spend ?? 0;
}
