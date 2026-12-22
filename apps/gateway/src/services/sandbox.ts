import type {
  ChatCompletionRequest,
  ModelCatalog,
  ModelSpec,
  ProviderId,
  RouteDecision,
} from "@aegis/core";
import { estimateMessagesTokens } from "@aegis/core";
import type { VirtualKey } from "@aegis/db";
import type { Redis } from "ioredis";
import { GatewayError, errors } from "../errors.js";
import { withRedisDeadline } from "../redis.js";

const WINDOW_SECONDS = 3600;
const IP_PATTERN = /^[0-9A-Fa-f:.]{2,45}$/;

/** Sandbox keys back the public, unauthenticated demo and get the strictest limits. */
export const isSandboxKey = (key: Pick<VirtualKey, "metadata">): boolean =>
  key.metadata?.sandbox === true;

export function normalizeClientIp(raw: string | null | undefined): string {
  const ip = raw?.trim() ?? "";
  return IP_PATTERN.test(ip) ? ip.toLowerCase() : "unknown";
}

export interface SandboxOptions {
  requestsPerHour: number;
  maxTokens: number;
  maxInputTokens: number;
  models: string[];
  redisTimeoutMs: number;
}

export class SandboxGuard {
  constructor(
    private readonly redis: Redis,
    readonly opts: SandboxOptions,
  ) {}

  /** Fixed one-hour window per client IP. Fails closed: this is anonymous public traffic. */
  async consume(ip: string): Promise<{ remaining: number }> {
    const now = Math.floor(Date.now() / 1000);
    const k = `aegis:sandbox:ip:{${ip}}:${Math.floor(now / WINDOW_SECONDS)}`;
    let count = Number.NaN;
    try {
      const res = await withRedisDeadline(this.redis, this.opts.redisTimeoutMs, () =>
        this.redis.multi().incr(k).expire(k, WINDOW_SECONDS).exec(),
      );
      count = Number(res?.[0]?.[1]);
    } catch {
      /* handled below */
    }
    if (!Number.isFinite(count)) {
      throw new GatewayError(
        503,
        "The public sandbox is temporarily unavailable.",
        "service_unavailable",
        "sandbox_unavailable",
      );
    }
    if (count > this.opts.requestsPerHour) {
      throw new GatewayError(
        429,
        `Sandbox limit reached: ${this.opts.requestsPerHour} requests per hour per IP address.`,
        "rate_limit_error",
        "sandbox_rate_limited",
        { "retry-after": String(WINDOW_SECONDS - (now % WINDOW_SECONDS)) },
      );
    }
    return { remaining: this.opts.requestsPerHour - count };
  }

  /** Caps input and output size so the demo key cannot be used to drain provider credits. */
  applyLimits(body: ChatCompletionRequest): void {
    const cap = this.opts.maxTokens;
    body.max_tokens = Math.min(body.max_tokens ?? cap, cap);
    if (body.max_completion_tokens != null)
      body.max_completion_tokens = Math.min(body.max_completion_tokens, cap);
    if (estimateMessagesTokens(body.messages) > this.opts.maxInputTokens) {
      throw errors.badRequest(
        `Sandbox prompts are limited to about ${this.opts.maxInputTokens} tokens.`,
        "sandbox_prompt_too_long",
        "messages",
      );
    }
  }

  /** Only the configured low-cost models, in order; later entries are failover targets. */
  route(catalog: ModelCatalog, isAvailable: (p: ProviderId) => boolean): RouteDecision {
    const candidates = this.opts.models
      .map((id) => catalog.resolve(id))
      .filter((m): m is ModelSpec => m != null && !m.inferred && isAvailable(m.provider));
    if (candidates.length === 0) {
      throw new GatewayError(
        503,
        "No sandbox model is available.",
        "service_unavailable",
        "no_available_provider",
      );
    }
    return { policy: "cost-optimized", tier: "fast", candidates, reason: "sandbox" };
  }
}
