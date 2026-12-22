import type { ProviderRegistry } from "../providers/registry.js";

export interface Embedder {
  readonly name: string;
  readonly dimensions: number;
  embed(text: string, signal: AbortSignal): Promise<Float32Array>;
}

const LOCAL_DIM = 512;

function fnv1a(s: string): number {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/**
 * In-process signed feature-hashing embedder over word unigrams, bigrams and character trigrams.
 * Sub-millisecond and dependency-free; catches near-duplicate prompts (casing, punctuation,
 * small rewordings). Use a provider embedder for paraphrase-level semantic matching.
 */
export class LocalHashEmbedder implements Embedder {
  readonly name = "local-hash";
  readonly dimensions = LOCAL_DIM;

  async embed(text: string): Promise<Float32Array> {
    const v = new Float32Array(LOCAL_DIM);
    const words =
      text
        .toLowerCase()
        .normalize("NFKC")
        .match(/[\p{L}\p{N}_[\]]+/gu) ?? [];
    const add = (feature: string, weight: number) => {
      const h = fnv1a(feature);
      v[h % LOCAL_DIM]! += (h & 0x80000000 ? -1 : 1) * weight;
    };
    for (let i = 0; i < words.length; i++) {
      const w = words[i]!;
      add(`u:${w}`, 1);
      if (i > 0) add(`b:${words[i - 1]}_${w}`, 0.8);
      const padded = `#${w}#`;
      for (let j = 0; j + 3 <= padded.length; j++) add(`c:${padded.slice(j, j + 3)}`, 0.3);
    }
    let norm = 0;
    for (const x of v) norm += x * x;
    norm = Math.sqrt(norm) || 1;
    for (let i = 0; i < v.length; i++) v[i]! /= norm;
    return v;
  }
}

export class ProviderEmbedder implements Embedder {
  readonly name: string;

  constructor(
    private readonly registry: ProviderRegistry,
    private readonly provider: "openai" | "gemini",
    private readonly model: string,
    readonly dimensions: number,
  ) {
    this.name = `${provider}:${model}`;
  }

  async embed(text: string, signal: AbortSignal): Promise<Float32Array> {
    const adapter = this.registry.get(this.provider);
    if (!adapter?.embed || !adapter.isConfigured())
      throw new Error(`Embedding provider ${this.provider} is not configured`);
    const { embeddings } = await adapter.embed(this.model, [text.slice(0, 8000)], signal);
    return Float32Array.from(embeddings[0] ?? []);
  }
}

export function createEmbedder(
  kind: "local" | "openai" | "gemini",
  registry: ProviderRegistry,
  model?: string,
): Embedder {
  if (kind === "openai")
    return new ProviderEmbedder(registry, "openai", model ?? "text-embedding-3-small", 1536);
  if (kind === "gemini")
    return new ProviderEmbedder(registry, "gemini", model ?? "text-embedding-004", 768);
  return new LocalHashEmbedder();
}
