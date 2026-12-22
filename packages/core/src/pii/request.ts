import type { ChatCompletion, ChatMessage, ToolCall } from "../types.js";
import type { PiiVault } from "./vault.js";

function mapToolCalls(
  calls: ToolCall[] | undefined,
  fn: (s: string) => string,
): ToolCall[] | undefined {
  return calls?.map((c) => {
    // Non-function calls (e.g. OpenAI custom tools) carry free text in `custom.input`.
    const call = c as ToolCall & { custom?: { input?: unknown } };
    if (typeof call.function?.arguments === "string")
      return { ...c, function: { ...c.function, arguments: fn(c.function.arguments) } };
    if (typeof call.custom?.input === "string")
      return { ...call, custom: { ...call.custom, input: fn(call.custom.input) } };
    return c;
  });
}

/** Returns a deep-copied message list with all text content passed through the vault. */
export function redactMessages(messages: ChatMessage[], vault: PiiVault): ChatMessage[] {
  const fn = (s: string) => vault.redact(s);
  return messages.map((m) => {
    const content =
      typeof m.content === "string"
        ? fn(m.content)
        : Array.isArray(m.content)
          ? m.content.map((p) => (p.type === "text" ? { ...p, text: fn(p.text) } : p))
          : m.content;
    const out: ChatMessage = { ...m, content };
    const toolCalls = mapToolCalls(m.tool_calls, fn);
    if (toolCalls) out.tool_calls = toolCalls;
    return out;
  });
}

/** Every free-text string `redactMessages` would process, e.g. to send to an external detector. */
export function messageTexts(messages: ChatMessage[]): string[] {
  const out: string[] = [];
  const add = (s: string) => {
    out.push(s);
    return s;
  };
  for (const m of messages) {
    if (typeof m.content === "string") out.push(m.content);
    else if (Array.isArray(m.content))
      for (const p of m.content) if (p.type === "text") out.push(p.text);
    mapToolCalls(m.tool_calls, add);
  }
  return out.filter(Boolean);
}

export function restoreCompletion(completion: ChatCompletion, vault: PiiVault): ChatCompletion {
  if (vault.size === 0) return completion;
  const fn = (s: string) => vault.restore(s);
  return {
    ...completion,
    choices: completion.choices.map((c) => {
      const message = {
        ...c.message,
        content: c.message.content == null ? null : fn(c.message.content),
      };
      const toolCalls = mapToolCalls(c.message.tool_calls, fn);
      if (toolCalls) message.tool_calls = toolCalls;
      return { ...c, message };
    }),
  };
}
