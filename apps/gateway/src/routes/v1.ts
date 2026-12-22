import type { EmbeddingRequest, EmbeddingResponse } from "@aegis/core";
import { EMBEDDING_MODELS, PiiVault, estimateTokens } from "@aegis/core";
import { Hono } from "hono";
import { z } from "zod";
import { GatewayError, errors } from "../errors.js";
import {
  baseEvent,
  finalizeEvent,
  handleChatCompletions,
  parseZod,
  readJson,
  recordError,
} from "../pipeline/chat.js";
import { resolveOptions } from "../pipeline/options.js";
import { extractApiKey } from "../services/auth.js";
import { budgetUnavailable } from "../services/budget.js";
import { addModelDetectedPii } from "../services/ner.js";
import { UpstreamError } from "../providers/types.js";
import { withRedisDeadline } from "../redis.js";
import type { AppEnv, Deps } from "../types.js";

const AUTH_MESSAGES: Record<string, string> = {
  missing: "Missing API key. Pass your Aegis virtual key as 'Authorization: Bearer ag-live-...'.",
  malformed: "Malformed API key. Aegis virtual keys look like 'ag-live-...'.",
  unknown: "Invalid API key.",
  revoked: "This API key has been revoked.",
  expired: "This API key has expired.",
};

const embeddingSchema = z
  .object({
    model: z.string().min(1),
    input: z.union([z.string(), z.array(z.string()).min(1).max(2048)]),
    encoding_format: z.enum(["float"]).optional(),
  })
  .passthrough();

const MOCK_EMBEDDING = { provider: "mock" as const, upstreamId: "mock-embed", inputPer1M: 0 };

