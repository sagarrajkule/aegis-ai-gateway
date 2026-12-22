import type {
  ChatCompletion,
  ChatCompletionChunk,
  ChatCompletionRequest,
  FinishReason,
  ToolCall,
} from "@aegis/core";
import { messageText, readSse } from "@aegis/core";
import { nowSeconds, postJson, randomId } from "./http.js";
import type { ChatCallInput, EmbedResult, ProviderAdapter } from "./types.js";
import { UpstreamError } from "./types.js";

type GeminiPart =
  | { text: string; thought?: boolean }
  | { inlineData: { mimeType: string; data: string } }
  | { functionCall: { name: string; args: unknown } }
  | { functionResponse: { name: string; response: unknown } };

interface GeminiContent {
  role: "user" | "model";
  parts: GeminiPart[];
}

interface GeminiResponse {
  candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string; index?: number }>;
  usageMetadata?: {
    promptTokenCount?: number;
    candidatesTokenCount?: number;
    thoughtsTokenCount?: number;
  };
  promptFeedback?: { blockReason?: string };
  error?: { message: string; code: number };
}

const UNSUPPORTED_SCHEMA_KEYS = new Set([
  "$schema",
  "additionalProperties",
  "strict",
  "$id",
  "$defs",
  "examples",
]);

/** Gemini accepts an OpenAPI subset of JSON Schema; drop keys it rejects. */
export function sanitizeSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(sanitizeSchema);
  if (schema && typeof schema === "object") {
    return Object.fromEntries(
      Object.entries(schema)
        .filter(([k]) => !UNSUPPORTED_SCHEMA_KEYS.has(k))
        .map(([k, v]) => [k, sanitizeSchema(v)]),
    );
  }
  return schema;
}

function safeJson(s: string): unknown {
  try {
    return JSON.parse(s);
  } catch {
    return {};
  }
}

export function toGeminiRequest(body: ChatCompletionRequest): Record<string, unknown> {
  const system = body.messages
    .filter((m) => m.role === "system" || m.role === "developer")
    .map(messageText)
    .filter(Boolean)
    .join("\n\n");
  const toolNames = new Map<string, string>();
  const contents: GeminiContent[] = [];

  for (const m of body.messages) {
    if (m.role === "system" || m.role === "developer") continue;
    const parts: GeminiPart[] = [];
    let role: GeminiContent["role"] = m.role === "assistant" ? "model" : "user";
    if (m.role === "tool") {
      const name = toolNames.get(m.tool_call_id ?? "") ?? "tool";
      parts.push({ functionResponse: { name, response: { content: messageText(m) } } });
      role = "user";
    } else if (typeof m.content === "string") {
      if (m.content) parts.push({ text: m.content });
    } else if (Array.isArray(m.content)) {
      for (const p of m.content) {
        if (p.type === "text") parts.push({ text: p.text });
        else {
          const match = /^data:([^;]+);base64,(.*)$/s.exec(p.image_url.url);
          parts.push(
            match
              ? { inlineData: { mimeType: match[1]!, data: match[2]! } }
              : { text: `[image: ${p.image_url.url}]` },
          );
        }
      }
    }
    for (const tc of m.tool_calls ?? []) {
      toolNames.set(tc.id, tc.function.name);
      parts.push({
        functionCall: { name: tc.function.name, args: safeJson(tc.function.arguments) },
      });
    }
    if (parts.length === 0) continue;
    const last = contents[contents.length - 1];
    if (last && last.role === role) last.parts.push(...parts);
    else contents.push({ role, parts });
  }

  const generationConfig: Record<string, unknown> = {};
  if (body.temperature != null) generationConfig.temperature = body.temperature;
  if (body.top_p != null) generationConfig.topP = body.top_p;
  const maxTokens = body.max_completion_tokens ?? body.max_tokens;
  if (maxTokens != null) generationConfig.maxOutputTokens = maxTokens;
  if (body.stop)
    generationConfig.stopSequences = Array.isArray(body.stop) ? body.stop : [body.stop];
  if (body.seed != null) generationConfig.seed = body.seed;
  if (
    body.response_format?.type === "json_object" ||
    body.response_format?.type === "json_schema"
  ) {
    generationConfig.responseMimeType = "application/json";
  }

  const req: Record<string, unknown> = { contents };
  if (system) req.systemInstruction = { parts: [{ text: system }] };
  if (Object.keys(generationConfig).length) req.generationConfig = generationConfig;
  if (body.tools?.length) {
    req.tools = [
      {
        functionDeclarations: body.tools.map((t) => ({
          name: t.function.name,
          description: t.function.description,
          ...(t.function.parameters ? { parameters: sanitizeSchema(t.function.parameters) } : {}),
        })),
      },
    ];
    const tc = body.tool_choice;
    if (tc === "none") req.toolConfig = { functionCallingConfig: { mode: "NONE" } };
    else if (tc === "required") req.toolConfig = { functionCallingConfig: { mode: "ANY" } };
    else if (tc && typeof tc === "object") {
      req.toolConfig = {
        functionCallingConfig: { mode: "ANY", allowedFunctionNames: [tc.function.name] },
      };
    }
  }
  return req;
}

