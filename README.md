# AegisAI Gateway

High-performance, cloud-native AI gateway and control plane. It is a drop-in **OpenAI-compatible** reverse proxy with zero-trust PII redaction, two-tier Redis caching (exact + semantic), cost-aware routing with cross-provider failover, multi-tenant virtual keys with budgets, and real-time telemetry.

Applications that call LLM providers directly leak sensitive data to third parties, pay repeatedly for the same prompts, and fail when a provider returns 429/503. AegisAI sits between your apps and the providers and handles all three, with a TypeScript-only runtime.

New to the codebase? Start with the [project guide](docs/PROJECT_GUIDE.md): architecture, the life of a request, every app and package, configuration, testing and deployment. Coming back after a break? [Maintainer notes](docs/MAINTAINER_NOTES.md) cover design decisions, what has been verified, known limitations and open items; there is also a [slide overview](docs/AegisAI-Gateway-Overview.pptx). Planning a launch? The [go-live guide](docs/GO_LIVE.md) lists the remaining work, the accounts you need and where every setting and secret belongs.

## Features

| Capability                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Bidirectional PII redaction** | Detects emails, phone numbers, SSN, Aadhaar (Verhoeff), PAN, credit cards (Luhn), IPv4 addresses and leaked API keys; optionally names and addresses through a Presidio model (`PII_NER_URL`). Replaces them with placeholders like `[EMAIL_1]` in request-scoped memory before the request leaves your network, then restores the originals in responses, including token-by-token SSE streams where a placeholder is split across chunks. Modes: `redact-and-restore`, `redact-only`, `block`, `off`. |
| **Two-tier cache**              | Tier 1: SHA-256 exact match over the canonical request. Tier 2: Redis vector search (HNSW, cosine) with a configurable similarity threshold (default `0.94`). Caches are scoped per tenant (a hit is only served if the cached model is allowed for the calling key) and keyed on the redacted prompt, so no raw PII is stored. Streaming requests are served from cache too.                                                                                                                           |
| **Cost-aware routing**          | `model: "auto"` (or any model with a routing policy) scores prompt complexity and picks a fast/cheap or frontier model: `passthrough`, `balanced`, `cost-optimized`, `high-accuracy`.                                                                                                                                                                                                                                                                                                                   |
| **Failover + circuit breakers** | Retries retryable failures (429, 5xx, timeouts) on the next provider/model. A Redis-backed distributed circuit breaker (closed → open → half-open) removes failing providers for every gateway replica.                                                                                                                                                                                                                                                                                                 |
| **Virtual keys + governance**   | `ag-live-…` / `ag-test-…` keys stored as SHA-256 hashes. Per-key allowed models, sliding-window RPM/TPM limits, hard monthly USD budgets, expiry, forced PII mode, and revocation that takes effect immediately.                                                                                                                                                                                                                                                                                        |
| **Telemetry**                   | Every request emits a metadata event (never prompt content) to a Redis Stream. A worker batch-writes events to Postgres with at-least-once delivery. Prometheus metrics are exposed at `/metrics`.                                                                                                                                                                                                                                                                                                      |
| **Control plane**               | Next.js dashboard with p50/p95/p99 latency, cost spent vs. saved, cache hit rate, PII redactions by type, per-model stats, request logs, key management, provider/circuit status, and a split-pane playground that shows what the provider sees next to what your app receives.                                                                                                                                                                                                                         |

Providers: OpenAI, Anthropic, Google Gemini, plus an offline `mock` provider for local development and tests.

## Architecture

```mermaid
flowchart TB
    client["Client apps<br/>(OpenAI SDK / REST)"]
    dash["Dashboard<br/>(Next.js :3000)"]

    subgraph gw["Gateway (Hono / Node.js :8080)"]
        direction LR
        auth["Auth + rate limit"] --> budget["Budget check"] --> redact["PII redaction<br/>(RAM vault)"] --> cache["Cache lookup<br/>(exact → vector)"] --> router["Router +<br/>circuit breakers"]
        restore["PII restore<br/>(JSON + SSE)"]
        admin["Admin API<br/>/admin/*"]
    end

    subgraph redis["Redis / Redis Stack"]
        direction LR
        counters[("Rate-limit counters")]
        spend[("Budget spend")]
        vec[("Exact + vector cache")]
        stream[("aegis:telemetry stream")]
    end

    providers["OpenAI · Anthropic<br/>Gemini · mock"]
    worker["Worker (:8081)"]
    pg[("Postgres 16<br/>keys, request_logs")]

    client -- "/v1/*" --> auth
    restore -- "response" --> client
    dash -- "server-side admin proxy" --> admin
    auth -.-> counters
    budget -.-> spend
    cache -.-> vec
    router --> providers
    providers -- "response" --> restore
    restore -. "XADD (fire-and-forget)" .-> stream
    stream -- "XREADGROUP / XAUTOCLAIM" --> worker
    worker --> pg
    admin -.-> pg
```

