import { describe, expect, it } from "vitest";
import type { ChatMessage } from "../types.js";
import { detectPii } from "./detectors.js";
import { messageTexts, redactMessages, restoreCompletion } from "./request.js";
import { verhoeffValid } from "./validators.js";
import { PiiVault, StreamRehydrator } from "./vault.js";

function withVerhoeffCheckDigit(base: string): string {
  for (let d = 0; d <= 9; d++) if (verhoeffValid(base + d)) return base + d;
  throw new Error("unreachable");
}

describe("detectPii", () => {
  it("detects the README example (email + Indian phone)", () => {
    const text = "Send invoice receipt to rahul.sharma@example.com or call +91-9876543210.";
    const types = detectPii(text).map((e) => [e.type, e.value]);
    expect(types).toEqual([
      ["EMAIL", "rahul.sharma@example.com"],
      ["PHONE", "+91-9876543210"],
    ]);
  });

  it("detects cards only when Luhn-valid", () => {
    expect(detectPii("card 4111 1111 1111 1111 ok")[0]?.type).toBe("CREDIT_CARD");
    expect(detectPii("card 4111 1111 1111 1112 ok").some((e) => e.type === "CREDIT_CARD")).toBe(
      false,
    );
  });

  it("detects Aadhaar only when Verhoeff-valid", () => {
    const valid = withVerhoeffCheckDigit("23456789012");
    const formatted = `${valid.slice(0, 4)} ${valid.slice(4, 8)} ${valid.slice(8)}`;
    expect(detectPii(`aadhaar ${formatted}`)[0]).toMatchObject({
      type: "AADHAAR",
      value: formatted,
    });
    const invalid = valid.slice(0, 11) + ((Number(valid[11]) + 1) % 10);
    expect(detectPii(`aadhaar ${invalid}`).some((e) => e.type === "AADHAAR")).toBe(false);
  });

  it("detects SSN, PAN, IPs and API keys", () => {
    const text =
      "ssn 123-45-6789 pan ABCPE1234F ip 10.0.12.7 key sk-proj-abcdefghijklmnopqrstuvwxyz012345 aws AKIAIOSFODNN7EXAMPLE";
    expect(detectPii(text).map((e) => e.type)).toEqual([
      "SSN",
      "PAN",
      "IP_ADDRESS",
      "API_KEY",
      "API_KEY",
    ]);
  });

  it("does not flag ordinary numbers, versions or invalid IPs", () => {
    expect(detectPii("Version 1.2.3.4000 costs 1999 dollars, order 12345, ip 999.1.1.1")).toEqual(
      [],
    );
  });

  it("respects a type allow-list", () => {
    const only = new Set(["EMAIL"] as const);
    expect(detectPii("a@b.co +1 415 555 0100", only).map((e) => e.type)).toEqual(["EMAIL"]);
  });
});

describe("PiiVault", () => {
  it("redacts consistently and restores", () => {
    const vault = new PiiVault();
    const redacted = vault.redact("mail a@x.io and b@y.io, again a@x.io");
    expect(redacted).toBe("mail [EMAIL_1] and [EMAIL_2], again [EMAIL_1]");
    expect(vault.size).toBe(2);
    expect(vault.stats).toEqual({ EMAIL: 3 });
    expect(vault.restore("reply to [EMAIL_2] and [email_1]; keep [EMAIL_9]")).toBe(
      "reply to b@y.io and a@x.io; keep [EMAIL_9]",
    );
  });

  it("redacts all messages and tool-call arguments with a shared vault", () => {
    const vault = new PiiVault();
    const messages: ChatMessage[] = [
      { role: "system", content: "Operator: ops@corp.com" },
      { role: "user", content: [{ type: "text", text: "I am ops@corp.com" }] },
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "1",
            type: "function",
            function: { name: "mail", arguments: '{"to":"ops@corp.com"}' },
          },
        ],
      },
    ];
    const out = redactMessages(messages, vault);
    expect(out[0]!.content).toBe("Operator: [EMAIL_1]");
    expect(out[1]!.content).toEqual([{ type: "text", text: "I am [EMAIL_1]" }]);
    expect(out[2]!.tool_calls![0]!.function.arguments).toBe('{"to":"[EMAIL_1]"}');
    expect(messages[0]!.content).toBe("Operator: ops@corp.com");

    const restored = restoreCompletion(
      {
        id: "x",
        object: "chat.completion",
        created: 0,
        model: "m",
        choices: [
          {
            index: 0,
            finish_reason: "stop",
            message: { role: "assistant", content: "Hi [EMAIL_1]" },
          },
        ],
      },
      vault,
    );
    expect(restored.choices[0]!.message.content).toBe("Hi ops@corp.com");
  });
});

