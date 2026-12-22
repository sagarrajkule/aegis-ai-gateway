import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionRequest,
  ModelSpec,
  RouteDecision,
  TelemetryEvent,
  Usage,
} from "@aegis/core";
import {
  PiiVault,
  RoutingError,
  StreamRehydrator,
  costUsd,
  encodeSse,
  estimateMessagesTokens,
  estimateTokens,
  messageTexts,
  redactMessages,
  restoreCompletion,
  scoreComplexity,
  selectRoute,
} from "@aegis/core";
import { getConnInfo } from "@hono/node-server/conninfo";
import type { Context } from "hono";
import { z } from "zod";
import { GatewayError, errors } from "../errors.js";
import { UpstreamError } from "../providers/types.js";
import { RedisUnavailableError, withRedisDeadline } from "../redis.js";
import { type Reservation, budgetUnavailable } from "../services/budget.js";
import { addModelDetectedPii } from "../services/ner.js";
import type { CacheScope } from "../services/cache.js";
import { isSandboxKey, normalizeClientIp } from "../services/sandbox.js";
import type { AppEnv, Deps } from "../types.js";
import { resolveOptions } from "./options.js";

const messageSchema = z
  .object({
    role: z.enum(["system", "developer", "user", "assistant", "tool"]),
    content: z
      .union([z.string(), z.array(z.object({ type: z.string() }).passthrough()), z.null()])
      .optional(),
  })
  .passthrough();

const chatSchema = z
  .object({
    model: z.string().min(1),
    messages: z.array(messageSchema).min(1, "messages must contain at least one message"),
    stream: z.boolean().optional(),
    n: z.literal(1, { errorMap: () => ({ message: "Only n=1 is supported" }) }).nullish(),
    temperature: z.number().min(0).max(2).nullish(),
    top_p: z.number().min(0).max(1).nullish(),
    max_tokens: z.number().int().positive().nullish(),
    max_completion_tokens: z.number().int().positive().nullish(),
  })
  .passthrough();

export function parseZod<T>(schema: z.ZodType<T>, raw: unknown): T {
  const parsed = schema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0]!;
    const param = issue.path.join(".") || null;
    throw errors.badRequest(
      param ? `${param}: ${issue.message}` : issue.message,
      "invalid_request",
      param,
    );
  }
  return parsed.data;
}

export async function readJson(c: Context<AppEnv>): Promise<unknown> {
  try {
    return await c.req.json();
  } catch {
    throw errors.badRequest("Request body must be valid JSON.", "invalid_json");
  }
}

export function baseEvent(
  c: Context<AppEnv>,
  endpoint: TelemetryEvent["endpoint"],
  requestedModel: string,
): TelemetryEvent {
  const key = c.get("key");
  return {
    id: c.get("requestId"),
    ts: new Date(c.get("startedAt")).toISOString(),
    keyId: key.id,
    tenant: key.tenant,
    endpoint,
    requestedModel,
    routedModel: null,
    provider: null,
    routingPolicy: null,
    complexity: null,
    stream: false,
    status: "success",
    httpStatus: 200,
    errorCode: null,
    cache: "bypass",
    latencyMs: 0,
    upstreamLatencyMs: null,
    ttfbMs: null,
    overheadMs: null,
    promptTokens: 0,
    completionTokens: 0,
    costUsd: 0,
    costSavedUsd: 0,
    piiMode: "off",
    piiCount: 0,
    piiTypes: {},
    failovers: 0,
    attempts: [],
  };
}

export function finalizeEvent(deps: Deps, ev: TelemetryEvent, startedAt: number): void {
  ev.latencyMs = Math.round((performance.now() - startedAt) * 10) / 10;
  deps.telemetry.publish(ev);
  const m = deps.metrics;
  m.requests.inc({
    endpoint: ev.endpoint,
    status: ev.status,
    provider: ev.provider ?? "none",
    model: ev.routedModel ?? "none",
    cache: ev.cache,
  });
  m.duration.observe(
    { endpoint: ev.endpoint, cache: ev.cache, stream: String(ev.stream) },
    ev.latencyMs / 1000,
  );
  if (ev.overheadMs != null) m.overhead.observe(ev.overheadMs / 1000);
  if (ev.provider && ev.routedModel) {
    m.tokens.inc({ provider: ev.provider, model: ev.routedModel, kind: "prompt" }, ev.promptTokens);
    m.tokens.inc(
      { provider: ev.provider, model: ev.routedModel, kind: "completion" },
      ev.completionTokens,
    );
    m.cost.inc({ provider: ev.provider, model: ev.routedModel }, ev.costUsd);
  }
  if (ev.costSavedUsd > 0) m.costSaved.inc(ev.costSavedUsd);
}

