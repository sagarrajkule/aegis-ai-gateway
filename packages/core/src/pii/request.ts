import type { ChatCompletion, ChatMessage, ToolCall } from "../types.js";
import type { PiiVault } from "./vault.js";

function mapToolCalls(
  calls: ToolCall[] | undefined,
  fn: (s: string) => string,
): ToolCall[] | undefined {
  return calls?.map((c) => ({
    ...c,
    function: { ...c.function, arguments: fn(c.function.arguments) },
  }));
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