export function mapFinishReason(reason: string | undefined, hasToolCalls: boolean): FinishReason {
  if (hasToolCalls) return "tool_calls";
  switch (reason) {
    case undefined:
      return null;
    case "STOP":
      return "stop";
    case "MAX_TOKENS":
      return "length";
    case "SAFETY":
    case "RECITATION":
    case "BLOCKLIST":
    case "PROHIBITED_CONTENT":
    case "SPII":
      return "content_filter";
    default:
      return "stop";
  }
}

function splitParts(parts: GeminiPart[] | undefined): { text: string; toolCalls: ToolCall[] } {
  let text = "";
  const toolCalls: ToolCall[] = [];
  for (const p of parts ?? []) {
    if ("text" in p && !p.thought) text += p.text;
    else if ("functionCall" in p) {
      toolCalls.push({
        id: randomId("call_"),
        type: "function",
        function: {
          name: p.functionCall.name,
          arguments: JSON.stringify(p.functionCall.args ?? {}),
        },
      });
    }
  }
  return { text, toolCalls };
}

function usageOf(res: GeminiResponse) {
  const prompt = res.usageMetadata?.promptTokenCount ?? 0;
  const completion =
    (res.usageMetadata?.candidatesTokenCount ?? 0) + (res.usageMetadata?.thoughtsTokenCount ?? 0);
  return {
    prompt_tokens: prompt,
    completion_tokens: completion,
    total_tokens: prompt + completion,
  };
}

export function fromGeminiResponse(res: GeminiResponse, model: string): ChatCompletion {
  const candidates = res.candidates ?? [];
  return {
    id: randomId("chatcmpl-"),
    object: "chat.completion",
    created: nowSeconds(),
    model,
    choices:
      candidates.length === 0
        ? [
            {
              index: 0,
              message: { role: "assistant", content: "" },
              finish_reason: res.promptFeedback?.blockReason ? "content_filter" : "stop",
            },
          ]
        : candidates.map((c, i) => {
            const { text, toolCalls } = splitParts(c.content?.parts);
            return {
              index: c.index ?? i,
              message: {
                role: "assistant" as const,
                content: text || (toolCalls.length ? null : ""),
                ...(toolCalls.length ? { tool_calls: toolCalls } : {}),
              },
              finish_reason: mapFinishReason(c.finishReason, toolCalls.length > 0),
            };
          }),
    usage: usageOf(res),
  };
}

export class GeminiAdapter implements ProviderAdapter {
  readonly id = "gemini" as const;

  constructor(
    private readonly apiKey: string | undefined,
    private readonly baseUrl: string,
  ) {}

  isConfigured(): boolean {
    return Boolean(this.apiKey);
  }

  private headers(): Record<string, string> {
    return { "x-goog-api-key": this.apiKey ?? "" };
  }

  async chat({ model, body, signal }: ChatCallInput): Promise<ChatCompletion> {
    const url = `${this.baseUrl}/models/${encodeURIComponent(model.upstreamId)}:generateContent`;
    const res = await postJson(this.id, url, this.headers(), toGeminiRequest(body), signal);
    return fromGeminiResponse((await res.json()) as GeminiResponse, model.id);
  }

  async chatStream({
    model,
    body,
    signal,
  }: ChatCallInput): Promise<AsyncIterable<ChatCompletionChunk>> {
    const url = `${this.baseUrl}/models/${encodeURIComponent(model.upstreamId)}:streamGenerateContent?alt=sse`;
    const res = await postJson(this.id, url, this.headers(), toGeminiRequest(body), signal);
    const provider = this.id;
    return (async function* () {
      const id = randomId("chatcmpl-");
      const created = nowSeconds();
      let usage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };
      let finish: FinishReason = null;
      let toolIndex = 0;
      let first = true;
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
        const data = JSON.parse(evt.data) as GeminiResponse;
        if (data.error)
          throw new UpstreamError(provider, data.error.code ?? 500, data.error.message);
        if (data.usageMetadata) usage = usageOf(data);
        const cand = data.candidates?.[0];
        const { text, toolCalls } = splitParts(cand?.content?.parts);
        if (first) {
          yield chunk({ role: "assistant", content: "" });
          first = false;
        }
        if (text) yield chunk({ content: text });
        if (toolCalls.length) {
          yield chunk({
            tool_calls: toolCalls.map((tc) => ({
              index: toolIndex++,
              id: tc.id,
              type: "function" as const,
              function: tc.function,
            })),
          });
        }
        if (cand?.finishReason) finish = mapFinishReason(cand.finishReason, toolIndex > 0);
        else if (data.promptFeedback?.blockReason) finish = "content_filter";
      }
      yield chunk({}, finish ?? "stop");
      yield { id, object: "chat.completion.chunk", created, model: model.id, choices: [], usage };
    })();
  }

  async embed(model: string, input: string[], signal: AbortSignal): Promise<EmbedResult> {
    const url = `${this.baseUrl}/models/${encodeURIComponent(model)}:batchEmbedContents`;
    const res = await postJson(
      this.id,
      url,
      this.headers(),
      {
        requests: input.map((text) => ({
          model: `models/${model}`,
          content: { parts: [{ text }] },
        })),
      },
      signal,
    );
    const json = (await res.json()) as { embeddings: Array<{ values: number[] }> };
    return {
      embeddings: json.embeddings.map((e) => e.values),
      promptTokens: input.reduce((n, s) => n + Math.ceil(s.length / 4), 0),
    };
  }
}
