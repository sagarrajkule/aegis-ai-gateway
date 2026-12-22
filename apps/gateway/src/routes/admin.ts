import { timingSafeEqual, createHash } from "node:crypto";
import { CACHE_CONTROLS, PII_MODES, PII_TYPES, ROUTING_POLICIES, PiiVault } from "@aegis/core";
import type { ProviderId } from "@aegis/core";
import {
  STAT_RANGES,
  createVirtualKey,
  generateVirtualKey,
  getKey,
  getKeyHash,
  keyUsage,
  listKeys,
  listRequestLogs,
  modelBreakdown,
  overviewStats,
  revokeKey,
  timeseriesStats,
  updateKey,
} from "@aegis/db";
import type { StatRange } from "@aegis/db";
import { Hono } from "hono";
import { z } from "zod";
import { errors } from "../errors.js";
import { addModelDetectedPii } from "../services/ner.js";
import { parseZod, readJson } from "../pipeline/chat.js";
import type { AppEnv, Deps } from "../types.js";

const digest = (s: string) => createHash("sha256").update(s).digest();

export function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

const keyFields = {
  name: z.string().trim().min(1).max(120),
  tenant: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[\w.-]+$/, "tenant may contain letters, digits, '_', '-' and '.'"),
  rpmLimit: z.number().int().positive().nullable(),
  tpmLimit: z.number().int().positive().nullable(),
  monthlyBudgetUsd: z.number().nonnegative().nullable(),
  allowedModels: z.array(z.string().min(1)).max(100),
  routingPolicy: z.enum(ROUTING_POLICIES).nullable(),
  piiMode: z.enum(PII_MODES).nullable(),
  metadata: z.record(z.string(), z.unknown()),
  // Zod 4 only accepts "+05:30"-style offsets; normalize "+0530" so both forms stay valid.
  expiresAt: z
    .preprocess(
      (v) => (typeof v === "string" ? v.replace(/([+-]\d{2})(\d{2})$/, "$1:$2") : v),
      z.string().datetime({ offset: true }),
    )
    .nullable(),
};
const createKeySchema = z
  .object(keyFields)
  .partial()
  .required({ name: true })
  .extend({ environment: z.enum(["live", "test"]).optional() })
  .strict();
const updateKeySchema = z.object(keyFields).partial().strict();

function range(v: string | undefined): StatRange {
  if (!v) return "24h";
  if (!(v in STAT_RANGES))
    throw errors.badRequest(
      `range must be one of ${Object.keys(STAT_RANGES).join(", ")}`,
      "invalid_range",
      "range",
    );
  return v as StatRange;
}

