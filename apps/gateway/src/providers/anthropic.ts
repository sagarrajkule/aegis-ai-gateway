import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionRequest,
  ChatMessage,
  FinishReason,
  ToolCall,
} from "@aegis/core";
import { messageText, readSse } from "@aegis/core";
import { nowSeconds, postJson, randomId } from "./http.js";
import type { ChatCallInput, ProviderAdapter } from "./types.js";
import { UpstreamError } from "./types.js";

const API_VERSION = "2023-06-01";
const DEFAULT_MAX_TOKENS = 4096;

type AnthropicBlock =
  | { type: "text"; text: string }
  | {
      type: "image";
      source: { type: "base64"; media_type: string; data: string } | { type: "url"; url: string };
    }
  | { type: "tool_use"; id: string; name: string; input: unknown }
  | { type: "tool_result"; tool_use_id: string; content: string };

interface AnthropicMessage {
  role: "user" | "assistant";
  content: AnthropicBlock[];
}

interface AnthropicResponse {
  id: string;
  content: Array<
    { type: "text"; text: string } | { type: "tool_use"; id: string; name: string; input: unknown }
  >;
  stop_reason: string | null;
  usage: {
    input_tokens: number;
    output_tokens: number;
    cache_read_input_tokens?: number;
    cache_creation_input_tokens?: number;
  };
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

function toBlocks(m: ChatMessage): AnthropicBlock[] {
  if (m.role === "tool") {
    return [{ type: "tool_result", tool_use_id: m.tool_call_id ?? "", content: messageText(m) }];
  }
  const blocks: AnthropicBlock[] = [];
  if (typeof m.content === "string") {
    if (m.content) blocks.push({ type: "text", text: m.content });
  } else if (Array.isArray(m.content)) {
    for (const p of m.content) {
      if (p.type === "text") {
        if (p.text) blocks.push({ type: "text", text: p.text });
      } else {
        const match = /^data:([^;]+);base64,(.*)$/s.exec(p.image_url.url);
        blocks.push({
          type: "image",
          source: match
            ? { type: "base64", media_type: match[1]!, data: match[2]! }
            : { type: "url", url: p.image_url.url },
        });
      }
    }
  }
  for (const tc of m.tool_calls ?? []) {
    blocks.push({
      type: "tool_use",
      id: tc.id,
      name: tc.function.name,
      input: safeJson(tc.function.arguments),
    });
  }
  return blocks;
}

export function toAnthropicRequest(
  body: ChatCompletionRequest,
  upstreamModel: string,
): Record<string, unknown> {
  const system = body.messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map(messageText)
    .filter(Boolean)
    .join("\n\n");

  const messages: AnthropicMessage[] = [];
  for (const m of body.messages) {
    if (m.role === "system" || m.role === "developer") continue;
    const role = m.role === "assistant" ? "assistant" : "user";
    const blocks = toBlocks(m);
    if (blocks.length === 0) continue;
    const last = messages[messages.length - 1];
    // Anthropic requires strictly alternating roles; merge consecutive turns.
    if (last && last.role === role) last.content.push(...blocks);
    else messages.push({ role, content: blocks });
  }

  const req: Record<string, unknown> = {
    model: upstreamModel,
    messages,
    max_tokens: body.max_completion_tokens ?? body.max_tokens ?? DEFAULT_MAX_TOKENS,
  };
  if (system) req.system = system;
  if (body.temperature != null) req.temperature = Math.min(1, Math.max(0, body.temperature));
  if (body.top_p != null) req.top_p = body.top_p;
  if (body.stop) req.stop_sequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.user) req.metadata = { user_id: body.user };
  if (body.tools?.length) {
    req.tools = body.tools.map((t) => ({
      name: t.function.name,
      description: t.function.description,
      input_schema: t.function.parameters ?? { type: "object", properties: {} },
    }));
    const tc = body.tool_choice;
    if (tc === "required") req.tool_choice = { type: "any" };
    else if (tc === "none") req.tool_choice = { type: "none" };
    else if (tc && typeof tc === "object")
      req.tool_choice = { type: "tool", name: tc.function.name };
  }
  return req;
}

export function mapStopReason(reason: string | null | undefined): FinishReason {
  switch (reason) {
    case "max_tokens":
      return "length";
    case "tool_use":
      return "tool_calls";
    case "refusal":
      return "content_filter";
    case null:
    case undefined:
      return null;
    default:
      return "stop";
  }
}