| Path                            | Description                                                                     |
| ------------------------------- | ------------------------------------------------------------------------------- |
| `apps/gateway`                  | Hono proxy: `/v1/*` OpenAI API, `/admin/*` control API, health and metrics      |
| `apps/worker`                   | Redis Streams → Postgres telemetry consumer, log retention                      |
| `apps/dashboard`                | Next.js 15 control plane                                                        |
| `packages/core`                 | PII engine, stream rehydrator, model catalog and pricing, router, SSE utilities |
| `packages/db`                   | Migrations and queries for keys, logs and stats                                 |
| `docker/`, `docker-compose.yml` | Container images and the local stack                                            |
| `infra/terraform/aws`           | VPC, ECS Fargate, ALB, RDS Postgres, MemoryDB (vector search), Secrets Manager  |
| `infra/terraform/gcp`           | Cloud Run, Cloud SQL Postgres, Memorystore Redis 7.2, Secret Manager            |

## Quick start (Docker Compose)

```bash
cp .env.example .env          # add OPENAI_API_KEY / ANTHROPIC_API_KEY / GEMINI_API_KEY, or leave empty to use the mock provider
docker compose up -d --build
```

- Gateway: http://localhost:8080 (OpenAI base URL `http://localhost:8080/v1`)
- Dashboard: http://localhost:3000 (password: `DASHBOARD_PASSWORD`, default `change-me`)
- A development key `ag-test-DevBootstrapKey00000000000000000` is created from `BOOTSTRAP_VIRTUAL_KEY`.
- The public sandbox is at http://localhost:3000/sandbox (no login; see [Public sandbox](#public-sandbox)).
- To explore the dashboard with a week of realistic traffic, start with `SEED_DEMO_DATA=true docker compose up -d --build`. The gateway seeds 7 days of demo telemetry (tenant `demo`: keys, exact and semantic cache hits, PII redactions, failovers, errors) on boot when `request_logs` is empty. On an existing database run `pnpm seed`; both are idempotent.

```bash
curl http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer ag-test-DevBootstrapKey00000000000000000" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"My email is jane@acme.com. Reply with it."}]}'
```

Use it from any OpenAI SDK by changing the base URL:

```ts
import OpenAI from "openai";

const client = new OpenAI({ baseURL: "http://localhost:8080/v1", apiKey: process.env.AEGIS_KEY });
const res = await client.chat.completions.create(
  { model: "gpt-4o-mini", messages: [{ role: "user", content: "Hello" }], stream: true },
  { headers: { "x-aegis-routing-policy": "cost-optimized" } },
);
```

## Local development

Step-by-step guide with prerequisites, the edit/test workflow and troubleshooting: [docs/LOCAL_DEVELOPMENT.md](docs/LOCAL_DEVELOPMENT.md). Short version:

Requirements: Node 22, pnpm 9, and Docker (for Postgres 16 and Redis Stack). Stop the Compose quick-start stack first (`docker compose down`), because it uses the same ports. No provider keys are needed; with none set, requests go to the built-in mock provider.

```bash
pnpm install
docker compose up -d --wait postgres redis
cp .env.example .env
pnpm migrate
pnpm dev            # gateway :8080, worker :8081, dashboard :3000
```

| Command                                              | Description                                                                   |
| ---------------------------------------------------- | ----------------------------------------------------------------------------- |
| `pnpm test`                                          | Unit and integration tests (integration tests need Postgres and Redis)        |
| `pnpm test:coverage`                                 | Same tests with a coverage report (`coverage/`); fails under the CI floor     |
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | Static checks                                                                 |
| `pnpm build`                                         | Build every package                                                           |
| `pnpm benchmark`                                     | Build the gateway and measure its latency overhead (needs Postgres and Redis) |
| `pnpm benchmark:worker`                              | Measure telemetry worker throughput from Redis Streams into Postgres          |
| `pnpm seed`                                          | Load 7 days of demo telemetry into the `demo` tenant (idempotent)             |