/** Maps a thrown error to the telemetry status fields. */
export function recordError(ev: TelemetryEvent, err: unknown): void {
  if (err instanceof GatewayError) {
    ev.httpStatus = err.status;
    ev.errorCode = err.code;
    ev.status =
      err.status === 429 ? "rate_limited" : err.code === "pii_detected" ? "blocked" : "error";
  } else {
    ev.httpStatus = 500;
    ev.errorCode = "internal_error";
    ev.status = "error";
  }
}

function upstreamToGatewayError(err: UpstreamError): GatewayError {
  const s = err.status;
  if (s === 400 || s === 404 || s === 413 || s === 422) {
    return new GatewayError(s, err.message, "invalid_request_error", "upstream_invalid_request");
  }
  return new GatewayError(502, err.message, "upstream_error", "upstream_error");
}

function remoteAddress(c: Context<AppEnv>): string | undefined {
  try {
    return getConnInfo(c).remote.address;
  } catch {
    return undefined;
  }
}

type Upstream =
  | { kind: "json"; completion: ChatCompletion }
  | { kind: "stream"; chunks: AsyncIterable<ChatCompletionChunk> };

export async function handleChatCompletions(c: Context<AppEnv>, deps: Deps): Promise<Response> {
  const { config, catalog, providers, breaker, cache, rateLimiter, budget, metrics, logger } = deps;
  const startedAt = performance.now();
  const key = c.get("key");
  const raw = (await readJson(c)) as { model?: unknown };
  const ev = baseEvent(
    c,
    "chat.completions",
    typeof raw?.model === "string" ? raw.model : "unknown",
  );

  let streamOwnsTelemetry = false;
  let reservation: Reservation | null = null;
  try {
    let body = parseZod(chatSchema, raw) as unknown as ChatCompletionRequest;
    const isStream = body.stream === true;
    const includeUsage = body.stream_options?.include_usage === true;
    ev.stream = isStream;
    const opts = resolveOptions(c.req.raw.headers, key, config);
    ev.piiMode = opts.piiMode;
    ev.routingPolicy = opts.policy;

    // Redis outages degrade the request (no cache, unenforced limits) instead of failing it.
    const guard = <T>(op: () => Promise<T>) =>
      withRedisDeadline(deps.redis, config.REDIS_COMMAND_TIMEOUT_MS, op);
    let redisDegraded = false;
    const degrade = (component: string, err: unknown) => {
      redisDegraded = true;
      logger.warn(
        { component, err: (err as Error).message, requestId: ev.id },
        "redis unavailable; failing open",
      );
    };

    // 0. Public sandbox limits and failover simulation.
    const sandbox = isSandboxKey(key);
    const simulateOutage = c.req.header("x-aegis-simulate-outage")?.trim().toLowerCase() === "true";
    if (simulateOutage && !sandbox && !key.keyPrefix.startsWith("ag-test-")) {
      throw errors.forbidden(
        "x-aegis-simulate-outage is only honoured for test (ag-test-) and sandbox keys.",
        "simulate_outage_not_allowed",
      );
    }
    // A cached answer would hide the failover being demonstrated.
    if (simulateOutage) opts.cacheControl = "bypass";
    const sandboxHeaders: Record<string, string> = {};
    if (sandbox) {
      // The sandbox promises visitors redaction: a stricter policy set on the key (block,
      // redact-only) applies, otherwise redact-and-restore regardless of gateway defaults.
      opts.piiMode = key.piiMode && key.piiMode !== "off" ? key.piiMode : "redact-and-restore";
      ev.piiMode = opts.piiMode;
      // Sandbox keys are only held by the dashboard server, which forwards the visitor's IP.
      const ip = normalizeClientIp(c.req.header("x-aegis-client-ip") ?? remoteAddress(c));
      const { remaining } = await deps.sandbox.consume(ip);
      sandboxHeaders["x-aegis-sandbox-remaining"] = String(remaining);
      deps.sandbox.applyLimits(body);
    }

    // 1. Governance: rate limits & budget.
    const estimated = estimateMessagesTokens(body.messages);
    const limits = { rpm: key.rpmLimit, tpm: key.tpmLimit };
    const rl = await guard(() => rateLimiter.check(key.id, limits, estimated)).catch((err) => {
      degrade("rate-limit", err);
      return { allowed: true as const, retryAfterSeconds: 0, headers: {} };
    });
    if (!rl.allowed) {
      throw new GatewayError(
        429,
        rl.reason === "rpm"
          ? `Rate limit reached: ${key.rpmLimit} requests per minute.`
          : `Rate limit reached: ${key.tpmLimit} tokens per minute.`,
        "rate_limit_error",
        rl.reason === "rpm" ? "rate_limit_exceeded_requests" : "rate_limit_exceeded_tokens",
        rl.headers,
      );
    }
    const spend = await guard(() => budget.check(key.id, key.monthlyBudgetUsd)).catch((err) => {
      if (key.monthlyBudgetUsd == null) {
        degrade("budget", err);
        return { allowed: true, spentUsd: 0 };
      }
      logger.warn(
        { component: "budget", err: (err as Error).message, requestId: ev.id },
        "redis unavailable; refusing budgeted key",
      );
      throw budgetUnavailable();
    });
    if (!spend.allowed) {
      throw new GatewayError(
        402,
        `Monthly budget of $${key.monthlyBudgetUsd} exhausted ($${spend.spentUsd.toFixed(4)} spent).`,
        "insufficient_quota",
        "budget_exceeded",
      );
    }

    // 2. PII redaction (values live only in this request's RAM vault).
    const vault = new PiiVault(config.piiEntityTypes);
    if (opts.piiMode !== "off")
      await addModelDetectedPii(
        deps,
        vault,
        [
          ...messageTexts(body.messages),
          body.user ?? "",
          ...(body.tools ?? []).map((t) => t.function?.description ?? ""),
        ],
        { requestId: ev.id, signal: c.req.raw.signal },
      );
    const messages = opts.piiMode === "off" ? body.messages : redactMessages(body.messages, vault);
    // Other free-text fields that are forwarded upstream.
    const redactedExtras: Pick<ChatCompletionRequest, "user" | "tools"> = {};
    if (opts.piiMode !== "off") {
      if (body.user) redactedExtras.user = vault.redact(body.user);
      if (body.tools)
        redactedExtras.tools = body.tools.map((t) =>
          // Non-function tools (e.g. OpenAI custom tools) have no `function` object.
          t.function?.description
            ? {
                ...t,
                function: { ...t.function, description: vault.redact(t.function.description) },
              }
            : t,
        );
    }
    ev.piiTypes = vault.stats;
    ev.piiCount = Object.values(ev.piiTypes).reduce((a, b) => a + b, 0);
    for (const [type, n] of Object.entries(ev.piiTypes)) metrics.piiRedactions.inc({ type }, n);
    if (opts.piiMode === "block" && vault.size > 0) {
      throw new GatewayError(
        400,
        `Request blocked: detected sensitive data (${vault.entityTypes.join(", ")}).`,
        "invalid_request_error",
        "pii_detected",
      );
    }
    const restore = opts.piiMode === "redact-and-restore" && vault.size > 0;

    // 3. Routing.
    const complexity = scoreComplexity({
      messages,
      tools: body.tools,
      response_format: body.response_format,
    });
    ev.complexity = complexity.score;
    let route: RouteDecision;
    if (sandbox) route = deps.sandbox.route(catalog, (p) => providers.isConfigured(p));
    else
      try {
        route = selectRoute({
          requestedModel: body.model,
          policy: opts.policy,
          complexity: complexity.score,
          catalog,
          isProviderAvailable: (p) => providers.isConfigured(p),
          allowedModels: key.allowedModels,
        });
      } catch (err) {
        if (!(err instanceof RoutingError)) throw err;
        if (err.code === "model_not_found")
          throw new GatewayError(
            404,
            err.message,
            "invalid_request_error",
            "model_not_found",
            {},
            "model",
          );
        if (err.code === "model_not_allowed")
          throw errors.forbidden(err.message, "model_not_allowed");
        throw new GatewayError(503, err.message, "service_unavailable", "no_available_provider");
      }
    ev.routingPolicy = route.policy;
    if (key.monthlyBudgetUsd != null && route.candidates.some((m) => m.inferred)) {
      throw errors.badRequest(
        `Model "${body.model}" has no pricing in the catalog, so this key's budget cannot be enforced. Add it via MODEL_CATALOG_JSON.`,
        "model_not_priced",
        "model",
      );
    }

    const baseHeaders: Record<string, string> = {
      ...rl.headers,
      ...sandboxHeaders,
      "x-aegis-routing-policy": route.policy,
      "x-aegis-pii-redacted": String(ev.piiCount),
    };

    // Budgeted keys: cap uncapped output at what will be reserved, so the provider default cannot
    // exceed the hold. Applied before the cache so capped and uncapped replies never share entries.
    if (
      key.monthlyBudgetUsd != null &&
      body.max_tokens == null &&
      body.max_completion_tokens == null
    )
      body = { ...body, max_completion_tokens: config.BUDGET_RESERVE_OUTPUT_TOKENS };

    // 4. Two-tier cache.
    const scope: CacheScope = {
      tenant: key.tenant,
      requestedModel: body.model,
      policy: route.policy,
      body,
      messages,
    };
    ev.cache = opts.cacheControl === "default" ? "miss" : "bypass";
    if (opts.cacheControl === "default" && !redisDegraded) {
      const found = await cache.lookup(scope, c.req.raw.signal).catch((err: Error) => {
        if (err instanceof RedisUnavailableError) degrade("cache", err);
        else logger.warn({ err: err.message }, "cache lookup failed");
        return null;
      });
      // Keys in a tenant share cache entries, but never receive output from a model they may not use.
      const cachedSpec = found ? catalog.resolve(found.entry.model) : undefined;
      const hit =
        found &&
        (!key.allowedModels?.length ||
          key.allowedModels.includes(found.entry.model) ||
          (cachedSpec != null && key.allowedModels.includes(cachedSpec.upstreamId)))
          ? found
          : null;
      if (hit) {
        const spec = catalog.resolve(hit.entry.model);
        const usage = hit.entry.completion.usage;
        ev.cache = hit.kind;
        ev.routedModel = hit.entry.model;
        ev.provider = (spec?.provider ?? null) as TelemetryEvent["provider"];
        ev.costSavedUsd = spec && usage ? costUsd(spec, usage) : 0;
        ev.overheadMs = Math.round((performance.now() - startedAt) * 100) / 100;
        const completion: ChatCompletion = {
          ...hit.entry.completion,
          id: `chatcmpl-${c.get("requestId").replace(/-/g, "")}`,
          created: Math.floor(Date.now() / 1000),
        };
        const restored = restore ? restoreCompletion(completion, vault) : completion;
        const headers = {
          ...baseHeaders,
          "x-aegis-cache": hit.kind,
          "x-aegis-model": hit.entry.model,
          "x-aegis-provider": hit.entry.provider,
          ...(hit.similarity != null
            ? { "x-aegis-cache-similarity": hit.similarity.toFixed(4) }
            : {}),
        };
        finalizeEvent(deps, ev, startedAt);
        return isStream
          ? sseFromCompletion(restored, includeUsage, headers)
          : c.json(restored, 200, headers);
      }
    }

    if (redisDegraded) ev.cache = "bypass";

    // 5. Reserve the worst-case cost across the failover candidates against the budget.
    if (key.monthlyBudgetUsd != null) {
      const usage = {
        // Tool definitions are billed as input too.
        prompt_tokens: estimated + (body.tools ? estimateTokens(JSON.stringify(body.tools)) : 0),
        completion_tokens:
          body.max_completion_tokens ?? body.max_tokens ?? config.BUDGET_RESERVE_OUTPUT_TOKENS,
      };
      const estimateUsd = Math.max(
        0,
        ...route.candidates.slice(0, config.MAX_FAILOVER_ATTEMPTS).map((m) => costUsd(m, usage)),
      );
      const held = await guard(() =>
        budget.reserve(key.id, key.monthlyBudgetUsd, estimateUsd),
      ).catch((err) => {
        logger.warn(
          { component: "budget", err: (err as Error).message, requestId: ev.id },
          "redis unavailable; refusing budgeted key",
        );
        throw budgetUnavailable();
      });
      if (!held.allowed) {
        throw new GatewayError(
          402,
          `Request could cost up to $${estimateUsd.toFixed(6)}, more than the $${Math.max(0, key.monthlyBudgetUsd - held.spentUsd).toFixed(6)} left of this key's monthly budget. Lower max_tokens or raise the budget.`,
          "insufficient_quota",
          "budget_exceeded",
        );
      }
      reservation = held.reservation;
    }

    // 6. Upstream call with cross-provider failover.
    const upstreamBody: ChatCompletionRequest = { ...body, messages, ...redactedExtras };
    const clientAbort = new AbortController();
    c.req.raw.signal.addEventListener("abort", () => clientAbort.abort(), { once: true });
    // The client may already have gone while PII detection, cache or budget checks ran.
    if (c.req.raw.signal.aborted) clientAbort.abort();
    const preUpstreamMs = performance.now() - startedAt;
    let upstreamMs = 0;
    let lastError: UpstreamError | null = null;
    let upstream: Upstream | null = null;
    let spec: ModelSpec | null = null;
    let sawOpenCircuit = false;

    for (const [i, candidate] of route.candidates
      .slice(0, config.MAX_FAILOVER_ATTEMPTS)
      .entries()) {
      if (clientAbort.signal.aborted) break;
      const adapter = providers.get(candidate.provider)!;
      if (simulateOutage && i === 0) {
        // Simulated failures never touch the shared circuit breaker, so they cannot affect other tenants.
        lastError = new UpstreamError(
          candidate.provider,
          503,
          `${candidate.provider} returned HTTP 503: simulated outage (x-aegis-simulate-outage)`,
        );
        ev.attempts.push({
          provider: candidate.provider,
          model: candidate.id,
          status: 503,
          error: "simulated_outage",
        });
        logger.warn(
          {
            provider: candidate.provider,
            model: candidate.id,
            status: 503,
            simulated: true,
            failoverTriggered: true,
            requestId: ev.id,
          },
          "simulated upstream outage; failing over",
        );
        continue;
      }
      const allowed = await guard(() => breaker.allow(candidate.provider)).catch((err) => {
        degrade("circuit-breaker", err);
        return true;
      });
      if (!allowed) {
        sawOpenCircuit = true;
        ev.attempts.push({
          provider: candidate.provider,
          model: candidate.id,
          status: null,
          error: "circuit_open",
        });
        continue;
      }
      const t0 = performance.now();
      const signal = AbortSignal.any([
        clientAbort.signal,
        AbortSignal.timeout(config.UPSTREAM_TIMEOUT_MS),
      ]);
      try {
        upstream = isStream
          ? {
              kind: "stream",
              chunks: await adapter.chatStream({ model: candidate, body: upstreamBody, signal }),
            }
          : {
              kind: "json",
              completion: await adapter.chat({ model: candidate, body: upstreamBody, signal }),
            };
        const dt = performance.now() - t0;
        upstreamMs += dt;
        metrics.upstreamDuration.observe({ provider: candidate.provider }, dt / 1000);
        ev.attempts.push({ provider: candidate.provider, model: candidate.id, status: 200 });
        spec = candidate;
        breaker.recordSuccess(candidate.provider).catch(() => undefined);
        break;
      } catch (err) {
        upstreamMs += performance.now() - t0;
        if (!(err instanceof UpstreamError)) throw err;
        lastError = err;
        metrics.upstreamFailures.inc({
          provider: candidate.provider,
          status: String(err.status ?? "network"),
        });
        ev.attempts.push({
          provider: candidate.provider,
          model: candidate.id,
          status: err.status,
          error: err.message.slice(0, 300),
        });
        if (!err.retryable) throw upstreamToGatewayError(err);
        if (clientAbort.signal.aborted) break;
        if (await guard(() => breaker.recordFailure(candidate.provider)).catch(() => false)) {
          metrics.circuitOpened.inc({ provider: candidate.provider });
          logger.warn({ provider: candidate.provider }, "circuit breaker opened");
        }
        logger.warn(
          {
            provider: candidate.provider,
            model: candidate.id,
            status: err.status,
            failoverTriggered: true,
            requestId: ev.id,
          },
          "upstream failed; failing over",
        );
      }
    }
    ev.failovers = Math.max(0, ev.attempts.length - 1);
    ev.upstreamLatencyMs = Math.round(upstreamMs);

    if (!upstream || !spec) {
      if (clientAbort.signal.aborted)
        throw new GatewayError(
          499,
          "Client closed request.",
          "invalid_request_error",
          "client_closed_request",
        );
      if (!lastError && sawOpenCircuit) {
        throw new GatewayError(
          503,
          "All candidate providers are temporarily unavailable (circuit open).",
          "service_unavailable",
          "circuit_open",
          { "retry-after": String(config.CIRCUIT_BREAKER_COOLDOWN_SECONDS) },
        );
      }
      throw new GatewayError(
        502,
        `All upstream providers failed. Last error: ${lastError?.message ?? "unknown"}`,
        "upstream_error",
        "upstream_unavailable",
      );
    }

    ev.routedModel = spec.id;
    ev.provider = spec.provider;
    const headers: Record<string, string> = {
      ...baseHeaders,
      "x-aegis-cache": redisDegraded ? "bypass-redis-error" : ev.cache,
      "x-aegis-model": spec.id,
      "x-aegis-provider": spec.provider,
      "x-aegis-failovers": String(ev.failovers),
    };
    const routedSpec = spec;
    const settle = (usage: Usage) => {
      ev.promptTokens = usage.prompt_tokens;
      ev.completionTokens = usage.completion_tokens;
      ev.costUsd = costUsd(routedSpec, usage);
      if (
        route.requested &&
        route.requested.id !== routedSpec.id &&
        route.policy !== "passthrough"
      ) {
        ev.costSavedUsd = Math.max(0, costUsd(route.requested, usage) - ev.costUsd);
      }
      rateLimiter.recordTokens(key.id, usage.total_tokens).catch(() => undefined);
      if (reservation) {
        budget.settle(reservation, ev.costUsd).catch(() => undefined);
        reservation = null;
      } else budget.record(key.id, ev.costUsd).catch(() => undefined);
    };
    const storeInCache = (completion: ChatCompletion) => {
      // With PII mode off the completion may echo raw identifiers; never persist it.
      if (opts.cacheControl === "bypass" || opts.piiMode === "off" || redisDegraded) return;
      if (completion.choices.some((ch) => ch.finish_reason === "content_filter")) return;
      cache
        .store(scope, {
          completion,
          model: routedSpec.id,
          provider: routedSpec.provider,
          cachedAt: new Date().toISOString(),
        })
        .catch((err: Error) => logger.warn({ err: err.message }, "cache store failed"));
    };

    if (upstream.kind === "json") {
      const completion = { ...upstream.completion, model: spec.id };
      const usage = completion.usage ?? estimateUsage(upstreamBody, completion);
      completion.usage = usage;
      settle(usage);
      storeInCache(completion);
      const out = restore ? restoreCompletion(completion, vault) : completion;
      ev.overheadMs = Math.round((performance.now() - startedAt - upstreamMs) * 100) / 100;
      headers["x-aegis-overhead-ms"] = String(ev.overheadMs);
      finalizeEvent(deps, ev, startedAt);
      return c.json(out, 200, headers);
    }

    ev.overheadMs = Math.round(preUpstreamMs * 100) / 100;
    streamOwnsTelemetry = true;
    const chunks = upstream.chunks;
    const gen = streamToClient({
      chunks,
      model: spec.id,
      vault: restore ? vault : null,
      includeUsage,
      onFirstByte: () => {
        ev.ttfbMs = Math.round(performance.now() - startedAt);
      },
      onDone: ({ completion, usage, error, cacheable }) => {
        const finalUsage = usage ?? estimateUsage(upstreamBody, completion);
        settle(finalUsage);
        if (error) {
          ev.status = "error";
          ev.errorCode = error === "client_closed_request" ? error : "upstream_stream_error";
          ev.httpStatus = error === "client_closed_request" ? 499 : 502;
        } else if (cacheable) {
          storeInCache({ ...completion, usage: finalUsage });
        }
        finalizeEvent(deps, ev, startedAt);
      },
    });
    return sseResponse(gen, headers, () => clientAbort.abort());
  } catch (err) {
    recordError(ev, err);
    if (reservation && !streamOwnsTelemetry) budget.settle(reservation, 0).catch(() => undefined);
    if (!streamOwnsTelemetry) finalizeEvent(deps, ev, startedAt);
    throw err;
  }
}

