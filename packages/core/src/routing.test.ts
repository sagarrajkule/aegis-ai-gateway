import { describe, expect, it } from "vitest";
import { ModelCatalog, costUsd } from "./catalog.js";
import { RoutingError, scoreComplexity, selectRoute } from "./routing.js";
import type { ProviderId } from "./types.js";

const catalog = new ModelCatalog();
const all = (p: ProviderId) => p !== "mock";

describe("scoreComplexity", () => {
  it("scores trivial prompts low and reasoning prompts high", () => {
    const simple = scoreComplexity({
      messages: [{ role: "user", content: "What is the capital of France?" }],
    });
    const hard = scoreComplexity({
      messages: [
        {
          role: "user",
          content:
            "Analyze the trade-offs and design an architecture; then refactor this:\n```ts\nfunction f() {}\n```",
        },
      ],
    });
    expect(simple.score).toBeLessThan(0.35);
    expect(hard.score).toBeGreaterThanOrEqual(0.6);
    expect(hard.reasons).toContain("code");
  });
});

describe("selectRoute", () => {
  it("passthrough keeps the requested model first and adds same-tier failovers", () => {
    const r = selectRoute({
      requestedModel: "gpt-4o",
      policy: "passthrough",
      complexity: 0,
      catalog,
      isProviderAvailable: all,
    });
    expect(r.candidates[0]!.id).toBe("gpt-4o");
    expect(r.candidates.every((m) => m.tier === "frontier")).toBe(true);
    expect(new Set(r.candidates.map((m) => m.provider)).size).toBe(3);
  });

  it("cost-optimized downgrades simple prompts to the cheapest fast model of the same provider", () => {
    const r = selectRoute({
      requestedModel: "gpt-4o",
      policy: "cost-optimized",
      complexity: 0.2,
      catalog,
      isProviderAvailable: all,
    });
    expect(r.tier).toBe("fast");
    expect(r.candidates[0]!.id).toBe("gpt-4o-mini");
  });

  it("high-accuracy always selects frontier", () => {
    const r = selectRoute({
      requestedModel: "gpt-4o-mini",
      policy: "high-accuracy",
      complexity: 0,
      catalog,
      isProviderAvailable: all,
    });
    expect(r.tier).toBe("frontier");
    expect(r.candidates[0]!.provider).toBe("openai");
  });

  it("model 'auto' uses balanced routing", () => {
    const r = selectRoute({
      requestedModel: "auto",
      policy: "passthrough",
      complexity: 0.9,
      catalog,
      isProviderAvailable: all,
    });
    expect(r.policy).toBe("balanced");
    expect(r.tier).toBe("frontier");
  });

  it("filters unavailable providers and allowed models", () => {
    const r = selectRoute({
      requestedModel: "gpt-4o",
      policy: "passthrough",
      complexity: 0,
      catalog,
      isProviderAvailable: (p) => p !== "openai" && p !== "mock",
      allowedModels: ["gpt-4o", "claude-3-7-sonnet"],
    });
    expect(r.candidates.map((m) => m.id)).toEqual(["claude-3-7-sonnet"]);
  });

  it("rejects disallowed and unknown models", () => {
    expect(() =>
      selectRoute({
        requestedModel: "gpt-4o",
        policy: "passthrough",
        complexity: 0,
        catalog,
        isProviderAvailable: all,
        allowedModels: ["gpt-4o-mini"],
      }),
    ).toThrow(RoutingError);
    expect(() =>
      selectRoute({
        requestedModel: "llama-x",
        policy: "balanced",
        complexity: 0,
        catalog,
        isProviderAvailable: all,
      }),
    ).toThrow(/does not exist/);
  });

  it("falls back to the mock provider only when nothing else is configured, with frontier as last resort", () => {
    const r = selectRoute({
      requestedModel: "auto",
      policy: "balanced",
      complexity: 0,
      catalog,
      isProviderAvailable: (p) => p === "mock",
    });
    expect(r.candidates.map((m) => m.id)).toEqual(["mock-fast", "mock-frontier"]);
  });
});

describe("costUsd", () => {
  it("prices per million tokens", () => {
    expect(
      costUsd(catalog.resolve("gpt-4o")!, { prompt_tokens: 1_000_000, completion_tokens: 100_000 }),
    ).toBeCloseTo(3.5);
    expect(catalog.resolve("claude-3-7-sonnet-20250219")!.id).toBe("claude-3-7-sonnet");
    expect(catalog.resolve("gpt-5-preview")!.inferred).toBe(true);
  });
});
