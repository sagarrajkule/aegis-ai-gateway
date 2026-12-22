# AegisAI Gateway

High-performance, cloud-native AI gateway and control plane. It is a drop-in **OpenAI-compatible** reverse proxy with zero-trust PII redaction, two-tier Redis caching (exact + semantic), cost-aware routing with cross-provider failover, multi-tenant virtual keys with budgets, and real-time telemetry.

Applications that call LLM providers directly leak sensitive data to third parties, pay repeatedly for the same prompts, and fail when a provider returns 429/503. AegisAI sits between your apps and the providers and handles all three, with a TypeScript-only runtime.

## Features

| Capability                      | What it does                                                                                                                                                                                                                                                                                                                                                                                                                   |
| ------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Bidirectional PII redaction** | Detects emails, phone numbers, SSN, Aadhaar (Verhoeff), PAN, credit cards (Luhn), IPv4 addresses and leaked API keys. Replaces them with placeholders like `[EMAIL_1]` in request-scoped memory before the request leaves your network, then restores the originals in responses, including token-by-token SSE streams where a placeholder is split across chunks. Modes: `redact-and-restore`, `redact-only`, `block`, `off`. |
| **Two-tier cache**              | Tier 1: SHA-256 exact match over the canonical request. Tier 2: Redis vector search (HNSW, cosine) with a configurable similarity threshold (default `0.94`). Caches are scoped per tenant (a hit is only served if the cached model is allowed for the calling key) and keyed on the redacted prompt, so no raw PII is stored. Streaming requests are served from cache too.                                                  |
| **Cost-aware routing**          | `model: "auto"` (or any model with a routing policy) scores prompt complexity and picks a fast/cheap or frontier model: `passthrough`, `balanced`, `cost-optimized`, `high-accuracy`.                                                                                                                                                                                                                                          |
| **Failover + circuit breakers** | Retries retryable failures (429, 5xx, timeouts) on the next provider/model. A Redis-backed distributed circuit breaker (closed → open → half-open) removes failing providers for every gateway replica.                                                                                                                                                                                                                        |
| **Virtual keys + governance**   | `ag-live-…` / `ag-test-…` keys stored as SHA-256 hashes. Per-key allowed models, sliding-window RPM/TPM limits, hard monthly USD budgets, expiry, forced PII mode, and revocation that takes effect immediately.                                                                                                                                                                                                               |
| **Telemetry**                   | Every request emits a metadata event (never prompt content) to a Redis Stream. A worker batch-writes events to Postgres with at-least-once delivery. Prometheus metrics are exposed at `/metrics`.                                                                                                                                                                                                                             |
| **Control plane**               | Next.js dashboard with p50/p95/p99 latency, cost spent vs. saved, cache hit rate, PII redactions by type, per-model stats, request logs, key management, provider/circuit status, and a split-pane playground that shows what the provider sees next to what your app receives.                                                                                                                                                |

Providers: OpenAI, Anthropic, Google Gemini, plus an offline `mock` provider for local development and tests.

## Architecture