function estimateUsage(body: ChatCompletionRequest, completion: ChatCompletion): Usage {
  const prompt = estimateMessagesTokens(body.messages);
  const out = completion.choices.reduce((n, ch) => n + estimateTokens(ch.message.content ?? ""), 0);
  return { prompt_tokens: prompt, completion_tokens: out, total_tokens: prompt + out };
}

interface StreamArgs {
  chunks: AsyncIterable<ChatCompletionChunk>;
  model: string;
  vault: PiiVault | null;
  includeUsage: boolean;
  onFirstByte: () => void;
  onDone: (r: {
    completion: ChatCompletion;
    usage: Usage | null;
    error: string | null;
    cacheable: boolean;
  }) => void;
}

/** Re-hydrates PII across chunk boundaries and assembles the (redacted) completion for caching. */
async function* streamToClient(args: StreamArgs): AsyncGenerator<string> {
  const { vault, includeUsage } = args;
  const rehydrators = new Map<string, StreamRehydrator>();
  const customToolKeys = new Set<string>();
  const rh = (k: string) => {
    let r = rehydrators.get(k);
    if (!r) rehydrators.set(k, (r = new StreamRehydrator(vault!)));
    return r;
  };
  let id = "";
  let created = Math.floor(Date.now() / 1000);
  let content = "";
  let finish: ChatCompletion["choices"][0]["finish_reason"] = null;
  let usage: Usage | null = null;
  let sawTools = false;
  let error: string | null = null;
  let first = true;
  let completed = false;

  const emit = (chunk: ChatCompletionChunk) => {
    if (first) {
      first = false;
      args.onFirstByte();
    }
    return encodeSse(JSON.stringify(chunk));
  };

  try {
    for await (const chunk of args.chunks) {
      chunk.model = args.model;
      id ||= chunk.id;
      created = chunk.created ?? created;
      if (chunk.usage) usage = chunk.usage;
      if (chunk.choices.length === 0) {
        if (includeUsage && chunk.usage) yield emit(chunk);
        continue;
      }
      if (!includeUsage) delete chunk.usage;
      for (const ch of chunk.choices) {
        const d = ch.delta;
        if (typeof d.content === "string" && d.content) {
          if (ch.index === 0) content += d.content;
          if (vault) d.content = rh(`${ch.index}`).push(d.content);
        }
        if (d.tool_calls) {
          sawTools = true;
          if (vault) {
            for (const tc of d.tool_calls) {
              if (tc.function?.arguments)
                tc.function.arguments = rh(`${ch.index}:${tc.index}`).push(tc.function.arguments);
              // OpenAI custom tools stream their free-text input in `custom.input`.
              const custom = (tc as { custom?: { input?: unknown } }).custom;
              if (custom && typeof custom.input === "string" && custom.input) {
                customToolKeys.add(`${ch.index}:${tc.index}`);
                custom.input = rh(`${ch.index}:${tc.index}`).push(custom.input);
              }
            }
          }
        }
        if (ch.finish_reason) {
          if (ch.index === 0) finish = ch.finish_reason;
          if (vault) {
            // Append text held back as a possible placeholder after this chunk's own delta.
            const tail = rh(`${ch.index}`).flush();
            if (tail) d.content = (typeof d.content === "string" ? d.content : "") + tail;
            for (const [key, r] of rehydrators) {
              const [choice, toolIndex] = key.split(":");
              if (toolIndex === undefined || Number(choice) !== ch.index) continue;
              const rest = r.flush();
              if (!rest) continue;
              const index = Number(toolIndex);
              const calls = (d.tool_calls ??= []) as Array<{
                index: number;
                function?: { arguments?: string };
                custom?: { input?: string };
              }>;
              let call = calls.find((t) => t.index === index);
              if (!call) calls.push((call = { index }));
              if (customToolKeys.has(key))
                call.custom = { ...call.custom, input: (call.custom?.input ?? "") + rest };
              else
                call.function = {
                  ...call.function,
                  arguments: (call.function?.arguments ?? "") + rest,
                };
            }
          }
        }
      }
      yield emit(chunk);
    }
    completed = true;
    yield "data: [DONE]\n\n";
  } catch (err) {
    error = err instanceof UpstreamError ? err.message : "stream interrupted";
    yield encodeSse(
      JSON.stringify({
        error: { message: error, type: "upstream_error", code: "upstream_stream_error" },
      }),
    );
  } finally {
    if (!completed && !error) error = "client_closed_request";
    args.onDone({
      completion: {
        id: id || "chatcmpl-stream",
        object: "chat.completion",
        created,
        model: args.model,
        choices: [
          { index: 0, message: { role: "assistant", content }, finish_reason: finish ?? "stop" },
        ],
        ...(usage ? { usage } : {}),
      },
      usage,
      error,
      cacheable: completed && !sawTools && content.length > 0,
    });
  }
}