export function v1Routes(deps: Deps) {
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    const result = await deps.auth.authenticate(extractApiKey(c.req.raw.headers));
    if (!result.ok) throw errors.unauthorized(AUTH_MESSAGES[result.reason]);
    c.set("key", result.key);
    await next();
  });

  app.get("/models", (c) => {
    const allowed = c.get("key").allowedModels;
    const data = deps.catalog.models
      .filter((m) => deps.providers.isConfigured(m.provider))
      .filter((m) => !allowed.length || allowed.includes(m.id))
      .map((m) => ({ id: m.id, object: "model", created: 0, owned_by: m.provider, tier: m.tier }));
    return c.json({
      object: "list",
      data: [{ id: "auto", object: "model", created: 0, owned_by: "aegis" }, ...data],
    });
  });

  app.post("/chat/completions", (c) => handleChatCompletions(c, deps));

  app.post("/embeddings", async (c) => {
    const startedAt = performance.now();
    const key = c.get("key");
    const raw = (await readJson(c)) as { model?: unknown };
    const ev = baseEvent(c, "embeddings", typeof raw?.model === "string" ? raw.model : "unknown");
    try {
      const body = parseZod(embeddingSchema, raw) as EmbeddingRequest;
      const opts = resolveOptions(c.req.raw.headers, key, deps.config);
      ev.piiMode = opts.piiMode;
      const spec =
        EMBEDDING_MODELS[body.model] ??
        (body.model.startsWith("mock") ? MOCK_EMBEDDING : undefined);
      if (!spec)
        throw new GatewayError(
          404,
          `Unknown embedding model '${body.model}'.`,
          "invalid_request_error",
          "model_not_found",
          {},
          "model",
        );
      if (key.allowedModels.length && !key.allowedModels.includes(body.model)) {
        throw errors.forbidden(
          `This key is not allowed to use model '${body.model}'.`,
          "model_not_allowed",
        );
      }
      const adapter = deps.providers.get(spec.provider);
      if (!adapter?.embed || !adapter.isConfigured()) {
        throw new GatewayError(
          503,
          `Provider '${spec.provider}' is not configured.`,
          "service_unavailable",
          "no_available_provider",
        );
      }
      const inputs = Array.isArray(body.input) ? body.input : [body.input];
      const estimated = inputs.reduce((n, s) => n + estimateTokens(s), 0);
      // Same fail-open behaviour as chat completions when Redis is unavailable.
      const guard = <T>(op: () => Promise<T>) =>
        withRedisDeadline(deps.redis, deps.config.REDIS_COMMAND_TIMEOUT_MS, op);
      const degrade = (component: string, err: unknown) =>
        deps.logger.warn(
          { component, err: (err as Error).message, requestId: ev.id },
          "redis unavailable; failing open",
        );
      const limits = { rpm: key.rpmLimit, tpm: key.tpmLimit };
      const rl = await guard(() => deps.rateLimiter.check(key.id, limits, estimated)).catch(
        (err) => {
          degrade("rate-limit", err);
          return { allowed: true as const, retryAfterSeconds: 0, headers: {} };
        },
      );
      if (!rl.allowed)
        throw new GatewayError(
          429,
          "Rate limit reached.",
          "rate_limit_error",
          `rate_limit_exceeded_${rl.reason === "rpm" ? "requests" : "tokens"}`,
          rl.headers,
        );
      const spend = await guard(() => deps.budget.check(key.id, key.monthlyBudgetUsd)).catch(
        (err) => {
          if (key.monthlyBudgetUsd == null) {
            degrade("budget", err);
            return { allowed: true, spentUsd: 0 };
          }
          deps.logger.warn(
            { component: "budget", err: (err as Error).message, requestId: ev.id },
            "redis unavailable; refusing budgeted key",
          );
          throw budgetUnavailable();
        },
      );
      if (!spend.allowed)
        throw new GatewayError(
          402,
          "Monthly budget exhausted.",
          "insufficient_quota",
          "budget_exceeded",
        );

      const vault = new PiiVault(deps.config.piiEntityTypes);
      if (opts.piiMode !== "off")
        await addModelDetectedPii(deps, vault, inputs, {
          requestId: ev.id,
          signal: c.req.raw.signal,
        });
      const sent = opts.piiMode === "off" ? inputs : inputs.map((s) => vault.redact(s));
      ev.piiTypes = vault.stats;
      ev.piiCount = Object.values(ev.piiTypes).reduce((a, b) => a + b, 0);
      if (opts.piiMode === "block" && vault.size > 0) {
        throw new GatewayError(
          400,
          `Request blocked: detected sensitive data (${vault.entityTypes.join(", ")}).`,
          "invalid_request_error",
          "pii_detected",
        );
      }
      const estimateUsd = (estimated * spec.inputPer1M) / 1_000_000;
      const held = await guard(() =>
        deps.budget.reserve(key.id, key.monthlyBudgetUsd, estimateUsd),
      ).catch((err) => {
        if (key.monthlyBudgetUsd == null) return { allowed: true, reservation: null };
        deps.logger.warn(
          { component: "budget", err: (err as Error).message, requestId: ev.id },
          "redis unavailable; refusing budgeted key",
        );
        throw budgetUnavailable();
      });
      if (!held.allowed)
        throw new GatewayError(
          402,
          "Request would exceed this key's monthly budget.",
          "insufficient_quota",
          "budget_exceeded",
        );
      const t0 = performance.now();
      let result;
      try {
        const signal = AbortSignal.any([
          c.req.raw.signal,
          AbortSignal.timeout(deps.config.UPSTREAM_TIMEOUT_MS),
        ]);
        result = await adapter.embed(spec.upstreamId, sent, signal);
      } catch (err) {
        if (held.reservation) deps.budget.settle(held.reservation, 0).catch(() => undefined);
        if (err instanceof UpstreamError) {
          ev.attempts.push({
            provider: spec.provider,
            model: body.model,
            status: err.status,
            error: err.message.slice(0, 300),
          });
          throw new GatewayError(
            err.status && err.status < 500 && err.status !== 429 ? err.status : 502,
            err.message,
            "upstream_error",
            "upstream_error",
          );
        }
        throw err;
      }
      const upstreamMs = performance.now() - t0;
      ev.attempts.push({ provider: spec.provider, model: body.model, status: 200 });
      ev.provider = spec.provider;
      ev.routedModel = body.model;
      ev.cache = "bypass";
      ev.upstreamLatencyMs = Math.round(upstreamMs);
      ev.promptTokens = result.promptTokens || estimated;
      ev.costUsd = (ev.promptTokens * spec.inputPer1M) / 1_000_000;
      ev.overheadMs = Math.round((performance.now() - startedAt - upstreamMs) * 100) / 100;
      deps.rateLimiter.recordTokens(key.id, ev.promptTokens).catch(() => undefined);
      if (held.reservation) deps.budget.settle(held.reservation, ev.costUsd).catch(() => undefined);
      else deps.budget.record(key.id, ev.costUsd).catch(() => undefined);
      const response: EmbeddingResponse = {
        object: "list",
        data: result.embeddings.map((embedding, index) => ({
          object: "embedding",
          index,
          embedding,
        })),
        model: body.model,
        usage: { prompt_tokens: ev.promptTokens, total_tokens: ev.promptTokens },
      };
      finalizeEvent(deps, ev, startedAt);
      return c.json(response, 200, {
        ...rl.headers,
        "x-aegis-provider": spec.provider,
        "x-aegis-pii-redacted": String(ev.piiCount),
      });
    } catch (err) {
      recordError(ev, err);
      finalizeEvent(deps, ev, startedAt);
      throw err;
    }
  });

  return app;
}
