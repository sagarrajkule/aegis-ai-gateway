import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fmtInt, fmtMs, fmtPct, fmtTime, fmtUsd } from "@/lib/format";
import { adminKey, gatewayUrl, relayHeaders } from "@/lib/gateway";
import { createSession, passwordMatches, verifySession } from "@/lib/session";
import { aegisHeaders, readChatStream } from "@/lib/sse";

beforeEach(() => {
  vi.stubEnv("DASHBOARD_SESSION_SECRET", "s".repeat(32));
  vi.stubEnv("DASHBOARD_PASSWORD", "hunter2");
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

describe("session", () => {
  it("accepts its own token and rejects tampered, expired or missing ones", async () => {
    const token = await createSession();
    expect(await verifySession(token)).toBe(true);
    const [exp, sig] = token.split(".");
    expect(await verifySession(`${Number(exp) + 1}.${sig}`)).toBe(false);
    expect(await verifySession(`${exp}.${"0".repeat(sig!.length)}`)).toBe(false);
    expect(await verifySession(`${exp}.short`)).toBe(false);
    expect(await verifySession(undefined)).toBe(false);
    expect(await verifySession("garbage")).toBe(false);

    vi.useFakeTimers();
    vi.setSystemTime(Date.now() + 13 * 3600_000);
    expect(await verifySession(token)).toBe(false);
  });

  it("rejects tokens signed with another secret", async () => {
    const token = await createSession();
    vi.stubEnv("DASHBOARD_SESSION_SECRET", "t".repeat(32));
    expect(await verifySession(token)).toBe(false);
  });

  it("refuses to sign without a long enough secret", async () => {
    vi.stubEnv("DASHBOARD_SESSION_SECRET", "short");
    await expect(createSession()).rejects.toThrow(/DASHBOARD_SESSION_SECRET/);
  });

  it("checks the password", async () => {
    expect(await passwordMatches("hunter2")).toBe(true);
    expect(await passwordMatches("hunter3")).toBe(false);
    vi.stubEnv("DASHBOARD_PASSWORD", "");
    expect(await passwordMatches("")).toBe(false);
  });
});

describe("gateway helpers", () => {
  it("normalises the gateway URL and requires the admin key", () => {
    vi.stubEnv("GATEWAY_URL", "https://gw.example/");
    expect(gatewayUrl()).toBe("https://gw.example");
    vi.stubEnv("ADMIN_API_KEY", "");
    expect(() => adminKey()).toThrow(/ADMIN_API_KEY/);
    vi.stubEnv("ADMIN_API_KEY", "k");
    expect(adminKey()).toBe("k");
  });

  it("relays only safe response headers", () => {
    const out = relayHeaders(
      new Headers({
        "content-type": "application/json",
        "retry-after": "5",
        "x-aegis-cache": "hit-exact",
        "x-ratelimit-remaining-requests": "9",
        "x-request-id": "r1",
        "set-cookie": "a=b",
        server: "gw",
      }),
    );
    expect([...out.keys()].sort()).toEqual([
      "content-type",
      "retry-after",
      "x-aegis-cache",
      "x-ratelimit-remaining-requests",
      "x-request-id",
    ]);
  });
});

describe("chat stream reader", () => {
  const stream = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.close();
      },
    });
  const chunk = (content: string) =>
    `data: ${JSON.stringify({ choices: [{ delta: { content } }] })}\n\n`;

  it("joins deltas split across network chunks", async () => {
    const all = chunk("Hel") + ": keep-alive\n\n" + chunk("lo") + "data: [DONE]\n\n";
    const out: string[] = [];
    await readChatStream(stream(all.slice(0, 17), all.slice(17, 40), all.slice(40)), (d) =>
      out.push(d),
    );
    expect(out.join("")).toBe("Hello");
  });

  it("throws on an error event", async () => {
    const err = `data: ${JSON.stringify({ error: { message: "upstream down" } })}\n\n`;
    await expect(readChatStream(stream(err), () => undefined)).rejects.toThrow("upstream down");
  });

  it("strips the x-aegis- prefix", () => {
    expect(aegisHeaders(new Headers({ "x-aegis-provider": "openai", other: "x" }))).toEqual({
      provider: "openai",
    });
  });
});

describe("formatters", () => {
  it("formats numbers, money, latency and percentages", () => {
    expect(fmtInt(1234.6)).toBe("1,235");
    expect(fmtInt(null)).toBe("—");
    expect(fmtUsd(undefined)).toBe("—");
    expect(fmtUsd(0)).toBe("$0");
    expect(fmtUsd(0.00123)).toBe("$0.00123");
    expect(fmtUsd(1234.5)).toBe("$1,234.50");
    expect(fmtMs(null)).toBe("—");
    expect(fmtMs(4.25)).toBe("4.3 ms");
    expect(fmtMs(1234)).toBe("1,234 ms");
    expect(fmtPct(0.1234)).toBe("12.3%");
    expect(fmtTime(null)).toBe("—");
    expect(fmtTime("2026-01-02T03:04:05Z")).toMatch(/Jan/);
  });
});