const SSE_HEADERS = {
  "content-type": "text/event-stream; charset=utf-8",
  "cache-control": "no-cache, no-transform",
  connection: "keep-alive",
  "x-accel-buffering": "no",
};

function sseResponse(
  gen: AsyncGenerator<string>,
  headers: Record<string, string>,
  onCancel: () => void,
): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const { value, done } = await gen.next();
      if (done) controller.close();
      else controller.enqueue(encoder.encode(value));
    },
    async cancel() {
      onCancel();
      await gen.return(undefined);
    },
  });
  return new Response(stream, { status: 200, headers: { ...SSE_HEADERS, ...headers } });
}

function sseFromCompletion(
  completion: ChatCompletion,
  includeUsage: boolean,
  headers: Record<string, string>,
): Response {
  const base = {
    id: completion.id,
    object: "chat.completion.chunk" as const,
    created: completion.created,
    model: completion.model,
  };
  const parts: string[] = [];
  for (const ch of completion.choices) {
    parts.push(
      encodeSse(
        JSON.stringify({
          ...base,
          choices: [
            { index: ch.index, delta: { role: "assistant", content: "" }, finish_reason: null },
          ],
        }),
      ),
    );
    const delta: ChatCompletionChunk["choices"][0]["delta"] = {};
    if (ch.message.content) delta.content = ch.message.content;
    if (ch.message.tool_calls)
      delta.tool_calls = ch.message.tool_calls.map((t, index) => ({ index, ...t }));
    parts.push(
      encodeSse(
        JSON.stringify({ ...base, choices: [{ index: ch.index, delta, finish_reason: null }] }),
      ),
    );
    parts.push(
      encodeSse(
        JSON.stringify({
          ...base,
          choices: [{ index: ch.index, delta: {}, finish_reason: ch.finish_reason ?? "stop" }],
        }),
      ),
    );
  }
  if (includeUsage && completion.usage)
    parts.push(encodeSse(JSON.stringify({ ...base, choices: [], usage: completion.usage })));
  parts.push("data: [DONE]\n\n");
  return new Response(parts.join(""), { status: 200, headers: { ...SSE_HEADERS, ...headers } });
}
