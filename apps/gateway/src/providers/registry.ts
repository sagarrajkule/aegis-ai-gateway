import type { ProviderId } from "@aegis/core";
import type { Config } from "../config.js";
import { AnthropicAdapter } from "./anthropic.js";
import { GeminiAdapter } from "./gemini.js";
import { MockAdapter } from "./mock.js";
import { OpenAIAdapter } from "./openai.js";
import type { ProviderAdapter } from "./types.js";

export class ProviderRegistry {
  private readonly adapters = new Map<ProviderId, ProviderAdapter>();

  constructor(adapters: ProviderAdapter[]) {
    for (const a of adapters) this.adapters.set(a.id, a);
  }

  static fromConfig(config: Config): ProviderRegistry {
    return new ProviderRegistry([
      new OpenAIAdapter(config.OPENAI_API_KEY, config.OPENAI_BASE_URL, config.OPENAI_ORGANIZATION),
      new AnthropicAdapter(config.ANTHROPIC_API_KEY, config.ANTHROPIC_BASE_URL),
      new GeminiAdapter(config.GEMINI_API_KEY, config.GEMINI_BASE_URL),
      new MockAdapter(config.ENABLE_MOCK_PROVIDER, config.MOCK_LATENCY_MS),
    ]);
  }

  get(id: ProviderId): ProviderAdapter | undefined {
    return this.adapters.get(id);
  }

  isConfigured(id: ProviderId): boolean {
    return this.adapters.get(id)?.isConfigured() ?? false;
  }

  configured(): ProviderId[] {
    return [...this.adapters.values()].filter((a) => a.isConfigured()).map((a) => a.id);
  }

  all(): ProviderAdapter[] {
    return [...this.adapters.values()];
  }
}

export * from "./types.js";
