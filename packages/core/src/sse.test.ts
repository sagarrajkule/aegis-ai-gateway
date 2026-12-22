import { describe, expect, it } from "vitest";
import { SseParser, encodeSse, readSse } from "./sse.js";

describe("SseParser", () => {
  it("parses events split across chunks with CRLF and comments", () => {
    const p = new SseParser();
    expect(p.push(": ping\r\nevent: message_start\r\ndata: {\"a\"")).toEqual([]);
    expect(p.push(":1}\r\n\r\ndata: [DONE]\n\n")).toEqual([
      { event: "message_start", data: '{"a":1}', id: undefined },
      { event: undefined, data: "[DONE]", id: undefined },
    ]);
  });

  it("reads a byte stream", async () => {
    const body = new Response(encodeSse('{"x":1}') + encodeSse("[DONE]")).body!;
    const out: string[] = [];
    for await (const e of readSse(body)) out.push(e.data);
    expect(out).toEqual(['{"x":1}', "[DONE]"]);
  });
});
