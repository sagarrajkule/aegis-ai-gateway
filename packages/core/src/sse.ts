export interface SseEvent {
  event?: string;
  data: string;
  id?: string;
}

/**
 * Incremental Server-Sent Events parser (WHATWG spec subset).
 * Feed decoded text chunks via push(); complete events are returned.
 */
export class SseParser {
  private buffer = "";

  push(chunk: string): SseEvent[] {
    this.buffer += chunk;
    const events: SseEvent[] = [];
    // Normalise CRLF so a single delimiter check works.
    this.buffer = this.buffer.replace(/\r\n?/g, "\n");
    let idx: number;
    while ((idx = this.buffer.indexOf("\n\n")) !== -1) {
      const raw = this.buffer.slice(0, idx);
      this.buffer = this.buffer.slice(idx + 2);
      const evt = parseBlock(raw);
      if (evt) events.push(evt);
    }
    return events;
  }

  flush(): SseEvent[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (!rest) return [];
    const evt = parseBlock(rest);
    return evt ? [evt] : [];
  }
}

function parseBlock(block: string): SseEvent | null {
  const data: string[] = [];
  let event: string | undefined;
  let id: string | undefined;
  for (const line of block.split("\n")) {
    if (!line || line.startsWith(":")) continue;
    const colon = line.indexOf(":");
    const field = colon === -1 ? line : line.slice(0, colon);
    let value = colon === -1 ? "" : line.slice(colon + 1);
    if (value.startsWith(" ")) value = value.slice(1);
    if (field === "data") data.push(value);
    else if (field === "event") event = value;
    else if (field === "id") id = value;
  }
  if (data.length === 0 && !event) return null;
  return { event, data: data.join("\n"), id };
}

/** Parse an SSE byte stream into events. */
export async function* readSse(body: ReadableStream<Uint8Array>): AsyncGenerator<SseEvent> {
  const decoder = new TextDecoder();
  const parser = new SseParser();
  const reader = body.getReader();
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      for (const evt of parser.push(decoder.decode(value, { stream: true }))) yield evt;
    }
    for (const evt of parser.push(decoder.decode())) yield evt;
    for (const evt of parser.flush()) yield evt;
  } finally {
    reader.releaseLock();
  }
}

export function encodeSse(data: string, event?: string): string {
  const lines = data.split("\n").map((l) => `data: ${l}`);
  return `${event ? `event: ${event}\n` : ""}${lines.join("\n")}\n\n`;
}
