import type { ProviderId, Usage } from "./types.js";

export type ModelTier = "fast" | "frontier";

export interface ModelSpec {
  /** Public model id clients send in `model`. */
  id: string;
  provider: ProviderId;
  /** Model id sent to the upstream provider. */
  upstreamId: string;
  tier: ModelTier;
  /** USD per 1M input tokens. */
  inputPer1M: number;
  /** USD per 1M output tokens. */
  outputPer1M: number;
  contextWindow: number;
  aliases?: string[];
  /** True when the model is not in the catalog and was inferred from its name. */
  inferred?: boolean;
}

/** List prices (USD / 1M tokens). Override at runtime with MODEL_CATALOG_JSON if needed. */
export const DEFAULT_MODEL_CATALOG: ModelSpec[] = [
  {
    id: "gpt-4o-mini",
    provider: "openai",
    upstreamId: "gpt-4o-mini",
    tier: "fast",
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    contextWindow: 128_000,
  },
  {
    id: "gpt-4.1-mini",
    provider: "openai",
    upstreamId: "gpt-4.1-mini",
    tier: "fast",
    inputPer1M: 0.4,
    outputPer1M: 1.6,
    contextWindow: 1_047_576,
  },
  {
    id: "gpt-4o",
    provider: "openai",
    upstreamId: "gpt-4o",
    tier: "frontier",
    inputPer1M: 2.5,
    outputPer1M: 10,
    contextWindow: 128_000,
  },
  {
    id: "gpt-4.1",
    provider: "openai",
    upstreamId: "gpt-4.1",
    tier: "frontier",
    inputPer1M: 2,
    outputPer1M: 8,
    contextWindow: 1_047_576,
  },
  {
    id: "gemini-2.0-flash",
    provider: "gemini",
    upstreamId: "gemini-2.0-flash",
    tier: "fast",
    inputPer1M: 0.1,
    outputPer1M: 0.4,
    contextWindow: 1_048_576,
  },
  {
    id: "gemini-2.5-flash",
    provider: "gemini",
    upstreamId: "gemini-2.5-flash",
    tier: "fast",
    inputPer1M: 0.3,
    outputPer1M: 2.5,
    contextWindow: 1_048_576,
  },
  {
    id: "gemini-2.5-pro",
    provider: "gemini",
    upstreamId: "gemini-2.5-pro",
    tier: "frontier",
    inputPer1M: 1.25,
    outputPer1M: 10,
    contextWindow: 1_048_576,
  },
  {
    id: "claude-3-5-haiku",
    provider: "anthropic",
    upstreamId: "claude-3-5-haiku-20241022",
    tier: "fast",
    inputPer1M: 0.8,
    outputPer1M: 4,
    contextWindow: 200_000,
    aliases: ["claude-3-5-haiku-20241022", "claude-3-5-haiku-latest"],
  },
  {
    id: "claude-3-7-sonnet",
    provider: "anthropic",
    upstreamId: "claude-3-7-sonnet-20250219",
    tier: "frontier",
    inputPer1M: 3,
    outputPer1M: 15,
    contextWindow: 200_000,
    aliases: ["claude-3-7-sonnet-20250219", "claude-3-7-sonnet-latest"],
  },
  {
    id: "claude-sonnet-4",
    provider: "anthropic",
    upstreamId: "claude-sonnet-4-20250514",
    tier: "frontier",
    inputPer1M: 3,
    outputPer1M: 15,
    contextWindow: 200_000,
    aliases: ["claude-sonnet-4-20250514", "claude-sonnet-4-0"],
  },
  {
    id: "mock-fast",
    provider: "mock",
    upstreamId: "mock-fast",
    tier: "fast",
    inputPer1M: 0.15,
    outputPer1M: 0.6,
    contextWindow: 128_000,
  },
  {
    id: "mock-frontier",
    provider: "mock",
    upstreamId: "mock-frontier",
    tier: "frontier",
    inputPer1M: 2.5,
    outputPer1M: 10,
    contextWindow: 128_000,
  },
];

export const EMBEDDING_MODELS: Record<
  string,
  { provider: ProviderId; upstreamId: string; inputPer1M: number }
> = {
  "text-embedding-3-small": {
    provider: "openai",
    upstreamId: "text-embedding-3-small",
    inputPer1M: 0.02,
  },
  "text-embedding-3-large": {
    provider: "openai",
    upstreamId: "text-embedding-3-large",
    inputPer1M: 0.13,
  },
  "text-embedding-004": { provider: "gemini", upstreamId: "text-embedding-004", inputPer1M: 0 },
};

export function inferProvider(model: string): ProviderId | undefined {
  if (/^(gpt-|o\d|chatgpt-|text-embedding-)/.test(model)) return "openai";
  if (model.startsWith("claude-")) return "anthropic";
  if (model.startsWith("gemini-") || model.startsWith("text-embedding-0")) return "gemini";
  if (model.startsWith("mock-")) return "mock";
  return undefined;
}

export class ModelCatalog {
  private readonly byId = new Map<string, ModelSpec>();

  constructor(readonly models: ModelSpec[] = DEFAULT_MODEL_CATALOG) {
    for (const m of models) {
      this.byId.set(m.id, m);
      for (const a of m.aliases ?? []) this.byId.set(a, m);
    }
  }

  static fromJson(json: string | undefined): ModelCatalog {
    if (!json) return new ModelCatalog();
    const overrides = JSON.parse(json) as ModelSpec[];
    const merged = new Map(DEFAULT_MODEL_CATALOG.map((m) => [m.id, m]));
    for (const o of overrides) merged.set(o.id, { ...merged.get(o.id), ...o });
    return new ModelCatalog([...merged.values()]);
  }

  /** Resolve a model id or alias. Unknown models with a recognisable prefix are passed through unpriced. */
  resolve(model: string): ModelSpec | undefined {
    const known = this.byId.get(model);
    if (known) return known;
    const provider = inferProvider(model);
    if (!provider) return undefined;
    return {
      id: model,
      provider,
      upstreamId: model,
      tier: "frontier",
      inputPer1M: 0,
      outputPer1M: 0,
      contextWindow: 0,
      inferred: true,
    };
  }

  byTier(tier: ModelTier): ModelSpec[] {
    return this.models.filter((m) => m.tier === tier);
  }
}

export function costUsd(
  spec: Pick<ModelSpec, "inputPer1M" | "outputPer1M">,
  usage: Pick<Usage, "prompt_tokens" | "completion_tokens">,
): number {
  return (
    (usage.prompt_tokens * spec.inputPer1M + usage.completion_tokens * spec.outputPer1M) / 1_000_000
  );
}

export function blendedPrice(spec: ModelSpec): number {
  // Typical chat traffic is ~3:1 input:output tokens.
  return spec.inputPer1M * 0.75 + spec.outputPer1M * 0.25;
}
