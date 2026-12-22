import { NextRequest } from "next/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GET as adminGet, POST as adminPost } from "@/app/api/admin/[...path]/route";
import { POST as login } from "@/app/api/auth/login/route";
import { POST as logout } from "@/app/api/auth/logout/route";
import { POST as playground } from "@/app/api/playground/route";
import { POST as sandbox } from "@/app/api/sandbox/route";
import { GET as healthz } from "@/app/healthz/route";
import { createSession, SESSION_COOKIE } from "@/lib/session";
import { middleware } from "@/middleware";

let upstream: ReturnType<typeof vi.fn>;

beforeEach(() => {
  vi.stubEnv("DASHBOARD_SESSION_SECRET", "s".repeat(32));
  vi.stubEnv("DASHBOARD_PASSWORD", "hunter2");
  vi.stubEnv("GATEWAY_URL", "http://gw.test");
  vi.stubEnv("ADMIN_API_KEY", "admin-secret");
  upstream = vi.fn(async () =>
    Response.json({ ok: true }, { headers: { "x-aegis-cache": "miss", "set-cookie": "x=y" } }),
  );
  vi.stubGlobal("fetch", upstream);
});
afterEach(() => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
});

const json = (url: string, body: unknown, headers: Record<string, string> = {}) =>
  new Request(url, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
const sent = () =>
  upstream.mock.calls[0] as [string, RequestInit & { headers: Record<string, string> }];

describe("auth routes", () => {
  it("sets a session cookie for the right password only", async () => {
    const bad = await login(json("http://d/api/auth/login", { password: "nope" }));
    expect(bad.status).toBe(401);
    expect(bad.headers.get("set-cookie")).toBeNull();
    const ok = await login(json("http://d/api/auth/login", { password: "hunter2" }));
    expect(ok.status).toBe(200);
    expect(ok.headers.get("set-cookie")).toMatch(/aegis_session=.+HttpOnly/i);
    expect((await login(json("http://d/api/auth/login", "{"))).status).toBe(401);
  });

  it("clears the cookie on logout", async () => {
    const res = await logout();
    expect(res.headers.get("set-cookie")).toMatch(/aegis_session=;/);
  });

  it("serves an unauthenticated health check", async () => {
    expect((await healthz()).status).toBe(200);
  });
});

describe("middleware", () => {
  it("lets signed-in requests through", async () => {
    const req = new NextRequest("http://d/keys", {
      headers: { cookie: `${SESSION_COOKIE}=${await createSession()}` },
    });
    expect((await middleware(req)).headers.get("x-middleware-next")).toBe("1");
  });

  it("returns 401 JSON for API calls and redirects pages to login", async () => {
    const api = await middleware(new NextRequest("http://d/api/admin/keys"));
    expect(api.status).toBe(401);
    const page = await middleware(new NextRequest("http://d/logs"));
    expect(page.status).toBe(307);
    expect(page.headers.get("location")).toBe("http://d/login?next=%2Flogs");
    const root = await middleware(new NextRequest("http://d/"));
    expect(root.headers.get("location")).toBe("http://d/login");
  });
});

describe("admin proxy", () => {
  const ctx = (...path: string[]) => ({ params: Promise.resolve({ path }) });

  it("forwards to the gateway with the server-held admin key", async () => {
    const res = await adminGet(
      new Request("http://d/api/admin/stats/overview?range=7d"),
      ctx("stats", "overview"),
    );
    expect(res.status).toBe(200);
    const [url, init] = sent();
    expect(url).toBe("http://gw.test/admin/stats/overview?range=7d");
    expect(init.headers.authorization).toBe("Bearer admin-secret");
    expect(init.body).toBeUndefined();
    expect(res.headers.get("x-aegis-cache")).toBe("miss");
    expect(res.headers.get("set-cookie")).toBeNull();
  });

  it("passes request bodies through", async () => {
    await adminPost(json("http://d/api/admin/keys", { name: "k" }), ctx("keys"));
    expect(sent()[1]).toMatchObject({ method: "POST", body: '{"name":"k"}' });
  });

  it("rejects path traversal", async () => {
    const res = await adminGet(new Request("http://d/api/admin/x"), ctx("..", "secret"));
    expect(res.status).toBe(400);
    expect(upstream).not.toHaveBeenCalled();
  });

  it("returns 502 when the gateway is unreachable", async () => {
    upstream.mockRejectedValueOnce(new Error("ECONNREFUSED"));
    const res = await adminGet(new Request("http://d/api/admin/keys"), ctx("keys"));
    expect(res.status).toBe(502);
    expect((await res.json()).error.message).toMatch(/ECONNREFUSED/);
  });
});

describe("playground relay", () => {
  it("requires a virtual key", async () => {
    expect((await playground(json("http://d/api/playground", {}))).status).toBe(400);
  });

  it("forwards the key and only the allowed control headers", async () => {
    await playground(
      json(
        "http://d/api/playground",
        { model: "auto" },
        {
          "x-playground-key": "ag-test-abc",
          "x-aegis-pii-mode": "block",
          "x-aegis-simulate-outage": "true",
          "x-evil": "1",
        },
      ),
    );
    const [url, init] = sent();
    expect(url).toBe("http://gw.test/v1/chat/completions");
    expect(init.headers).toEqual({
      authorization: "Bearer ag-test-abc",
      "content-type": "application/json",
      "x-aegis-pii-mode": "block",
      "x-aegis-simulate-outage": "true",
    });
  });

  it("returns 502 when the gateway is unreachable", async () => {
    upstream.mockRejectedValueOnce(new Error("down"));
    const res = await playground(json("http://d/api/playground", {}, { "x-playground-key": "k" }));
    expect(res.status).toBe(502);
  });
});

describe("public sandbox", () => {
  const ask = (body: unknown, headers: Record<string, string> = {}) =>
    sandbox(json("http://d/api/sandbox", body, headers));

  it("is off unless a sandbox key is configured", async () => {
    vi.stubEnv("SANDBOX_VIRTUAL_KEY", "");
    expect((await ask({ prompt: "hi" })).status).toBe(404);
  });

  describe("when enabled", () => {
    beforeEach(() => vi.stubEnv("SANDBOX_VIRTUAL_KEY", "ag-live-sandbox"));

    it("validates the prompt and body size", async () => {
      expect((await ask({ prompt: "  " })).status).toBe(400);
      expect((await ask({ prompt: "x".repeat(4001) })).status).toBe(400);
      expect((await ask("not json")).status).toBe(400);
      expect((await ask({ prompt: "x".repeat(40_000) })).status).toBe(413);
      expect((await ask({ prompt: "hi" }, { "content-length": "999999" })).status).toBe(413);
      expect(upstream).not.toHaveBeenCalled();
    });

    it("sends a fixed request with the server key and the proxy-appended client IP", async () => {
      await ask(
        { prompt: " hello ", simulateOutage: true, model: "gpt-4o", max_tokens: 9999 },
        { "x-forwarded-for": "6.6.6.6, 203.0.113.7" },
      );
      const [url, init] = sent();
      expect(url).toBe("http://gw.test/v1/chat/completions");
      expect(init.headers).toMatchObject({
        authorization: "Bearer ag-live-sandbox",
        "x-aegis-client-ip": "203.0.113.7",
        "x-aegis-simulate-outage": "true",
      });
      expect(JSON.parse(init.body as string)).toEqual({
        model: "auto",
        stream: true,
        messages: [{ role: "user", content: "hello" }],
      });
    });

    it("honours a custom client IP header and hides gateway errors", async () => {
      vi.stubEnv("SANDBOX_CLIENT_IP_HEADER", "x-real-ip");
      await ask({ prompt: "hi" }, { "x-real-ip": "198.51.100.1" });
      expect(sent()[1].headers["x-aegis-client-ip"]).toBe("198.51.100.1");
      expect(sent()[1].headers["x-aegis-simulate-outage"]).toBeUndefined();
      upstream.mockRejectedValueOnce(new Error("secret internal detail"));
      const res = await ask({ prompt: "hi" });
      expect(res.status).toBe(502);
      expect(JSON.stringify(await res.json())).not.toMatch(/secret internal/);
    });
  });
});