```text
                 Client apps (OpenAI SDK / REST)          Dashboard (Next.js :3000)
                              │                                     │ server-side admin proxy
                              ▼                                     ▼
┌──────────────────────────────────────────────────────────────────────────────────────┐
│                         Gateway (Hono / Node.js :8080)                                │
│  auth + rate limit ─► budget ─► PII redaction ─► cache lookup ─► router + breakers   │
│        │                 │            (RAM vault)    │   exact/vector      │         │
│        ▼                 ▼                           ▼                     ▼         │
│   Redis counters   Redis spend              Redis / Redis Stack    OpenAI · Anthropic │
│                                                                    Gemini · mock     │
│  ◄─ PII restore (JSON + SSE) ◄─ response ◄────────────────────────────────┘         │
└──────────────────────┬───────────────────────────────────────────────────────────────┘
                       │ XADD aegis:telemetry (fire-and-forget)
                       ▼
            Worker (:8081) ── XREADGROUP / XAUTOCLAIM ──► Postgres 16 (keys, request_logs)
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

Requirements: Node 22, pnpm 9, Postgres 16, Redis (Redis Stack for semantic caching).

```bash
pnpm install
docker compose up -d postgres redis
cp .env.example .env
pnpm migrate
pnpm dev            # gateway :8080, worker :8081, dashboard :3000
```

| Command                                              | Description                                                            |
| ---------------------------------------------------- | ---------------------------------------------------------------------- |
| `pnpm test`                                          | Unit and integration tests (integration tests need Postgres and Redis) |
| `pnpm typecheck` / `pnpm lint` / `pnpm format:check` | Static checks                                                          |
| `pnpm build`                                         | Build every package                                                    |

## API

### OpenAI-compatible (`Authorization: Bearer <virtual key>`)

| Endpoint                    | Notes                                                                                                                                        |
| --------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| `POST /v1/chat/completions` | JSON and `stream: true` (SSE). `model` can be a catalog model, a provider-prefixed model (`openai/…`, `anthropic/…`, `gemini/…`), or `auto`. |
| `POST /v1/embeddings`       | OpenAI and Gemini embedding models; input is PII-redacted.                                                                                   |
| `GET /v1/models`            | Models available to the key.                                                                                                                 |

Keys are also accepted in `x-api-key` and `api-key` headers.

**Request headers** (optional overrides):

| Header                   | Values                                                                                         |
| ------------------------ | ---------------------------------------------------------------------------------------------- |
| `x-aegis-routing-policy` | `passthrough` \| `balanced` \| `cost-optimized` \| `high-accuracy`                             |
| `x-aegis-pii-mode`       | `redact-and-restore` \| `redact-only` \| `block` \| `off` (ignored if the key enforces a mode) |
| `x-aegis-cache-control`  | `default` \| `bypass` \| `force-refresh`                                                       |

**Response headers**: `x-aegis-request-id`, `x-aegis-cache` (`hit-exact`, `hit-semantic`, `miss`, `bypass`), `x-aegis-cache-similarity`, `x-aegis-provider`, `x-aegis-model`, `x-aegis-routing-policy`, `x-aegis-pii-redacted`, `x-aegis-overhead-ms`, `x-ratelimit-*`, and `retry-after` on 429.

Errors use the OpenAI error shape (`{"error":{"message","type","code"}}`) with codes such as `invalid_api_key`, `rate_limit_exceeded_requests`, `rate_limit_exceeded_tokens`, `budget_exceeded`, `pii_detected`, `model_not_allowed`, `no_available_provider`, and `upstream_unavailable`.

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
| `GET /readyz`  | Readiness (Postgres and Redis)                   |
| `GET /metrics` | Prometheus metrics; protect with `METRICS_TOKEN` |

## Configuration

All settings are environment variables and are validated at startup. See [`.env.example`](.env.example) for the full list. The most important ones:

| Variable                                                                | Default                                          | Description                                                                    |
| ----------------------------------------------------------------------- | ------------------------------------------------ | ------------------------------------------------------------------------------ |
| `DATABASE_URL`, `REDIS_URL`                                             | —                                                | Postgres 16 and Redis connection strings                                       |
| `ADMIN_API_KEY`                                                         | —                                                | Required, at least 16 characters                                               |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`                 | —                                                | Configure at least one in production                                           |
| `ENABLE_MOCK_PROVIDER`                                                  | on when no provider is configured                | Never enabled in production                                                    |
| `DEFAULT_ROUTING_POLICY` / `DEFAULT_PII_MODE` / `DEFAULT_CACHE_CONTROL` | `passthrough` / `redact-and-restore` / `default` | Gateway-wide defaults                                                          |
| `SEMANTIC_CACHE_THRESHOLD`                                              | `0.94`                                           | Minimum cosine similarity for a semantic hit                                   |
| `SEMANTIC_CACHE_EMBEDDINGS`                                             | `local`                                          | `local` (in-process hashing embedder, no network calls), `openai`, or `gemini` |
| `MAX_FAILOVER_ATTEMPTS`                                                 | `3`                                              | Upstream attempts per request                                                  |
| `CIRCUIT_BREAKER_*`                                                     | 5 failures / 30 s / 30 s cooldown                | Breaker tuning                                                                 |

## Security model

- **PII never persists.** The placeholder-to-value map lives only in the request's memory. Caches, logs and telemetry hold only redacted content or metadata; prompts and completions are never written to Postgres.
- **Keys are hashed.** Virtual keys are stored as SHA-256 hashes; the secret is shown once at creation. Revocation invalidates the auth cache immediately.
- **The admin key stays server-side.** The dashboard uses a password login and a signed, HTTP-only session cookie; its server proxies `/admin/*` calls, so the browser never sees `ADMIN_API_KEY`.
- **Logs are scrubbed.** Authorization headers and provider keys are redacted from structured logs.
- **Tenants are isolated.** Cache entries are scoped per tenant; rate limits and budgets are scoped per virtual key.

Regex-based detection is high-precision but not perfect (for example, it does not detect personal names). Use `block` mode for workloads that must never send identifiers upstream.

## Deployment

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
