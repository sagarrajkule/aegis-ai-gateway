import { createServer } from "node:http";
// Minimal OpenAI-compatible upstream: echoes the last user message (so redaction is visible).
createServer((req, res) => {
  let raw = "";
  req.on("data", (d) => (raw += d));
  req.on("end", () => {
    if (req.url?.endsWith("/models")) return res.end(JSON.stringify({ data: [] }));
    const body = JSON.parse(raw || "{}");
    const last = body.messages?.at(-1)?.content ?? "";
    console.log("upstream received:", JSON.stringify(last));
    const content = `You said: ${typeof last === "string" ? last : JSON.stringify(last)}`;
    if (body.stream) {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: { role: "assistant", content } }] })}\n\n`,
      );
      res.write(
        `data: ${JSON.stringify({ id: "c1", object: "chat.completion.chunk", model: body.model, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 } })}\n\n`,
      );
      return res.end("data: [DONE]\n\n");
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end(
      JSON.stringify({
        id: "c1",
        object: "chat.completion",
        created: Math.floor(Date.now() / 1000),
        model: body.model,
        choices: [{ index: 0, message: { role: "assistant", content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 20, completion_tokens: 10, total_tokens: 30 },
      }),
    );
  });
}).listen(9999, () => console.log("fake openai on 9999"));
