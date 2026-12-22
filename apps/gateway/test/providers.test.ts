import type { ChatCompletionChunk, ModelSpec } from "@aegis/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { AnthropicAdapter } from "../src/providers/anthropic.js";
import { GeminiAdapter } from "../src/providers/gemini.js";
import { OpenAIAdapter } from "../src/providers/openai.js";
import { UpstreamError } from "../src/providers/types.js";

const model = (id: string, provider: ModelSpec["provider"]): ModelSpec => ({
  id,
  provider,
  upstreamId: id,
  tier: "fast",
  inputPer1M: 1,
  outputPer1M: 1,
  contextWindow: 1000,
});
const body = { model: "x", messages: [{ role: "user" as const, content: "hi" }] };
const signal = new AbortController().signal;

function respondWith(payload: unknown) {
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => Response.json(payload)),
  );
}

function respondWithSse(events: unknown[]) {
  const text = events.map((e) => `data: ${JSON.stringify(e)}\n\n`).join("");
  vi.stubGlobal(
    "fetch",
    vi.fn(async () => new Response(text, { headers: { "content-type": "text/event-stream" } })),
  );
}

async function usageOf(chunks: AsyncIterable<ChatCompletionChunk>) {
  let text = "";
  let usage: ChatCompletionChunk["usage"];
  for await (const c of chunks) {
    for (const ch of c.choices) text += ch.delta.content ?? "";
    if (c.usage) usage = c.usage;
  }
  return { text, usage };
}

afterEach(() => vi.unstubAllGlobals());

