import client from "prom-client";

export class Metrics {
  readonly registry = new client.Registry();

  readonly requests = new client.Counter({
    name: "aegis_requests_total",
    help: "Gateway requests by outcome",
    labelNames: ["endpoint", "status", "provider", "model", "cache"] as const,
    registers: [this.registry],
  });

  readonly duration = new client.Histogram({
    name: "aegis_request_duration_seconds",
    help: "End-to-end request latency",
    labelNames: ["endpoint", "cache", "stream"] as const,
    buckets: [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [this.registry],
  });

  readonly overhead = new client.Histogram({
    name: "aegis_gateway_overhead_seconds",
    help: "Time spent inside the gateway, excluding upstream provider time",
    buckets: [0.001, 0.0025, 0.005, 0.01, 0.015, 0.025, 0.05, 0.1, 0.25],
    registers: [this.registry],
  });

  readonly upstreamDuration = new client.Histogram({
    name: "aegis_upstream_duration_seconds",
    help: "Upstream provider latency (time to headers for streams)",
    labelNames: ["provider"] as const,
    buckets: [0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30, 60],
    registers: [this.registry],
  });

  readonly upstreamFailures = new client.Counter({
    name: "aegis_upstream_failures_total",
    help: "Upstream provider failures",
    labelNames: ["provider", "status"] as const,
    registers: [this.registry],
  });

  readonly nerRequests = new client.Counter({
    name: "aegis_pii_ner_requests_total",
    help: "Model-based PII detector calls, by outcome (ok | error)",
    labelNames: ["outcome"] as const,
    registers: [this.registry],
  });

  readonly piiRedactions = new client.Counter({
    name: "aegis_pii_redactions_total",
    help: "PII entities redacted",
    labelNames: ["type"] as const,
    registers: [this.registry],
  });

  readonly tokens = new client.Counter({
    name: "aegis_tokens_total",
    help: "Tokens processed",
    labelNames: ["provider", "model", "kind"] as const,
    registers: [this.registry],
  });

  readonly cost = new client.Counter({
    name: "aegis_cost_usd_total",
    help: "Upstream spend in USD",
    labelNames: ["provider", "model"] as const,
    registers: [this.registry],
  });

  readonly costSaved = new client.Counter({
    name: "aegis_cost_saved_usd_total",
    help: "Spend avoided by caching and routing, in USD",
    registers: [this.registry],
  });

  readonly circuitOpened = new client.Counter({
    name: "aegis_circuit_opened_total",
    help: "Circuit breaker trips",
    labelNames: ["provider"] as const,
    registers: [this.registry],
  });

  readonly telemetryFallback = new client.Counter({
    name: "aegis_telemetry_fallback_total",
    help: "Telemetry events that bypassed the Redis stream, by outcome (postgres | dropped)",
    labelNames: ["outcome"] as const,
    registers: [this.registry],
  });

  constructor() {
    client.collectDefaultMetrics({ register: this.registry, prefix: "aegis_" });
  }
}
