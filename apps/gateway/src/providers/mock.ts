import type { ChatCompletion, ChatCompletionChunk, ChatCompletionRequest } from "@aegis/core";
import { estimateMessagesTokens, estimateTokens, messageText } from "@aegis/core";
import { nowSeconds, randomId } from "./http.js";
import type { ChatCallInput, EmbedResult, ProviderAdapter } from "./types.js";
import { UpstreamError } from "./types.js";

const FAIL_DIRECTIVE = /\[\[mock:fail:(\d{3})(?::([\w.-]+))?\]\]/;

function sleep(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (ms <= 0) return resolve();
    const t = setTimeout(resolve, ms);
    signal.addEventListener(
      "abort",
      () => {
        clearTimeout(t);
        reject(new UpstreamError("mock", null, "mock request aborted"));
      },
      { once: true },
    );
  });
}

/**
 * Deterministic offline provider for local development, demos and tests.
 * Echoes the (already redacted) last user message so PII round-trips are observable.
 * Include "[[mock:fail:503]]" in a prompt to simulate an upstream failure, or
 * "[[mock:fail:503:mock-fast]]" to fail only that model (demonstrates failover).
 */
export class MockAdapter implements ProviderAdapter {
  readonly id = "mock" as const;

  constructor(
    private readonly enabled: boolean,
    private readonly latencyMs: number,
  ) {}

  isConfigured(): boolean {
    return this.enabled;
  }

  private reply(body: ChatCompletionRequest, model: string): string {
    const lastUser = [...body.messages].reverse().find((m) => m.role === "user");
    const text = lastUser ? messageText(lastUser) : "";
    const fail = FAIL_DIRECTIVE.exec(text);
    if (fail && (!fail[2] || fail[2] === model))
      throw new UpstreamError(this.id, Number(fail[1]), `mock injected failure ${fail[1]}`);
    return `[${model}] You said: "${text}". This is a mock response from AegisAI.`;
  }

  async chat({ model, body, signal }: ChatCallInput): Promise<ChatCompletion> {
    const content = this.reply(body, model.id);
    await sleep(this.latencyMs, signal);
    const prompt = estimateMessagesTokens(body.messages);
    const completion = estimateTokens(content);
    return {
      id: randomId("chatcmpl-"),
      object: "chat.completion",
      created: nowSeconds(),
      model: model.id,
      choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: {
        prompt_tokens: prompt,
        completion_tokens: completion,
        total_tokens: prompt + completion,
      },
    };
  }

  async chatStream({
    model,
    body,
    signal,
  }: ChatCallInput): Promise<AsyncIterable<ChatCompletionChunk>> {
    const content = this.reply(body, model.id);
    await sleep(this.latencyMs, signal);
    const latency = this.latencyMs;
    return (async function* () {
      const id = randomId("chatcmpl-");
      const created = nowSeconds();
      const base = { id, object: "chat.completion.chunk" as const, created, model: model.id };
      yield {
        ...base,
        choices: [
          { index: 0, delta: { role: "assistant" as const, content: "" }, finish_reason: null },
        ],
      };
      // Small pieces deliberately split placeholders across chunk boundaries.
      for (let i = 0; i < content.length; i += 5) {
        await sleep(Math.min(5, latency), signal);
        yield {
          ...base,
          choices: [{ index: 0, delta: { content: content.slice(i, i + 5) }, finish_reason: null }],
        };
      }
      yield { ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" as const }] };
      const prompt = estimateMessagesTokens(body.messages);
      const completion = estimateTokens(content);
      yield {
        ...base,
        choices: [],
        usage: {
          prompt_tokens: prompt,
          completion_tokens: completion,
          total_tokens: prompt + completion,
        },
      };
    })();
  }

  async embed(_model: string, input: string[]): Promise<EmbedResult> {
    return {
      embeddings: input.map((s) =>
        Array.from(
          { length: 8 },
          (_, i) => ((s.charCodeAt(i % Math.max(1, s.length)) || 0) % 13) / 13,
        ),
      ),
      promptTokens: input.reduce((n, s) => n + estimateTokens(s), 0),
    };
  }
}