describe("Anthropic usage normalization", () => {
  const adapter = new AnthropicAdapter("k", "https://anthropic.test/v1");
  const spec = model("claude-3-5-haiku", "anthropic");

  it("counts cached input tokens as prompt tokens (JSON)", async () => {
    respondWith({
      id: "msg_1",
      content: [{ type: "text", text: "hello" }],
      stop_reason: "end_turn",
      usage: {
        input_tokens: 10,
        output_tokens: 7,
        cache_read_input_tokens: 5,
        cache_creation_input_tokens: 3,
      },
    });
    const res = await adapter.chat({ model: spec, body, signal });
    expect(res.usage).toEqual({ prompt_tokens: 18, completion_tokens: 7, total_tokens: 25 });
  });

  it("reports final output tokens from message_delta (stream)", async () => {
    respondWithSse([
      {
        type: "message_start",
        message: { id: "msg_2", usage: { input_tokens: 12, output_tokens: 1 } },
      },
      { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hi there" } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 9 } },
      { type: "message_stop" },
    ]);
    const { text, usage } = await usageOf(await adapter.chatStream({ model: spec, body, signal }));
    expect(text).toBe("Hi there");
    expect(usage).toEqual({ prompt_tokens: 12, completion_tokens: 9, total_tokens: 21 });
  });
});

describe("Gemini usage normalization", () => {
  const adapter = new GeminiAdapter("k", "https://gemini.test/v1beta");
  const spec = model("gemini-2.5-flash", "gemini");

  it("includes thinking tokens in completion tokens (JSON)", async () => {
    respondWith({
      candidates: [{ content: { parts: [{ text: "hello" }] }, finishReason: "STOP" }],
      usageMetadata: { promptTokenCount: 11, candidatesTokenCount: 4, thoughtsTokenCount: 6 },
    });
    const res = await adapter.chat({ model: spec, body, signal });
    expect(res.usage).toEqual({ prompt_tokens: 11, completion_tokens: 10, total_tokens: 21 });
  });

  it("uses the last usageMetadata of the stream", async () => {
    respondWithSse([
      {
        candidates: [{ content: { parts: [{ text: "Hel" }] } }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 1 },
      },
      {
        candidates: [{ content: { parts: [{ text: "lo" }] }, finishReason: "STOP" }],
        usageMetadata: { promptTokenCount: 8, candidatesTokenCount: 2, thoughtsTokenCount: 3 },
      },
    ]);
    const { text, usage } = await usageOf(await adapter.chatStream({ model: spec, body, signal }));
    expect(text).toBe("Hello");
    expect(usage).toEqual({ prompt_tokens: 8, completion_tokens: 5, total_tokens: 13 });
  });
});

describe("OpenAI adapter", () => {
  const adapter = new OpenAIAdapter("sk-test", "https://openai.test/v1", "org-1");
  const spec = { ...model("gpt-4o-mini", "openai"), upstreamId: "gpt-4o-mini-2024-07-18" };
  const lastCall = () => {
    const [url, init] = vi.mocked(fetch).mock.calls.at(-1)! as [string, RequestInit];
    return {
      url,
      headers: init.headers as Record<string, string>,
      body: JSON.parse(String(init.body)),
    };
  };

  it("sends the upstream model id without stream flags", async () => {
    respondWith({
      id: "c1",
      choices: [],
      usage: { prompt_tokens: 1, completion_tokens: 2, total_tokens: 3 },
    });
    const res = await adapter.chat({
      model: spec,
      body: { ...body, stream: true, stream_options: { include_usage: true } },
      signal,
    });
    expect(res.id).toBe("c1");
    const call = lastCall();
    expect(call.url).toBe("https://openai.test/v1/chat/completions");
    expect(call.headers).toMatchObject({
      authorization: "Bearer sk-test",
      "openai-organization": "org-1",
    });
    expect(call.body).toEqual({ model: "gpt-4o-mini-2024-07-18", messages: body.messages });
    expect(adapter.isConfigured()).toBe(true);
    expect(new OpenAIAdapter(undefined, "x").isConfigured()).toBe(false);
  });

  it("streams chunks until [DONE] and asks for usage", async () => {
    const text =
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "Hi" } }] })}\n\n` +
      `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 } })}\n\n` +
      "data: [DONE]\n\n" +
      `data: ${JSON.stringify({ choices: [{ index: 0, delta: { content: "ignored" } }] })}\n\n`;
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response(text)),
    );
    const out = await usageOf(await adapter.chatStream({ model: spec, body, signal }));
    expect(out).toEqual({
      text: "Hi",
      usage: { prompt_tokens: 3, completion_tokens: 1, total_tokens: 4 },
    });
    expect(lastCall().body).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it("turns an in-stream error event into an UpstreamError", async () => {
    respondWithSse([{ error: { message: "overloaded" } }]);
    await expect(usageOf(await adapter.chatStream({ model: spec, body, signal }))).rejects.toThrow(
      UpstreamError,
    );
  });

  it("returns embeddings in input order", async () => {
    respondWith({
      data: [
        { index: 1, embedding: [2] },
        { index: 0, embedding: [1] },
      ],
      usage: { prompt_tokens: 4 },
    });
    expect(await adapter.embed("text-embedding-3-small", ["a", "b"], signal)).toEqual({
      embeddings: [[1], [2]],
      promptTokens: 4,
    });
  });

  it("maps HTTP errors and network failures to UpstreamError", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async () =>
        Response.json({ error: { message: "Rate limit reached" } }, { status: 429 }),
      ),
    );
    const http = await adapter.chat({ model: spec, body, signal }).catch((e: unknown) => e);
    expect(http).toBeInstanceOf(UpstreamError);
    expect(http).toMatchObject({ provider: "openai", status: 429 });
    expect((http as Error).message).toContain("Rate limit reached");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("<html>bad gateway</html>", { status: 502 })),
    );
    const raw = await adapter.chat({ model: spec, body, signal }).catch((e: unknown) => e);
    expect((raw as Error).message).toContain("bad gateway");

    vi.stubGlobal(
      "fetch",
      vi.fn(async () => {
        throw Object.assign(new Error("t"), { name: "TimeoutError" });
      }),
    );
    const timeout = await adapter.chat({ model: spec, body, signal }).catch((e: unknown) => e);
    expect(timeout).toMatchObject({ status: null, message: "openai request failed: timed out" });
  });
});