export function fromAnthropicResponse(res: AnthropicResponse, model: string): ChatCompletion {
  const text = res.content
    .filter((b) => b.type === "text")
    .map((b) => (b as { text: string }).text)
    .join("");
  const toolCalls: ToolCall[] = res.content
    .filter(
      (b): b is { type: "tool_use"; id: string; name: string; input: unknown } =>
        b.type === "tool_use",
    )
    .map((b) => ({
      id: b.id,
      type: "function",
      function: { name: b.name, arguments: JSON.stringify(b.input ?? {}) },
    }));
  const prompt =
    res.usage.input_tokens +
    (res.usage.cache_read_input_tokens ?? 0) +
    (res.usage.cache_creation_input_tokens ?? 0);
  return {
    id: res.id ? `chatcmpl-${res.id}` : randomId("chatcmpl-"),
    object: "chat.completion",
    created: nowSeconds(),
    model,
    choices: [
      {
        index: 0,
        message: {
          role: "assistant",
          content: text || (toolCalls.length ? null : ""),
          ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
        },
        finish_reason: mapStopReason(res.stop_reason),
      },
    ],
    usage: {
      prompt_tokens: prompt,
      completion_tokens: res.usage.output_tokens,
      total_tokens: prompt + res.usage.output_tokens,
    },
  };
}

export class AnthropicAdapter implements ProviderAdapter {
  readonly id = "anthropic" as const;

  constructor(
    private readonly apiKey: string | undefined,
    private readonly baseUrl: string,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  private headers(): Record<string, string> {
    return { "x-api-key": this.apiKey ?? "", "anthropic-version": API_VERSION };
  }

  async chat({ model, body, signal }: ChatCallInput): Promise<ChatCompletion> {
    const res = await postJson(
      this.id,
      `${this.baseUrl}/messages`,
      this.headers(),
      toAnthropicRequest(body, model.upstreamId),
      signal,
    );
    return fromAnthropicResponse((await res.json()) as AnthropicResponse, model.id);
  }

  async chatStream({
    model,
    body,
    signal,
  }: ChatCallInput): Promise<AsyncIterable<ChatCompletionChunk>> {
    const res = await postJson(
      this.id,
      `${this.baseUrl}/messages`,
      this.headers(),
      { ...toAnthropicRequest(body, model.upstreamId), stream: true },
      signal,
    );
    const provider = this.id;
    return (async function* () {
      let id = randomId("chatcmpl-");
      const created = nowSeconds();
      let promptTokens = 0;
      let completionTokens = 0;
      let finish: FinishReason = null;
      const toolIndexByBlock = new Map<number, number>();
      const chunk = (
        delta: ChatCompletionChunk["choices"][0]["delta"],
        finish_reason: FinishReason = null,
      ): ChatCompletionChunk => ({
        id,
        object: "chat.completion.chunk",
        created,
        model: model.id,
        choices: [{ index: 0, delta, finish_reason }],
      });

      for await (const evt of readSse(res.body!)) {
        const data = JSON.parse(evt.data) as Record<string, any>; // eslint-disable-line @typescript-eslint/no-explicit-any
        switch (data.type) {
          case "message_start": {
            const u = data.message?.usage ?? {};
            id = `chatcmpl-${data.message?.id ?? id}`;
            promptTokens =
              (u.input_tokens ?? 0) +
              (u.cache_read_input_tokens ?? 0) +
              (u.cache_creation_input_tokens ?? 0);
            completionTokens = u.output_tokens ?? 0;
            yield chunk({ role: "assistant", content: "" });
            break;
          }
          case "content_block_start": {
            const block = data.content_block;
            if (block?.type === "tool_use") {
              const idx = toolIndexByBlock.size;
              toolIndexByBlock.set(data.index, idx);
              yield chunk({
                tool_calls: [
                  {
                    index: idx,
                    id: block.id,
                    type: "function",
                    function: { name: block.name, arguments: "" },
                  },
                ],
              });
            } else if (block?.type === "text" && block.text) {
              yield chunk({ content: block.text });
            }
            break;
          }
          case "content_block_delta": {
            const d = data.delta;
            if (d?.type === "text_delta") yield chunk({ content: d.text });
            else if (d?.type === "input_json_delta") {
              const idx = toolIndexByBlock.get(data.index) ?? 0;
              yield chunk({
                tool_calls: [{ index: idx, function: { arguments: d.partial_json } }],
              });
            }
            break;
          }
          case "message_delta":
            finish = mapStopReason(data.delta?.stop_reason);
            if (data.usage?.output_tokens != null) completionTokens = data.usage.output_tokens;
            break;
          case "error":
            throw new UpstreamError(
              provider,
              data.error?.type === "overloaded_error" ? 529 : 500,
              data.error?.message ?? "stream error",
            );
          case "message_stop":
            yield chunk({}, finish ?? "stop");
            yield {
              id,
              object: "chat.completion.chunk",
              created,
              model: model.id,
              choices: [],
              usage: {
                prompt_tokens: promptTokens,
                completion_tokens: completionTokens,
                total_tokens: promptTokens + completionTokens,
              },
            };
            return;
        }
      }
    })();
  }
}