describe("custom tool calls", () => {
  it("redacts and restores custom.input and tolerates calls without function", () => {
    const vault = new PiiVault();
    const call = { id: "c1", type: "custom", custom: { name: "t", input: "mail a@b.co" } };
    const [m] = redactMessages(
      [{ role: "assistant", content: null, tool_calls: [call] } as unknown as ChatMessage],
      vault,
    );
    const input = (m!.tool_calls![0] as unknown as typeof call).custom.input;
    expect(input).not.toContain("a@b.co");
    const restored = restoreCompletion(
      {
        id: "x",
        object: "chat.completion",
        created: 0,
        model: "m",
        choices: [
          {
            index: 0,
            finish_reason: "tool_calls",
            message: { role: "assistant", content: null, tool_calls: m!.tool_calls },
          },
        ],
      },
      vault,
    );
    const out = restored.choices[0]!.message.tool_calls![0] as unknown as typeof call;
    expect(out.custom.input).toBe("mail a@b.co");
  });
});

describe("StreamRehydrator", () => {
  it("restores placeholders split across arbitrary chunk boundaries", () => {
    const vault = new PiiVault();
    vault.redact("rahul.sharma@example.com +91-9876543210");
    const output = "Email [EMAIL_1] or call [PHONE_1] [not a placeholder] [x";
    for (let size = 1; size <= 7; size++) {
      const r = new StreamRehydrator(vault);
      let out = "";
      for (let i = 0; i < output.length; i += size) out += r.push(output.slice(i, i + size));
      out += r.flush();
      expect(out).toBe(
        "Email rahul.sharma@example.com or call +91-9876543210 [not a placeholder] [x",
      );
    }
  });

  it("is a passthrough when nothing was redacted", () => {
    const r = new StreamRehydrator(new PiiVault());
    expect(r.push("[EMA")).toBe("[EMA");
  });
});

describe("external detector terms", () => {
  it("redacts and restores names and locations found by a model", () => {
    const vault = new PiiVault();
    vault.addTerms([
      { type: "PERSON", value: "Alice Johnson" },
      { type: "LOCATION", value: "221B Baker Street" },
      { type: "PERSON", value: "x" },
    ]);
    const red = vault.redact("Alice Johnson lives at 221B Baker Street. Ask Alice Johnson.");
    expect(red).toBe("[PERSON_1] lives at [LOCATION_1]. Ask [PERSON_1].");
    expect(vault.stats).toEqual({ PERSON: 2, LOCATION: 1 });
    expect(vault.restore(red)).toBe("Alice Johnson lives at 221B Baker Street. Ask Alice Johnson.");
  });

  it("lets regex detectors win overlaps and honours PII_ENTITY_TYPES", () => {
    const vault = new PiiVault(new Set(["EMAIL"] as const));
    vault.addTerms([{ type: "PERSON", value: "alice" }]);
    expect(vault.redact("alice@example.com and alice")).toBe("[EMAIL_1] and alice");
  });

  it("collects every text that is redacted", () => {
    expect(
      messageTexts([
        { role: "user", content: [{ type: "text", text: "a" }] },
        {
          role: "assistant",
          content: "b",
          tool_calls: [{ id: "1", type: "function", function: { name: "f", arguments: "c" } }],
        },
      ]),
    ).toEqual(["a", "b", "c"]);
  });
});
