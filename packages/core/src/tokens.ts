import type { ChatMessage } from "./types.js";
import { messageText } from "./types.js";

/**
 * Fast token estimate (~4 chars/token for English, plus per-message framing overhead).
 * Used for pre-flight TPM checks only; billing uses provider-reported usage.
 */
export function estimateTokens(text: string): number {
  if (!text) return 0;
  return Math.ceil(text.length / 4);
}

export function estimateMessagesTokens(messages: ChatMessage[]): number {
  let total = 3;
  for (const m of messages) {
    total += 4 + estimateTokens(messageText(m));
    if (m.tool_calls) total += estimateTokens(JSON.stringify(m.tool_calls));
  }
  return total;
}
