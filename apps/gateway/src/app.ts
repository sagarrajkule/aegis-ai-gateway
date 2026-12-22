import { randomUUID } from "node:crypto";
import { Hono } from "hono";
import { bodyLimit } from "hono/body-limit";
import { cors } from "hono/cors";
import { secureHeaders } from "hono/secure-headers";
import { GatewayError, errorBody } from "./errors.js";
import { adminRoutes } from "./routes/admin.js";
import { healthRoutes } from "./routes/health.js";
import { v1Routes } from "./routes/v1.js";
import type { AppEnv, Deps } from "./types.js";

// Request ids double as telemetry primary keys, so only well-formed UUIDs are accepted from clients.

export function createApp(deps: Deps) {
  const { config, logger } = deps;
  const app = new Hono<AppEnv>();

  app.use("*", async (c, next) => {
    // Always server-generated: the id is the telemetry primary key and must be unique.
    const id = randomUUID();
    c.set("requestId", id);
    c.set("startedAt", Date.now());
    const t0 = performance.now();
    await next();
    c.header("x-request-id", id);
    c.header("x-aegis-request-id", id);
    if (c.req.path !== "/healthz" && c.req.path !== "/metrics") {
      logger.info(
        {
          requestId: id,
          method: c.req.method,
          path: c.req.path,
          status: c.res.status,
          ms: Math.round(performance.now() - t0),
        },
        "request",
      );
    }
  });
  app.use("*", secureHeaders({ crossOriginResourcePolicy: false }));
  app.use(
    "*",
    cors({
      origin: config.corsOrigins === "*" ? "*" : config.corsOrigins,
      allowHeaders: [
        "authorization",
        "content-type",
        "x-api-key",
        "api-key",
        "x-request-id",
        "x-aegis-routing-policy",
        "x-aegis-pii-mode",
        "x-aegis-cache-control",
        "x-aegis-simulate-outage",
      ],
      exposeHeaders: [
        "x-request-id",
        "x-aegis-request-id",
        "x-aegis-cache",
        "x-aegis-cache-similarity",
        "x-aegis-model",
        "x-aegis-provider",
        "x-aegis-routing-policy",
        "x-aegis-pii-redacted",
        "x-aegis-overhead-ms",
        "x-aegis-failovers",
        "x-aegis-sandbox-remaining",
        "x-ratelimit-limit-requests",
        "x-ratelimit-remaining-requests",
        "x-ratelimit-limit-tokens",
        "x-ratelimit-remaining-tokens",
        "retry-after",
      ],
      maxAge: 600,
    }),
  );
  app.use(
    "*",
    bodyLimit({
      maxSize: config.MAX_REQUEST_BODY_BYTES,
      onError: () => {
        throw new GatewayError(
          413,
          `Request body exceeds ${config.MAX_REQUEST_BODY_BYTES} bytes.`,
          "invalid_request_error",
          "request_too_large",
        );
      },
    }),
  );

  app.route("/", healthRoutes(deps));
  app.route("/v1", v1Routes(deps));
  app.route("/admin", adminRoutes(deps));
  app.get("/", (c) =>
    c.json({ name: "AegisAI Gateway", docs: "https://github.com/sagarrajkule/aegis-ai-gateway" }),
  );

  app.notFound((c) =>
    c.json(
      errorBody(
        new GatewayError(
          404,
          `No route for ${c.req.method} ${c.req.path}`,
          "not_found_error",
          "route_not_found",
        ),
      ),
      404,
    ),
  );
  app.onError((err, c) => {
    if (err instanceof GatewayError) {
      return c.json(errorBody(err), err.status as 400, err.headers);
    }
    logger.error({ err, requestId: c.get("requestId") }, "unhandled error");
    return c.json(
      errorBody(new GatewayError(500, "Internal gateway error.", "api_error", "internal_error")),
      500,
    );
  });

  return app;
}
