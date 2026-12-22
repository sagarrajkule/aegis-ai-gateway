import { Hono } from "hono";
import type { AppEnv, Deps } from "../types.js";
import { safeEqual } from "./admin.js";

export function healthRoutes(deps: Deps) {
  const app = new Hono<AppEnv>();

  app.get("/healthz", (c) => c.json({ status: "ok" }));

  app.get("/readyz", async (c) => {
    const timeout = <T>(p: Promise<T>) =>
      Promise.race([
        p,
        new Promise<never>((_, rej) => setTimeout(() => rej(new Error("timeout")), 2000)),
      ]);
    const [redis, db] = await Promise.allSettled([
      timeout(
        deps.redis.status === "ready" ? deps.redis.ping() : Promise.reject(new Error("down")),
      ),
      timeout(deps.db.query("SELECT 1")),
    ]);
    const checks = {
      redis: redis.status === "fulfilled" ? "ok" : "down",
      postgres: db.status === "fulfilled" ? "ok" : "down",
    };
    // Requests fail open without Redis (no cache, unenforced rate limits), so only Postgres gates readiness.
    const ok = checks.postgres === "ok";
    const status = !ok ? "not_ready" : checks.redis === "ok" ? "ready" : "degraded";
    return c.json({ status, checks, providers: deps.providers.configured() }, ok ? 200 : 503);
  });

  app.get("/metrics", async (c) => {
    const token = deps.config.METRICS_TOKEN;
    if (token) {
      const header = c.req.header("authorization") ?? "";
      if (!header.startsWith("Bearer ") || !safeEqual(header.slice(7), token))
        return c.text("unauthorized", 401);
    }
    return c.body(await deps.metrics.registry.metrics(), 200, {
      "content-type": deps.metrics.registry.contentType,
    });
  });

  return app;
}