## API

### OpenAI-compatible (`Authorization: Bearer <virtual key>`)

| Endpoint                    | Notes                                                                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/chat/completions` | JSON and `stream: true` (SSE). `model` can be a catalog model, a provider-prefixed model (`openai/…`, `anthropic/…`, `gemini/…`), or `auto`. |
| `POST /v1/embeddings`       | OpenAI and Gemini embedding models; input is PII-redacted.                                                                                   |
| `GET /v1/models`            | Models available to the key.                                                                                                                 |

Keys are also accepted in `x-api-key` and `api-key` headers.

**Request headers** (optional overrides):

| Header                    | Values                                                                                                                                                        |
| ------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `x-aegis-routing-policy`  | `passthrough` \| `balanced` \| `cost-optimized` \| `high-accuracy`                                                                                            |
| `x-aegis-pii-mode`        | `redact-and-restore` \| `redact-only` \| `block` \| `off` (ignored if the key enforces a mode)                                                                |
| `x-aegis-cache-control`   | `default` \| `bypass` \| `force-refresh`                                                                                                                      |
| `x-aegis-simulate-outage` | `true`: the primary model fails with a simulated 503 so the request fails over. Only for `ag-test-` and sandbox keys; never trips the shared circuit breaker. |

**Response headers**: `x-aegis-request-id`, `x-aegis-cache` (`hit-exact`, `hit-semantic`, `miss`, `bypass`, `bypass-redis-error`), `x-aegis-cache-similarity`, `x-aegis-provider`, `x-aegis-model`, `x-aegis-routing-policy`, `x-aegis-pii-redacted`, `x-aegis-overhead-ms`, `x-aegis-failovers`, `x-aegis-sandbox-remaining` (sandbox keys), `x-ratelimit-*`, and `retry-after` on 429.

Errors use the OpenAI error shape (`{"error":{"message","type","code"}}`) with codes such as `invalid_api_key`, `rate_limit_exceeded_requests`, `rate_limit_exceeded_tokens`, `budget_exceeded`, `budget_unavailable`, `pii_detected`, `pii_detector_unavailable`, `model_not_allowed`, `no_available_provider`, and `upstream_unavailable`.

### Admin API (`Authorization: Bearer $ADMIN_API_KEY`)

| Endpoint                                                                     | Description                                                            |
| ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| `GET/POST /admin/keys`, `GET/PATCH/DELETE /admin/keys/:id`                   | Manage virtual keys. The secret is returned only once, on creation.    |
| `GET /admin/stats/overview\|timeseries\|models\|keys?range=1h\|24h\|7d\|30d` | Aggregated telemetry                                                   |
| `GET /admin/logs`                                                            | Request log (cursor pagination; filter by `status`, `model`, `key_id`) |
| `GET /admin/providers`, `POST /admin/providers/:id/reset`                    | Provider and circuit state                                             |
| `POST /admin/pii/preview`                                                    | Show how text is redacted                                              |
| `DELETE /admin/cache`                                                        | Flush response caches (all, or `?key_id=`)                             |
| `GET /admin/models`, `GET /admin/config`                                     | Catalog and effective configuration                                    |

### Operations

| Endpoint       | Description                                      |
| -------------- | ------------------------------------------------ |
| `GET /healthz` | Liveness                                         |
| `GET /readyz`  | Readiness (Postgres; Redis down = `degraded`)    |
| `GET /metrics` | Prometheus metrics; protect with `METRICS_TOKEN` |

## Configuration

All settings are environment variables and are validated at startup. See [`.env.example`](.env.example) for the full list. The most important ones:

| Variable                                                                | Default                                          | Description                                                                                                       |
| ----------------------------------------------------------------------- | ------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`, `REDIS_URL`                                             | —                                                | Postgres 16 and Redis connection strings                                                                          |
| `ADMIN_API_KEY`                                                         | —                                                | Required, at least 16 characters                                                                                  |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`                 | —                                                | Configure at least one in production                                                                              |
| `ENABLE_MOCK_PROVIDER`                                                  | on when no provider is configured                | Never enabled in production                                                                                       |
| `DEFAULT_ROUTING_POLICY` / `DEFAULT_PII_MODE` / `DEFAULT_CACHE_CONTROL` | `passthrough` / `redact-and-restore` / `default` | Gateway-wide defaults                                                                                             |
| `SEMANTIC_CACHE_THRESHOLD`                                              | `0.94`                                           | Minimum cosine similarity for a semantic hit                                                                      |
| `SEMANTIC_CACHE_EMBEDDINGS`                                             | `local`                                          | `local` (in-process hashing embedder, no network calls), `openai`, or `gemini`                                    |
| `MAX_FAILOVER_ATTEMPTS`                                                 | `3`                                              | Upstream attempts per request                                                                                     |
| `BUDGET_RESERVE_OUTPUT_TOKENS`                                          | `4096`                                           | For keys with a budget: output tokens reserved, and sent as `max_completion_tokens`, when a request sets no limit |
| `CIRCUIT_BREAKER_*`                                                     | 5 failures / 30 s / 30 s cooldown                | Breaker tuning                                                                                                    |
| `REDIS_COMMAND_TIMEOUT_MS`                                              | `200`                                            | Deadline for each Redis call on the request path (see [Resilience](#resilience))                                  |

## Public sandbox

Set `SANDBOX_VIRTUAL_KEY` (an `ag-live-`/`ag-test-` key you generate) on both the gateway and the dashboard to enable an unauthenticated demo at `/sandbox`. The gateway creates the key on boot with `metadata.sandbox = true`; the dashboard keeps it server-side and never sends it to the browser.

Requests made with a sandbox key are restricted:

- **Per-visitor quota:** `SANDBOX_REQUESTS_PER_HOUR` (default 10) per client IP, counted in Redis. The dashboard forwards the visitor IP from the last `X-Forwarded-For` entry (`SANDBOX_CLIENT_IP_HEADER`). If Redis is down the sandbox returns 503 rather than running without limits.
- **Small, cheap requests:** `max_tokens` is capped at `SANDBOX_MAX_TOKENS` (300), prompts at `SANDBOX_MAX_INPUT_TOKENS` (1000), and routing is forced to `SANDBOX_MODELS` (low-cost models from every provider: `gpt-4o-mini`, `gemini-2.5-flash`, `claude-3-5-haiku`, `gpt-4.1-mini`, `gemini-2.0-flash`, plus the mock models locally; the first configured one answers and the next is the failover backup) whatever model the client asks for.
- **Key-wide caps:** `SANDBOX_RPM_LIMIT` (60 requests/minute) and `SANDBOX_MONTHLY_BUDGET_USD` ($5) apply across all visitors.

The sandbox page has a **Simulate Provider Outage (503)** switch that sends `x-aegis-simulate-outage: true`; the response shows `failover triggered` and the backup model that answered. The operator playground has the same switch for `ag-test-` keys.

## Resilience

Redis is on the hot path but is not allowed to take the gateway down. Every Redis call made while serving a request has a `REDIS_COMMAND_TIMEOUT_MS` deadline (200 ms by default), and calls fail immediately while the client is reconnecting. When Redis is unavailable the gateway **fails open**:

| Component        | Behaviour without Redis                                                                                                    |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------- |
| Key lookup       | Resolved from Postgres (the Redis key cache is skipped)                                                                    |
| Rate limits      | Not enforced for the request                                                                                               |
| Monthly budgets  | **Fail closed**: keys with a budget get HTTP 503 `budget_unavailable` (`retry-after: 5`); keys without one are unaffected  |
| Response cache   | Skipped; the response carries `x-aegis-cache: bypass-redis-error`                                                          |
| Circuit breakers | Treated as closed; failover across candidates still applies                                                                |
| Telemetry        | Written straight to Postgres (idempotent insert); dropped only if Postgres is also down (`aegis_telemetry_fallback_total`) |

Each degradation is logged as a structured `redis unavailable; failing open` warning, and `/readyz` reports `degraded` (HTTP 200) so load balancers keep routing traffic. Only an unreachable Postgres makes the gateway not ready. Two things fail closed instead: keys with a monthly budget, because spend made while Redis is down could not be counted against the cap, and the public sandbox (HTTP 503), because its per-IP limit cannot be enforced.

## Performance

Measured with `pnpm benchmark` (see [`scripts/benchmark.ts`](scripts/benchmark.ts)): the built gateway runs as a separate production-mode process against a local OpenAI-compatible mock upstream that answers in well under 1 ms, with Postgres 16 and Redis Stack from `docker compose`. Each scenario sends 1,000 sequential requests after 100 warm-up requests.

| Scenario                   | p50 (ms) | p95 (ms) | p99 (ms) | Gateway overhead p50 / p95 / p99 (ms) |
| -------------------------- | -------- | -------- | -------- | ------------------------------------- |
| Cache miss + PII redaction | 4.56     | 10.56    | 18.20    | 1.39 / 3.22 / 8.03                    |
| Exact Redis cache hit      | 1.23     | 2.03     | 3.61     | — (no upstream call)                  |

p50/p95/p99 are end-to-end client latencies over loopback HTTP. Gateway overhead is the server-reported `x-aegis-overhead-ms` (total time minus upstream time). The miss path includes auth, rate limiting, PII redaction and restoration, the exact and semantic (vector) cache lookups, and telemetry publishing. Hardware: 8 vCPU Intel Xeon VM, Node 22.24. Results vary with hardware and Redis/Postgres latency; run `pnpm benchmark` (`BENCH_REQUESTS`, `BENCH_WARMUP`) in your own environment.

### Telemetry worker throughput

Measured with `pnpm benchmark:worker` (see [`apps/worker/bench/throughput.ts`](apps/worker/bench/throughput.ts)): 100,000 synthetic events are pre-filled into a private Redis stream, then `TelemetryConsumer`s drain it into Postgres with the default batch size of 500. Same hardware and `docker compose` Postgres/Redis as above.

| Consumers | Drain to Postgres |
| --------- | ----------------- |
| 1         | 11,041 events/s   |
| 4         | 29,158 events/s   |

Scale out by running more worker replicas (each joins the same consumer group). Writing the events into the stream ran at about 90,000 events/s with pipelined `XADD`; the gateway sends one `XADD` per request, so this is not its limit. Tune with `BENCH_EVENTS`, `BENCH_CONSUMERS` and `WORKER_BATCH_SIZE`.

## Security model

- **PII never persists.** The placeholder-to-value map lives only in the request's memory. Caches, logs and telemetry hold only redacted content or metadata; prompts and completions are never written to Postgres.
- **Keys are hashed.** Virtual keys are stored as SHA-256 hashes; the secret is shown once at creation. Revocation invalidates the auth cache immediately.
- **The admin key stays server-side.** The dashboard uses a password login and a signed, HTTP-only session cookie; its server proxies `/admin/*` calls, so the browser never sees `ADMIN_API_KEY`.
- **Logs are scrubbed.** Authorization headers and provider keys are redacted from structured logs.
- **Tenants are isolated.** Cache entries are scoped per tenant; rate limits and budgets are scoped per virtual key.

Regex-based detection is high-precision but not perfect (for example, it does not detect personal names). Use `block` mode for workloads that must never send identifiers upstream.

## Deployment

Step-by-step guides for managed platforms (Cloud Run / App Runner, Vercel, Upstash, Neon / Supabase) are in [DEPLOY.md](DEPLOY.md).

Images for `gateway`, `worker` and `dashboard` are built from `docker/*.Dockerfile`. They are multi-stage builds that run as non-root with `tini` and health checks. Pushing a `v*` tag publishes them to GHCR via `.github/workflows/release.yml`.

- **AWS** (`infra/terraform/aws`): VPC with private subnets and NAT, ECS Fargate (ARM64) services with CPU autoscaling and rollback on failed deploys, an ALB with TLS (300 s idle timeout for SSE), RDS Postgres 16 Multi-AZ, Amazon MemoryDB (vector search for the semantic cache), Secrets Manager, and CloudWatch Logs.
- **GCP** (`infra/terraform/gcp`): Cloud Run services with direct VPC egress, Cloud SQL Postgres 16 (regional HA, private IP), Memorystore Redis 7.2, and Secret Manager. The worker runs with always-on CPU.

```bash
cd infra/terraform/aws            # or gcp
cp terraform.tfvars.example terraform.tfvars
terraform init && terraform apply
```

Run a single worker replica, or several: they share a consumer group, so events are never processed twice. Postgres migrations run on gateway startup under an advisory lock. Set `RUN_MIGRATIONS=false` on other services.

If the Redis deployment has no vector search (`FT.*` commands), the gateway logs a warning and runs with exact caching only.

## License

[MIT](LICENSE)
