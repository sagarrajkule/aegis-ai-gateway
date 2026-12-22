import type { ModelCatalog, ModelSpec, ModelTier } from "./catalog.js";
import { blendedPrice } from "./catalog.js";
import { estimateMessagesTokens } from "./tokens.js";
import type { ChatCompletionRequest, ProviderId, RoutingPolicy } from "./types.js";
import { messageText } from "./types.js";

const REASONING_HINTS =
  /\b(analy[sz]e|prove|proof|derive|step[- ]by[- ]step|reason(ing)?|explain why|compare|trade-?offs?|architect(ure)?|design|optimi[sz]e|debug|refactor|evaluate|strategy|algorithm|complexity|critique|plan|theorem|legal|diagnos(e|is))\b/gi;
const CODE_HINTS = /```|\b(function|class|def|import|SELECT|public static|async|=>|#include)\b/g;
const MATH_HINTS = /[∑∫√≤≥≠]|\\frac|\\sum|\b\d+\s*[*/^]\s*\d+\b/g;

export interface ComplexitySignals {
  score: number;
  estimatedTokens: number;
  reasons: string[];
}

/** Heuristic 0..1 complexity score. Cheap enough to run on every request (<0.1ms typical). */
export function scoreComplexity(
  req: Pick<ChatCompletionRequest, "messages" | "tools" | "response_format">,
): ComplexitySignals {
  const reasons: string[] = [];
  let score = 0;
  const tokens = estimateMessagesTokens(req.messages);
  const lastUser = [...req.messages].reverse().find((m) => m.role === "user");
  const text = lastUser ? messageText(lastUser) : "";

  if (tokens > 2000) {
    score += 0.3;
    reasons.push("long-context");
  } else if (tokens > 500) {
    score += 0.15;
    reasons.push("medium-context");
  }
  const reasoningHits = text.match(REASONING_HINTS)?.length ?? 0;
  if (reasoningHits > 0) {
    score += Math.min(0.4, 0.2 + 0.1 * (reasoningHits - 1));
    reasons.push("reasoning-keywords");
  }
  if ((text.match(CODE_HINTS)?.length ?? 0) > 0) {
    score += 0.2;
    reasons.push("code");
  }
  if ((text.match(MATH_HINTS)?.length ?? 0) > 0) {
    score += 0.1;
    reasons.push("math");
  }
  if (req.tools && req.tools.length > 0) {
    score += 0.2;
    reasons.push("tools");
  }
  if (req.messages.length > 6) {
    score += 0.1;
    reasons.push("multi-turn");
  }
  if (req.response_format?.type === "json_schema") {
    score += 0.1;
    reasons.push("structured-output");
  }
  return { score: Math.min(1, Number(score.toFixed(3))), estimatedTokens: tokens, reasons };
}

const TIER_THRESHOLDS: Record<Exclude<RoutingPolicy, "passthrough">, number> = {
  "cost-optimized": 0.6,
  balanced: 0.35,
  "high-accuracy": 0,
};

export interface RouteInput {
  requestedModel: string;
  policy: RoutingPolicy;
  complexity: number;
  catalog: ModelCatalog;
  isProviderAvailable: (p: ProviderId) => boolean;
  /** Empty / undefined = all models allowed. */
  allowedModels?: string[] | null;
}

export interface RouteDecision {
  policy: RoutingPolicy;
  tier: ModelTier;
  requested?: ModelSpec;
  /** Ordered by preference; first is primary, rest are failover targets. */
  candidates: ModelSpec[];
  reason: string;
}

export class RoutingError extends Error {
  constructor(
    message: string,
    readonly code: "model_not_found" | "model_not_allowed" | "no_available_provider",
  ) {
    super(message);
  }
}

export function selectRoute(input: RouteInput): RouteDecision {
  const { catalog, isProviderAvailable } = input;
  const isAuto = input.requestedModel === "auto" || input.requestedModel === "aegis-auto";
  const policy: RoutingPolicy =
    isAuto && input.policy === "passthrough" ? "balanced" : input.policy;
  const requested = isAuto ? undefined : catalog.resolve(input.requestedModel);
  if (!isAuto && !requested) {
    throw new RoutingError(
      `The model '${input.requestedModel}' does not exist or is not supported.`,
      "model_not_found",
    );
  }

  const allowed =
    input.allowedModels && input.allowedModels.length > 0 ? new Set(input.allowedModels) : null;
  const isAllowed = (m: ModelSpec) => !allowed || allowed.has(m.id) || allowed.has(m.upstreamId);
  if (requested && allowed && !isAllowed(requested) && policy === "passthrough") {
    throw new RoutingError(
      `This key is not allowed to use model '${requested.id}'.`,
      "model_not_allowed",
    );
  }

  let tier: ModelTier;
  let reason: string;
  if (policy === "passthrough") {
    tier = requested!.tier;
    reason = "passthrough";
  } else {
    const threshold = TIER_THRESHOLDS[policy];
    tier = input.complexity >= threshold ? "frontier" : "fast";
    reason = `${policy}: complexity ${input.complexity.toFixed(2)} ${tier === "frontier" ? ">=" : "<"} ${threshold}`;
  }

  const byPrice = (a: ModelSpec, b: ModelSpec) => {
    if ((a.provider === "mock") !== (b.provider === "mock")) return a.provider === "mock" ? 1 : -1;
    return blendedPrice(a) - blendedPrice(b);
  };
  const tierModels = catalog.byTier(tier).filter(isAllowed).sort(byPrice);
  let ordered: ModelSpec[];
  if (policy === "passthrough") {
    ordered = [requested!, ...tierModels.filter((m) => m.id !== requested!.id)];
  } else if (requested && requested.tier === tier && isAllowed(requested)) {
    // Requested model already matches the target tier: honour it, keep cheaper peers as failover.
    ordered = [requested, ...tierModels.filter((m) => m.id !== requested.id)];
  } else if (requested) {
    // Prefer the same provider the client asked for, then cheapest elsewhere.
    const sameProvider = tierModels.filter((m) => m.provider === requested.provider);
    ordered = [...sameProvider, ...tierModels.filter((m) => m.provider !== requested.provider)];
  } else {
    ordered = tierModels;
  }

  if (tier === "fast" && policy !== "passthrough") {
    // Upgrading is always quality-safe: frontier models are last-resort failover for the fast tier.
    ordered = [...ordered, ...catalog.byTier("frontier").filter(isAllowed).sort(byPrice)];
  }
  const candidates = dedupe(ordered).filter((m) => isProviderAvailable(m.provider));
  if (candidates.length === 0) {
    throw new RoutingError(
      `No configured provider can serve this request (tier '${tier}'). Configure a provider API key.`,
      "no_available_provider",
    );
  }
  return { policy, tier, requested, candidates, reason };
}

function dedupe(models: ModelSpec[]): ModelSpec[] {
  const seen = new Set<string>();
  return models.filter((m) => (seen.has(m.id) ? false : (seen.add(m.id), true)));
}
