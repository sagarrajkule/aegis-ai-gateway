import type { ChatCompletion, ChatCompletionChunk } from "@aegis/core";
import { readSse } from "@aegis/core";
import { postJson } from "./http.js";
import type { ChatCallInput, EmbedResult, ProviderAdapter } from "./types.js";
import { UpstreamError } from "./types.js";

export class OpenAIAdapter implements ProviderAdapter {
  readonly id = "openai" as const;

  constructor(
    private readonly apiKey: string | undefined,
    private readonly baseUrl: string,
    private readonly organization?: string,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { authorization: `Bearer ${this.apiKey}` };
    if (this.organization) h["openai-organization"] = this.organization;
    return h;
  }

  async chat({ model, body, signal }: ChatCallInput): Promise<ChatCompletion> {
    const { stream: _s, stream_options: _so, ...rest } = body;
    const res = await postJson(
      this.id,
      `${this.baseUrl}/chat/completions`,
      this.headers(),
      { ...rest, model: model.upstreamId },
      signal,
    );
    return (await res.json()) as ChatCompletion;
  }

  async chatStream({
    model,
    body,
    signal,
  }: ChatCallInput): Promise<AsyncIterable<ChatCompletionChunk>> {
    const res = await postJson(
      this.id,
      `${this.baseUrl}/chat/completions`,
      this.headers(),
      { ...body, model: model.upstreamId, stream: true, stream_options: { include_usage: true } },
      signal,
    );
    const provider = this.id;
    return (async function* () {
      for await (const evt of readSse(res.body!)) {
        if (evt.data === "[DONE]") return;
        const parsed = JSON.parse(evt.data) as ChatCompletionChunk & {
          error?: { message: string };
        };
        if (parsed.error) throw new UpstreamError(provider, 500, parsed.error.message);
        yield parsed;
      }
    })();
  }

  async embed(model: string, input: string[], signal: AbortSignal): Promise<EmbedResult> {
    const res = await postJson(
      this.id,
      `${this.baseUrl}/embeddings`,
      this.headers(),
      { model, input },
      signal,
    );
    const json = (await res.json()) as {
      data: Array<{ index: number; embedding: number[] }>;
      usage?: { prompt_tokens: number };
    };
    return {
      embeddings: json.data.sort((a, b) => a.index - b.index).map((d) => d.embedding),
      promptTokens: json.usage?.prompt_tokens ?? 0,
    };
  }
}