export function adminRoutes(deps: Deps) {
  const { db, auth, breaker, providers, cache, catalog, config } = deps;
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const header = c.req.header("authorization") ?? "";
    const token = header.toLowerCase().startsWith("bearer ")
      ? header.slice(7).trim()
      : (c.req.header("x-admin-key") ?? "");
    if (!token || !safeEqual(token, config.ADMIN_API_KEY))
      throw errors.unauthorized("Invalid or missing admin API key.");
    await next();
  });

  const invalidate = async (key: { id: string; status: string }) => {
    const hash = await getKeyHash(db, key.id);
    if (hash) await auth.invalidate(hash, key.status !== "active");
  };

  app.get("/keys", async (c) => {
    const data = await listKeys(db, {
      tenant: c.req.query("tenant"),
      includeRevoked: c.req.query("include_revoked") === "true",
    });
    return c.json({ data });
  });

  app.post("/keys", async (c) => {
    const { environment, ...input } = parseZod(createKeySchema, await readJson(c));
    const { key, secret } = await createVirtualKey(
      db,
      input,
      generateVirtualKey(environment ?? "live"),
    );
    return c.json({ key, secret }, 201);
  });

  app.get("/keys/:id", async (c) => {
    const key = await getKey(db, c.req.param("id")).catch(() => null);
    if (!key) throw errors.notFound("Key not found.");
    return c.json(key);
  });

  app.patch("/keys/:id", async (c) => {
    const patch = parseZod(updateKeySchema, await readJson(c));
    const key = await updateKey(db, c.req.param("id"), patch).catch(() => null);
    if (!key) throw errors.notFound("Key not found.");
    await invalidate(key);
    return c.json(key);
  });

  app.delete("/keys/:id", async (c) => {
    const key = await revokeKey(db, c.req.param("id")).catch(() => null);
    if (!key) throw errors.notFound("Key not found.");
    await invalidate(key);
    return c.json(key);
  });

  app.get("/stats/overview", async (c) =>
    c.json(await overviewStats(db, range(c.req.query("range")), c.req.query("key_id"))),
  );
  app.get("/stats/timeseries", async (c) =>
    c.json({ data: await timeseriesStats(db, range(c.req.query("range")), c.req.query("key_id")) }),
  );
  app.get("/stats/models", async (c) =>
    c.json({ data: await modelBreakdown(db, range(c.req.query("range")), c.req.query("key_id")) }),
  );
  app.get("/stats/keys", async (c) =>
    c.json({ data: await keyUsage(db, range(c.req.query("range"))) }),
  );

  app.get("/logs", async (c) => {
    const limit = Math.min(500, Math.max(1, Number(c.req.query("limit") ?? 50) || 50));
    const data = await listRequestLogs(db, {
      limit,
      before: c.req.query("before"),
      keyId: c.req.query("key_id"),
      status: c.req.query("status"),
      model: c.req.query("model"),
    });
    return c.json({
      data,
      next_cursor: data.length === limit ? data[data.length - 1]!.createdAt : null,
    });
  });

  app.get("/providers", async (c) => {
    const data = await Promise.all(
      providers.all().map(async (p) => ({
        id: p.id,
        configured: p.isConfigured(),
        circuit: await breaker.state(p.id),
        models: catalog.models.filter((m) => m.provider === p.id).map((m) => m.id),
      })),
    );
    return c.json({ data });
  });

  app.post("/providers/:id/reset", async (c) => {
    const id = c.req.param("id") as ProviderId;
    if (!providers.get(id)) throw errors.notFound("Unknown provider.");
    await breaker.reset(id);
    return c.json({ id, circuit: await breaker.state(id) });
  });

  app.get("/models", (c) =>
    c.json({
      data: catalog.models.map((m) => ({ ...m, available: providers.isConfigured(m.provider) })),
    }),
  );

  app.post("/pii/preview", async (c) => {
    const { text } = parseZod(z.object({ text: z.string().max(100_000) }), await readJson(c));
    const vault = new PiiVault(config.piiEntityTypes);
    await addModelDetectedPii(deps, vault, [text], { requestId: c.get("requestId") });
    const entities = vault.detect(text).map((e) => ({
      type: e.type,
      start: e.start,
      end: e.end,
    }));
    const redacted = vault.redact(text);
    return c.json({ redacted, entities, counts: vault.stats });
  });

  app.delete("/cache", async (c) => c.json({ deleted: await cache.flush(c.req.query("tenant")) }));

  app.get("/config", (c) =>
    c.json({
      providers: providers.configured(),
      defaults: {
        routingPolicy: config.DEFAULT_ROUTING_POLICY,
        piiMode: config.DEFAULT_PII_MODE,
        cacheControl: config.DEFAULT_CACHE_CONTROL,
      },
      cache: {
        enabled: config.CACHE_ENABLED,
        ttlSeconds: config.CACHE_TTL_SECONDS,
        semantic: cache.semanticEnabled,
        threshold: config.SEMANTIC_CACHE_THRESHOLD,
        embeddings: config.SEMANTIC_CACHE_EMBEDDINGS,
      },
      circuitBreaker: {
        failureThreshold: config.CIRCUIT_BREAKER_FAILURE_THRESHOLD,
        windowSeconds: config.CIRCUIT_BREAKER_WINDOW_SECONDS,
        cooldownSeconds: config.CIRCUIT_BREAKER_COOLDOWN_SECONDS,
      },
      options: {
        routingPolicies: ROUTING_POLICIES,
        piiModes: PII_MODES,
        cacheControls: CACHE_CONTROLS,
        piiTypes: PII_TYPES,
      },
    }),
  );

  return app;
}
