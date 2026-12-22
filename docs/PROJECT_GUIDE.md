# AegisAI Gateway — Project Guide

This guide explains how the project works, end to end: what each part does, how a request flows through the gateway, where data lives, how to run and test it, and how to deploy it. For a quick reference of endpoints and settings, see [README.md](../README.md); for managed-cloud deployment, see [DEPLOY.md](../DEPLOY.md). For design decisions, verification status, known limitations and open items, see [MAINTAINER_NOTES.md](MAINTAINER_NOTES.md).

## Contents

1. [What problem it solves](#1-what-problem-it-solves)
2. [Big picture](#2-big-picture)
3. [Repository layout](#3-repository-layout)
4. [Life of a chat request](#4-life-of-a-chat-request)
5. [Core concepts in depth](#5-core-concepts-in-depth)
6. [Data model and Redis keys](#6-data-model-and-redis-keys)
7. [Telemetry worker](#7-telemetry-worker)
8. [Dashboard (control plane)](#8-dashboard-control-plane)
9. [Public sandbox](#9-public-sandbox)
10. [Resilience: what happens when things fail](#10-resilience-what-happens-when-things-fail)
11. [Security model](#11-security-model)
12. [Configuration](#12-configuration)
13. [Running locally](#13-running-locally)
14. [Testing, benchmark and CI](#14-testing-benchmark-and-ci)
15. [Deployment](#15-deployment)
16. [Extending the project](#16-extending-the-project)
17. [Troubleshooting](#17-troubleshooting)
18. [Glossary](#18-glossary)

---

## 1. What problem it solves

Applications that call LLM providers (OpenAI, Anthropic, Google Gemini) directly run into three production problems:

| Problem                                                                    | How AegisAI handles it                                                                                                    |
| -------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------- |
| Sensitive user data (emails, phone numbers, IDs) leaks to third-party APIs | Detects PII, replaces it with placeholders such as `[EMAIL_1]` before the request leaves, and restores it in the response |
| Token costs grow on repeated or near-identical prompts                     | Two-tier cache: exact match (SHA-256) and semantic match (vector similarity)                                              |
| Provider outages (429 / 5xx) break the user experience                     | Automatic failover to another model/provider, plus a shared circuit breaker                                               |

It also adds multi-tenant governance (virtual keys, rate limits, monthly budgets, model allow-lists) and observability (request logs, cost, latency, cache and PII metrics).

Because the gateway speaks the **OpenAI API**, existing apps adopt it by changing only the base URL and API key:

```ts
const client = new OpenAI({ baseURL: "http://localhost:8080/v1", apiKey: "ag-test-..." });
```

---

## 2. Big picture

There are three runnable services and two backing stores:

```mermaid
flowchart LR
    app["Your app<br/>(OpenAI SDK)"] -->|"/v1/*"| gw["Gateway :8080<br/>Hono / Node.js"]
    browser["Operator browser"] --> dash["Dashboard :3000<br/>Next.js"]
    visitor["Public visitor"] -->|"/sandbox"| dash
    dash -->|"/admin/* (admin key, server-side)"| gw
    dash -->|"/v1/* (sandbox / playground key)"| gw
    gw -->|"HTTPS"| prov["OpenAI · Anthropic · Gemini · mock"]
    gw <-->|"limits, budgets, cache, breakers"| redis[("Redis Stack")]
    gw -->|"XADD telemetry"| redis
    worker["Worker :8081"] -->|"XREADGROUP"| redis
    worker -->|"batch INSERT"| pg[("Postgres 16")]
    gw <-->|"keys, stats, migrations"| pg
```

| Service       | Responsibility                                                                                                                                     |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Gateway**   | The data plane. Authenticates, enforces limits, redacts PII, caches, routes, fails over, restores PII, emits telemetry. Also hosts the admin API.  |
| **Worker**    | Reads telemetry events from a Redis Stream and batch-writes them to Postgres. Prunes old logs.                                                     |
| **Dashboard** | The control plane UI: charts, logs, key management, provider status, playground, and the public sandbox.                                           |
| **Postgres**  | Source of truth for virtual keys and request logs.                                                                                                 |
| **Redis**     | Hot-path state: rate-limit counters, budget spend, key cache, response cache (exact + vector), circuit breakers, telemetry stream, sandbox quotas. |

Design principles:

- **Request path never waits on analytics.** Telemetry is fire-and-forget; persistence happens in the worker.
- **No prompt or completion content is stored.** Only metadata goes to Postgres; caches hold redacted content only.
- **Redis problems degrade, not break, the gateway** (see [section 10](#10-resilience-what-happens-when-things-fail)).
- **TypeScript everywhere**, strict mode, one pnpm workspace.

---

## 3. Repository layout

```text
aegis-ai-gateway/
├── apps/
│   ├── gateway/          # Hono proxy: /v1, /admin, /healthz, /readyz, /metrics
│   │   ├── src/
│   │   │   ├── index.ts          # process entry: config, deps, HTTP server, graceful shutdown
│   │   │   ├── bootstrap.ts      # builds dependencies; migrations, demo seed, bootstrap & sandbox keys
│   │   │   ├── config.ts         # zod-validated environment variables
│   │   │   ├── app.ts            # Hono app: request ids, CORS, secure headers, body limit, error handler
│   │   │   ├── redis.ts          # withRedisDeadline() + RedisUnavailableError
│   │   │   ├── pipeline/
│   │   │   │   ├── chat.ts       # the chat-completions pipeline (the heart of the gateway)
│   │   │   │   └── options.ts    # resolves routing policy / PII mode / cache control per request
│   │   │   ├── providers/        # openai, anthropic, gemini, mock adapters + registry + HTTP helpers
│   │   │   ├── routes/           # v1.ts (OpenAI API + auth), admin.ts, health.ts
│   │   │   └── services/         # auth, budget, cache, circuit-breaker, embeddings, metrics,
│   │   │                         # ratelimit, sandbox, telemetry
│   │   └── test/                 # gateway, admin, providers, redis-down, ner tests
│   ├── worker/           # Redis Streams → Postgres consumer, log retention, health/metrics server
│   └── dashboard/        # Next.js 15 app router (tests in test/)
│       └── src/
│           ├── app/(console)/    # authenticated pages: overview, keys, logs, providers, playground
│           ├── app/sandbox/      # public sandbox page (no login)
│           ├── app/api/          # admin proxy, auth, playground relay, sandbox relay
│           ├── lib/              # session cookie, gateway helpers, SSE reader, formatting
│           └── middleware.ts     # login gate (excludes /login, /sandbox, /api/sandbox, /healthz)
├── packages/
│   ├── core/             # pure logic, no I/O: PII engine, stream rehydrator, catalog & pricing,
│   │                     # router, token estimation, SSE parser, shared types
│   └── db/               # migrations, key/log/stats queries, demo seeder
├── scripts/benchmark.ts  # latency benchmark (pnpm benchmark)
│                         # worker throughput: apps/worker/bench (pnpm benchmark:worker)
├── docker/               # multi-stage Dockerfiles for gateway, worker, dashboard
├── docker-compose.yml    # full local stack
├── infra/terraform/      # aws/ (ECS Fargate, ALB, RDS, MemoryDB) and gcp/ (Cloud Run, Cloud SQL, Memorystore)
└── .github/workflows/    # ci.yml (checks, tests, docker builds, terraform validate), release.yml (GHCR)
```

**Why `packages/core` has no I/O:** everything in it (PII detection, routing decisions, pricing) is deterministic and unit-testable without Redis or Postgres. The gateway composes it with I/O services.

---

## 4. Life of a chat request

`POST /v1/chat/completions` is handled by `handleChatCompletions` in `apps/gateway/src/pipeline/chat.ts`. The steps, in order:

```mermaid
sequenceDiagram
    autonumber
    participant App
    participant GW as Gateway
    participant R as Redis
    participant PG as Postgres
    participant P as Provider

    App->>GW: POST /v1/chat/completions (Bearer ag-…)
    GW->>R: key cache lookup (fallback: Postgres)
    GW->>GW: validate body, resolve options
    GW->>R: sandbox IP quota (sandbox keys only)
    GW->>R: rate limit (RPM/TPM) + budget check
    GW->>GW: PII redaction into RAM vault
    GW->>GW: routing → ordered candidate models
    GW->>R: exact cache, then semantic (vector) cache
    alt cache hit
        GW-->>App: restored cached answer (x-aegis-cache: hit-*)
    else miss
        loop candidates (max MAX_FAILOVER_ATTEMPTS)
            GW->>R: circuit breaker allow?
            GW->>P: provider request (redacted)
            P-->>GW: response / error
        end
        GW->>R: store redacted answer in cache, record tokens & spend
        GW-->>App: restored answer (JSON or SSE)
    end
    GW-)R: XADD telemetry event (fire-and-forget)
```

### Step by step

0. **Request setup** (`app.ts`): a server-generated UUID request id, secure headers, CORS, and a body-size limit (`MAX_REQUEST_BODY_BYTES`, default 4 MB).
1. **Authentication** (`routes/v1.ts` → `services/auth.ts`): the key is taken from `Authorization: Bearer`, `x-api-key` or `api-key`. It must match `ag-(live|test)-<20–64 alphanumerics>`. The SHA-256 hash is looked up in Redis (`aegis:vk:<hash>`, 60 s TTL; unknown keys are cached for 10 s) and otherwise in Postgres. Revoked and expired keys are rejected with 401.
2. **Validation**: zod checks the body (`model`, non-empty `messages`, `n` must be 1, ranges for `temperature`/`top_p`, positive `max_tokens`).
3. **Options** (`pipeline/options.ts`):
   - Routing policy and cache control: header → key setting → gateway default.
   - PII mode: **key setting → header → gateway default**. A PII mode set on a key is a governance control, so a client header cannot weaken it.
4. **Sandbox and outage simulation**:
   - `x-aegis-simulate-outage: true` is only accepted for `ag-test-` and sandbox keys (otherwise 403) and forces a cache bypass so the failover is visible.
   - Sandbox keys: PII mode comes from the key (`block` / `redact-only`) or is `redact-and-restore`; the visitor's IP quota is consumed; `max_tokens` and prompt size are capped.
5. **Rate limit**: sliding-window RPM and TPM per key (Lua script, see [5.5](#55-rate-limits)). On 429 the response includes `retry-after` and `x-ratelimit-*` headers.
6. **Budget**: month-to-date spend vs. `monthly_budget_usd`. Over budget returns 402 `budget_exceeded`. If Redis is unreachable, budgeted keys get 503 `budget_unavailable` (budgets fail closed).
7. **PII redaction**: messages, the `user` field and tool descriptions are redacted into a per-request `PiiVault`. In `block` mode, any detection returns 400 `pii_detected`.
8. **Routing**: `selectRoute` returns an ordered candidate list (primary first, then failover targets). Sandbox keys use the configured sandbox model list instead. Keys with a budget cannot use un-priced (inferred) models.
9. **Cache lookup**: exact, then semantic. A hit is served only if the key is allowed to use the model that produced it. Placeholders in the cached (redacted) answer are restored with _this_ request's vault.
10. **Upstream call with failover**: for each candidate (up to `MAX_FAILOVER_ATTEMPTS`, default 3):
    - Skip it if its circuit is open.
    - Call the provider adapter with a timeout (`UPSTREAM_TIMEOUT_MS`) tied to client disconnects.
    - On a retryable error (429, 5xx, network/timeout), record a breaker failure and try the next candidate. Non-retryable errors (400/404/413/422) are returned immediately.
11. **Settle**: usage is taken from the provider (or estimated), cost is computed from catalog prices, `cost_saved_usd` is computed when routing chose a cheaper model than requested, tokens and spend are recorded in Redis, and the redacted answer is cached.
12. **Restore and respond**: placeholders are replaced with the original values (JSON), or rehydrated chunk by chunk (SSE).
13. **Telemetry**: one `TelemetryEvent` per request is published to the `aegis:telemetry` stream; Prometheus metrics are updated.

### Response headers you can inspect

| Header                               | Meaning                                                             |
| ------------------------------------ | ------------------------------------------------------------------- |
| `x-aegis-request-id`                 | Request id (also the `request_logs` primary key)                    |
| `x-aegis-cache`                      | `hit-exact`, `hit-semantic`, `miss`, `bypass`, `bypass-redis-error` |
| `x-aegis-cache-similarity`           | Cosine similarity of a semantic hit                                 |
| `x-aegis-model` / `x-aegis-provider` | Model and provider that actually answered                           |
| `x-aegis-routing-policy`             | Effective policy                                                    |
| `x-aegis-pii-redacted`               | Number of PII values redacted                                       |
| `x-aegis-failovers`                  | How many candidates failed before one succeeded                     |
| `x-aegis-overhead-ms`                | Gateway time excluding the provider call                            |
| `x-aegis-sandbox-remaining`          | Sandbox requests left this hour for the visitor IP                  |
| `x-ratelimit-*`, `retry-after`       | Rate-limit state                                                    |

---

## 5. Core concepts in depth

### 5.1 PII redaction and restoration

Code: `packages/core/src/pii/` (`detectors.ts`, `validators.ts`, `vault.ts`, `request.ts`).

**Detected types** (in priority order when matches overlap):

| Type          | How it is detected                                                                                                                        |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| `API_KEY`     | OpenAI/Anthropic `sk-…`, Aegis `ag-…`, AWS `AKIA/ASIA…`, GitHub tokens, Google `AIza…`, Slack `xox…`, Stripe keys, JWTs, PEM private keys |
| `EMAIL`       | RFC-style email pattern                                                                                                                   |
| `CREDIT_CARD` | 13–19 digits starting 2–6, validated with **Luhn**                                                                                        |
| `AADHAAR`     | 12-digit Indian ID, validated with **Verhoeff**                                                                                           |
| `SSN`         | US `AAA-GG-SSSS` with invalid ranges excluded                                                                                             |
| `PAN`         | Indian PAN format `ABCDE1234F`                                                                                                            |
| `IP_ADDRESS`  | Valid IPv4                                                                                                                                |
| `PHONE`       | International `+CC…`, North American, Indian mobile; 10–15 digits                                                                         |

| `PERSON` | Optional: a model-based detector (see below) |
| `LOCATION` | Optional: a model-based detector; covers street addresses, cities and countries |

Set `PII_ENTITY_TYPES=EMAIL,PHONE` to limit detection to specific types.

**Model-based detection (optional).** Regexes cannot recognise names or addresses. Set `PII_NER_URL` to a [Microsoft Presidio Analyzer](https://microsoft.github.io/presidio/) (`docker compose --profile ner up -d` starts one on port 5002; any service with the same `POST /analyze` contract works). Before redaction, the gateway sends each distinct text (messages, tool-call arguments, `user`, tool descriptions, embedding inputs) to the analyzer in parallel and adds every `PERSON`/`LOCATION` span scoring at least `PII_NER_MIN_SCORE` (0.7) to the vault as a term, which is then redacted wherever it appears, like a regex match. Regex detectors win overlaps, so `alice@example.com` stays `[EMAIL_1]`. If the analyzer errors or exceeds `PII_NER_TIMEOUT_MS` (500 ms), the request continues with regex-only redaction and `aegis_pii_ner_requests_total{outcome="error"}` increases; set `PII_NER_FAIL_CLOSED=true` to return 503 `pii_detector_unavailable` instead. Measured with a local Presidio container and one short message, gateway overhead rose from about 1.4 ms to 8.3 ms p50 (12.1 ms p95); longer prompts take longer. Presidio's English model finds names and cities reliably but can miss street addresses such as "42 MG Road".

**The vault.** Each request gets a new `PiiVault` that maps placeholders to values (`[EMAIL_1]` ↔ `jane@acme.com`). The same value always gets the same placeholder within a request, so the model can still reason about "the same email twice". The vault exists only in memory for the life of the request.

**Example.**

```text
App sends:       "Email jane@acme.com or call +1 415 555 0100."
Provider sees:   "Email [EMAIL_1] or call [PHONE_1]."
Provider says:   "I will email [EMAIL_1] today."
App receives:    "I will email jane@acme.com today."
```

**Modes.**

| Mode                 | Provider sees                                 | App receives    | Cached                      |
| -------------------- | --------------------------------------------- | --------------- | --------------------------- |
| `redact-and-restore` | placeholders                                  | original values | yes (redacted)              |
| `redact-only`        | placeholders                                  | placeholders    | yes (redacted)              |
| `block`              | nothing — 400 `pii_detected` if any PII found | —               | —                           |
| `off`                | raw text                                      | raw text        | never (would store raw PII) |

**Streaming.** A placeholder can be split across SSE chunks, e.g. `"[EMA"` then `"IL_1]"`. `StreamRehydrator` holds back a trailing partial placeholder (bounded by `MAX_PLACEHOLDER_LENGTH = 24` characters) until it is complete or the stream ends, so a raw placeholder never leaks and text never stalls. The same is done for tool-call arguments. Any held-back tail is appended to the final chunk.

**Limits.** Detection is regex-based and high-precision, but it does not detect personal names or free-form addresses. Use `block` for workloads that must never send identifiers upstream.

### 5.2 Two-tier cache

Code: `apps/gateway/src/services/cache.ts`, `services/embeddings.ts`.

- **Tier 1 — exact.** Key = SHA-256 of the redacted messages plus a fingerprint of the parameters that affect output (model, policy, temperature, tools, …). Stored at `aegis:cache:{tenant}:<hash>` with `CACHE_TTL_SECONDS` (default 1 h).
- **Tier 2 — semantic.** The redacted conversation text is embedded and searched in a Redis Stack HNSW index (cosine). A hit needs similarity ≥ `SEMANTIC_CACHE_THRESHOLD` (default 0.94) _and_ the same parameter fingerprint and tenant.
  - Default embedder: `local`, an in-process feature-hashing embedder (512 dimensions). No network calls, very fast, good for near-duplicate prompts. Switch to `openai` or `gemini` embeddings with `SEMANTIC_CACHE_EMBEDDINGS` for more semantic recall.
  - Not used for requests with tools, tool history, non-text content, or more than 8,000 characters (exact caching still applies).
  - If Redis has no RediSearch (`FT.*` commands), semantic caching turns itself off with a warning.
- **Isolation.** Entries are scoped per tenant. A hit is only served if the calling key is allowed to use the cached model.
- **Safety.** Only redacted content is cached; responses with `content_filter`, tool calls, failed streams, or `piiMode=off` are never cached.
- **Controls.** `x-aegis-cache-control: bypass` (skip read and write) or `force-refresh` (skip read, write new answer). Flush with `DELETE /admin/cache[?tenant=]`.
- **Savings.** A hit records the cost the provider call would have cost as `cost_saved_usd`.

### 5.3 Routing policies

Code: `packages/core/src/routing.ts`, `catalog.ts`.

The catalog lists each model's provider, tier (`fast` or `frontier`), and USD price per 1M input/output tokens:

| Tier       | Models                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------ |
| `fast`     | `gpt-4o-mini`, `gpt-4.1-mini`, `gemini-2.0-flash`, `gemini-2.5-flash`, `claude-3-5-haiku`, `mock-fast` |
| `frontier` | `gpt-4o`, `gpt-4.1`, `gemini-2.5-pro`, `claude-3-7-sonnet`, `claude-sonnet-4`, `mock-frontier`         |

Override or extend it with `MODEL_CATALOG_JSON`. Provider-prefixed names (`openai/…`, `anthropic/…`, `gemini/…`) are accepted; unknown models are "inferred" (no price).

**Complexity score (0–1)** — a cheap heuristic over the last user message and request shape:

| Signal                                             | Score          |
| -------------------------------------------------- | -------------- |
| > 2,000 tokens / > 500 tokens                      | +0.30 / +0.15  |
| Reasoning words (analyze, prove, design, debug, …) | +0.20 to +0.40 |
| Code                                               | +0.20          |
| Math                                               | +0.10          |
| Tools present                                      | +0.20          |
| More than 6 messages                               | +0.10          |
| `json_schema` response format                      | +0.10          |

**Policies.**

| Policy           | Behaviour                                                                      |
| ---------------- | ------------------------------------------------------------------------------ |
| `passthrough`    | Use the requested model; cheaper models of the same tier are failover targets. |
| `balanced`       | Frontier if complexity ≥ 0.35, else fast.                                      |
| `cost-optimized` | Frontier only if complexity ≥ 0.6.                                             |
| `high-accuracy`  | Always frontier.                                                               |

`model: "auto"` uses `balanced` when the policy is `passthrough`. Within a tier, candidates are sorted by blended price, mock models last, and filtered by the key's `allowed_models` and by which providers are configured.

### 5.4 Failover and circuit breakers

Code: `pipeline/chat.ts`, `services/circuit-breaker.ts`, `providers/types.ts`.

- **Retryable** errors: HTTP 429, 5xx, network errors, timeouts. The gateway moves to the next candidate (often a different provider).
- **Circuit breaker** per provider, shared by all gateway replicas through Redis:
  - **Closed** → requests flow.
  - **Open** after `CIRCUIT_BREAKER_FAILURE_THRESHOLD` (5) failures within `CIRCUIT_BREAKER_WINDOW_SECONDS` (30 s); the provider is skipped for `CIRCUIT_BREAKER_COOLDOWN_SECONDS` (30 s).
  - **Half-open** after cooldown: one probe request at a time; success closes it, failure re-opens it.
- If every candidate is skipped because circuits are open → 503 `circuit_open`. If all fail → 502 `upstream_unavailable`.
- State is visible on the dashboard Providers page and can be reset with `POST /admin/providers/:id/reset`.
- **Simulated outage** (`x-aegis-simulate-outage: true`): the first candidate is treated as a 503 without calling it and **without** touching the shared breaker, so a demo can't take a provider down for other tenants.
- **Mock directive** for tests: put `[[mock:fail:503]]` or `[[mock:fail:503:mock-fast]]` in a prompt to make the mock provider fail.

### 5.5 Rate limits

Code: `services/ratelimit.ts`. A Lua script implements a **sliding-window counter**: the previous one-minute window is weighted by its overlap with the current sliding window. It needs O(1) memory per key and is atomic across replicas.

- **RPM**: checked and incremented before the request.
- **TPM**: the prompt token estimate is checked before; actual total tokens are added after the response.

### 5.6 Budgets

Code: `services/budget.ts`. Spend is stored in micro-dollars at `aegis:spend:{keyId}:YYYY-MM`. The key is initialised from Postgres month-to-date spend if missing, so restarts don't reset it. A request is refused once spend ≥ budget. After the cache lookup, the gateway also **reserves** the request's worst-case cost (estimated prompt and tool-definition tokens + `max_tokens`, priced at the most expensive failover candidate) with an atomic Lua script. If that doesn't fit in the remaining budget the request gets 402 `budget_exceeded`. A budgeted request with no output limit gets `max_completion_tokens = BUDGET_RESERVE_OUTPUT_TOKENS` (4096), so the provider cannot produce more than was reserved. Input is an estimate (about 4 characters per token; images are not counted), and a hold whose request is lost to a gateway crash stays counted until the month ends. Once the reply is in, the reservation is replaced by the actual cost (or refunded on failure), so concurrent requests cannot jointly overshoot the cap.

### 5.7 Provider adapters

Code: `apps/gateway/src/providers/`. Every adapter converts the OpenAI request into the provider's format and converts responses (JSON and SSE) back to OpenAI format, including tool calls and usage.

| Provider  | Notable translation                                                                                                           |
| --------- | ----------------------------------------------------------------------------------------------------------------------------- |
| OpenAI    | Native format; forwards `stream_options.include_usage`.                                                                       |
| Anthropic | `system`/`developer` messages → `system`; tools → `tool_use`/`tool_result`; prompt tokens include cache read/creation tokens. |
| Gemini    | `systemInstruction`, `functionCall`, `toolConfig`; completion tokens include thinking (`thoughtsTokenCount`).                 |
| Mock      | Offline, deterministic replies; configurable latency (`MOCK_LATENCY_MS`); `[[mock:fail:…]]` directives.                       |

---

## 6. Data model and Redis keys

### Postgres

Migrations live in `packages/db/src/migrations.ts` (append-only) and run at gateway start under an advisory lock.

**`virtual_keys`**

| Column                                         | Purpose                                                  |
| ---------------------------------------------- | -------------------------------------------------------- |
| `id`, `name`, `tenant`                         | Identity; tenant scopes cache and stats                  |
| `key_prefix`, `key_hash`                       | Display prefix; SHA-256 of the secret (never the secret) |
| `status`, `revoked_at`, `expires_at`           | Lifecycle                                                |
| `rpm_limit`, `tpm_limit`, `monthly_budget_usd` | Governance (NULL = unlimited)                            |
| `allowed_models`                               | Model allow-list (empty = all)                           |
| `routing_policy`, `pii_mode`                   | Per-key overrides                                        |
| `metadata`                                     | JSON, e.g. `{ "sandbox": true }`                         |

**`request_logs`** — one row per request: timestamps, key/tenant, requested vs. routed model, provider, policy, complexity, stream flag, status, HTTP status, error code, cache status, latency/upstream/TTFB/overhead, tokens, cost and cost saved, PII mode/count/types, failovers and per-attempt details. **No prompt or completion text.**

### Redis

| Key pattern                                                       | Purpose                                                |
| ----------------------------------------------------------------- | ------------------------------------------------------ |
| `aegis:vk:<hash>`                                                 | Auth cache (60 s; negative 10 s)                       |
| `aegis:rl:{keyId}:…`                                              | RPM/TPM window counters                                |
| `aegis:spend:{keyId}:YYYY-MM`                                     | Month-to-date spend (micro-USD)                        |
| `aegis:cache:{tenant}:<sha256>`                                   | Exact cache entries                                    |
| `aegis:sem:<embedder>:…` + index `aegis:semidx:<embedder>:<dims>` | Semantic cache vectors (HNSW)                          |
| `aegis:cb:{provider}:fails/open/halfopen/probe`                   | Circuit breaker state                                  |
| `aegis:sandbox:ip:{ip}:<hour>`                                    | Public sandbox per-IP hourly quota                     |
| `aegis:telemetry`                                                 | Telemetry stream (capped by `TELEMETRY_STREAM_MAXLEN`) |

Braces (`{…}`) are Redis Cluster hash tags so related keys land on the same shard.

---

## 7. Telemetry worker

Code: `apps/worker/src/consumer.ts`, `index.ts`.

1. Creates (or reuses) a consumer group on `aegis:telemetry`.
2. Reads batches with `XREADGROUP` (`WORKER_BATCH_SIZE`, default 500) and inserts them into `request_logs` (`ON CONFLICT DO NOTHING`, so retries are safe).
3. `XACK`s only after a successful insert — **at-least-once** delivery.
4. Periodically reclaims entries left pending by a crashed worker with `XAUTOCLAIM`.
5. Malformed entries ("poison") are acknowledged and dropped with a warning so they cannot block the stream.
6. On database errors it backs off exponentially (up to 30 s) and retries.
7. Prunes logs older than `LOG_RETENTION_DAYS` (30) every hour.
8. Exposes `/healthz`, `/readyz` and `/metrics` (including consumer lag) on port 8081.

Several worker replicas can run in the same group without double-processing.

---

## 8. Dashboard (control plane)

Code: `apps/dashboard`. Next.js 15 (app router), React 19, Tailwind, Recharts.

| Page                 | What it shows                                                                                                                                                        |
| -------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Overview (`/`)       | Requests, cost spent vs. saved, cache hit rate, PII redacted by type, p50/p95/p99 latency, gateway overhead, tokens, failovers, per-model stats; range 1h/24h/7d/30d |
| Keys                 | Create (secret shown once), edit limits/budget/models/policy/PII mode, revoke                                                                                        |
| Logs                 | Filterable request metadata, including attempts and failovers                                                                                                        |
| Providers            | Configured providers and live circuit state; reset a breaker                                                                                                         |
| Playground           | Split view: what the provider saw (redacted) vs. what your app received (restored); streaming; "Simulate Provider Outage (503)" toggle for `ag-test-` keys           |
| Sandbox (`/sandbox`) | Public demo, no login (see next section)                                                                                                                             |

**Auth model.** Operators log in with `DASHBOARD_PASSWORD`. The server sets a stateless, HMAC-SHA256-signed, HTTP-only session cookie (12 h). `middleware.ts` redirects unauthenticated pages to `/login` and returns 401 for APIs. The dashboard's server-side route `/api/admin/*` proxies to the gateway with `ADMIN_API_KEY`, so **the admin key never reaches the browser**. Only safe headers (`x-aegis-*`, `x-ratelimit-*`, …) are relayed back.

---

## 9. Public sandbox

Enabled by setting the same `SANDBOX_VIRTUAL_KEY` on the gateway and the dashboard. The gateway creates the key at boot with `metadata.sandbox = true` and re-applies its caps from configuration on every boot.

Flow: visitor → `/sandbox` page → dashboard `/api/sandbox` (adds the sandbox key server-side and the visitor IP as `x-aegis-client-ip`) → gateway.

| Guard                    | Default                                                                                                              |
| ------------------------ | -------------------------------------------------------------------------------------------------------------------- |
| Request body (dashboard) | 32 KB, prompt ≤ 4,000 characters                                                                                     |
| Per-IP quota             | `SANDBOX_REQUESTS_PER_HOUR` = 10 (Redis; 429 after)                                                                  |
| Output tokens            | `max_tokens` capped at `SANDBOX_MAX_TOKENS` = 300                                                                    |
| Input size               | `SANDBOX_MAX_INPUT_TOKENS` = 1,000 (400 `sandbox_prompt_too_long`)                                                   |
| Models                   | Forced to `SANDBOX_MODELS` (cheap models from each provider, mock last); first available answers, next is the backup |
| Whole-key caps           | `SANDBOX_RPM_LIMIT` = 60, `SANDBOX_MONTHLY_BUDGET_USD` = $5                                                          |
| PII                      | Always redacted (key's `block`/`redact-only` respected)                                                              |
| Redis down               | **Fails closed** (503) because the IP quota can't be enforced                                                        |

The visitor IP is taken from the **last** entry of `SANDBOX_CLIENT_IP_HEADER` (`x-forwarded-for`), i.e. the one added by your own load balancer, which a client cannot spoof.

---

## 10. Resilience: what happens when things fail

Every Redis call on the request path runs inside `withRedisDeadline` (`REDIS_COMMAND_TIMEOUT_MS`, 200 ms). If Redis is reconnecting, calls fail immediately instead of queuing.

| Failure                  | Behaviour                                                                                                                                                                                                                                                                                        |
| ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Redis down / slow        | Auth from Postgres; rate limits skipped; keys with a monthly budget refused (503 `budget_unavailable`), others served; cache skipped (`x-aegis-cache: bypass-redis-error`); breakers treated as closed; telemetry written straight to Postgres; `/readyz` = `degraded` (HTTP 200); sandbox → 503 |
| Postgres down            | `/readyz` = 503 `not_ready`; new requests may fail once they need Postgres (key cache misses, cold budget counters)                                                                                                                                                                              |
| Provider 429/5xx/timeout | Failover to the next candidate; breaker counts the failure                                                                                                                                                                                                                                       |
| All providers failing    | 502 `upstream_unavailable` or 503 `circuit_open`                                                                                                                                                                                                                                                 |
| Client disconnects       | Upstream request is aborted; logged as 499                                                                                                                                                                                                                                                       |
| Worker down              | Events wait in the Redis stream (capped); processed when it returns                                                                                                                                                                                                                              |
| Gateway SIGTERM          | Stops accepting connections, finishes in-flight requests (25 s limit), closes Redis/Postgres                                                                                                                                                                                                     |

Budgets fail closed on purpose: the spend counter lives in Redis, so requests served while it is down could not be checked against a cap. Keys without a budget keep working, and their telemetry is written straight to Postgres (`aegis_telemetry_fallback_total{outcome}` counts these; `dropped` means Postgres was down too).

---

## 11. Security model

- **PII never persists**: vault in RAM only; caches and logs hold redacted data or metadata.
- **Keys are hashed** (SHA-256). The secret is shown once. Revocation clears the auth cache immediately.
- **Admin key stays server-side**; dashboard uses a signed HTTP-only cookie.
- **Logs are scrubbed** of authorization headers and provider keys.
- **Tenant isolation** for cache; limits and budgets per key.
- **Per-key PII mode** cannot be weakened by request headers.
- **Outage simulation** limited to test/sandbox keys and never affects the shared breaker.
- **Containers** run as non-root with `tini`; Compose binds ports to `127.0.0.1` only.
- **`/metrics`** can be protected with `METRICS_TOKEN`.

---

## 12. Configuration

All configuration is environment variables, validated with zod at startup (`apps/gateway/src/config.ts`); invalid values stop the process with a clear message. Full list with comments: [`.env.example`](../.env.example).

| Group      | Variables                                                                                                                                                                 |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Core       | `DATABASE_URL`, `DATABASE_POOL_MAX`, `REDIS_URL`, `ADMIN_API_KEY` (≥ 16 chars), `PORT`, `HOST`, `LOG_LEVEL`, `CORS_ORIGINS`, `RUN_MIGRATIONS`, `MAX_REQUEST_BODY_BYTES`   |
| Providers  | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`, `*_BASE_URL`, `OPENAI_ORGANIZATION`, `ENABLE_MOCK_PROVIDER`, `MODEL_CATALOG_JSON`                                |
| Defaults   | `DEFAULT_ROUTING_POLICY`, `DEFAULT_PII_MODE`, `DEFAULT_CACHE_CONTROL`, `PII_ENTITY_TYPES`, `PII_NER_*`                                                                    |
| Cache      | `CACHE_ENABLED`, `CACHE_TTL_SECONDS`, `SEMANTIC_CACHE_ENABLED`, `SEMANTIC_CACHE_THRESHOLD`, `SEMANTIC_CACHE_EMBEDDINGS`, `SEMANTIC_CACHE_EMBEDDING_MODEL`                 |
| Resilience | `UPSTREAM_TIMEOUT_MS`, `MAX_FAILOVER_ATTEMPTS`, `BUDGET_RESERVE_OUTPUT_TOKENS`, `CIRCUIT_BREAKER_*`, `REDIS_COMMAND_TIMEOUT_MS`                                           |
| Bootstrap  | `BOOTSTRAP_VIRTUAL_KEY`, `SEED_DEMO_DATA`                                                                                                                                 |
| Sandbox    | `SANDBOX_VIRTUAL_KEY`, `SANDBOX_REQUESTS_PER_HOUR`, `SANDBOX_MAX_TOKENS`, `SANDBOX_MAX_INPUT_TOKENS`, `SANDBOX_MODELS`, `SANDBOX_RPM_LIMIT`, `SANDBOX_MONTHLY_BUDGET_USD` |
| Worker     | `WORKER_PORT`, `WORKER_BATCH_SIZE`, `WORKER_GROUP`, `WORKER_CONSUMER`, `WORKER_BLOCK_MS`, `WORKER_CLAIM_IDLE_MS`, `LOG_RETENTION_DAYS`                                    |
| Dashboard  | `GATEWAY_URL`, `ADMIN_API_KEY`, `DASHBOARD_PASSWORD`, `DASHBOARD_SESSION_SECRET`, `SANDBOX_VIRTUAL_KEY`, `SANDBOX_CLIENT_IP_HEADER`, `DASHBOARD_INSECURE_COOKIES`         |

The mock provider turns on automatically only when no real provider key is set and `NODE_ENV` is not `production`.

---

## 13. Running locally

For a copy-paste setup from a clean machine, including prerequisites, the edit/test workflow and troubleshooting, follow [LOCAL_DEVELOPMENT.md](LOCAL_DEVELOPMENT.md).

### Option A — everything in Docker

```bash
cp .env.example .env                      # optionally add provider keys
docker compose up -d --build              # or: SEED_DEMO_DATA=true docker compose up -d --build
```

- Gateway: <http://localhost:8080> (OpenAI base URL `http://localhost:8080/v1`)
- Dashboard: <http://localhost:3000> (password `change-me`)
- Sandbox: <http://localhost:3000/sandbox>
- Dev key: `ag-test-DevBootstrapKey00000000000000000`

`SEED_DEMO_DATA=true` loads 7 days of demo telemetry (tenant `demo`) when `request_logs` is empty. Use `docker compose down -v` to start from an empty database.

### Option B — Node processes, infra in Docker

```bash
pnpm install
docker compose up -d --wait postgres redis
cp .env.example .env
pnpm migrate
pnpm dev            # gateway :8080, worker :8081, dashboard :3000
pnpm seed           # optional demo data
```

### Try it

```bash
# PII redaction and restoration
curl -s localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer ag-test-DevBootstrapKey00000000000000000" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"My email is jane@acme.com. Reply with it."}]}' -i

# Run it again: x-aegis-cache: hit-exact

# Simulated outage → failover
curl -s localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer ag-test-DevBootstrapKey00000000000000000" \
  -H "x-aegis-simulate-outage: true" -H "Content-Type: application/json" \
  -d '{"model":"mock-fast","messages":[{"role":"user","content":"hi"}]}' -i | grep -i x-aegis

# Preview redaction without calling a model
curl -s localhost:8080/admin/pii/preview -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H "Content-Type: application/json" -d '{"text":"Call +91 98765 43210"}'
```

---

## 14. Testing, benchmark and CI

| Command                 | What it runs                                                                               |
| ----------------------- | ------------------------------------------------------------------------------------------ |
| `pnpm test`             | Vitest unit + integration tests (integration needs Postgres and Redis running)             |
| `pnpm test:coverage`    | Same tests with a coverage report (`coverage/`); fails under the CI floor                  |
| `pnpm typecheck`        | `tsc` across packages                                                                      |
| `pnpm lint`             | ESLint                                                                                     |
| `pnpm format:check`     | Prettier                                                                                   |
| `pnpm build`            | Builds gateway, worker (tsup) and dashboard (Next.js)                                      |
| `pnpm benchmark`        | Builds the gateway and measures latency (see README "Performance")                         |
| `pnpm benchmark:worker` | Measures telemetry worker throughput (about 11k events/s with one consumer, 29k with four) |

Test map:

| File                                    | Covers                                                                                                              |
| --------------------------------------- | ------------------------------------------------------------------------------------------------------------------- |
| `packages/core/src/pii/pii.test.ts`     | Detectors, validators, vault, stream rehydration at every chunk size                                                |
| `packages/core/src/routing.test.ts`     | Complexity scoring and policy routing                                                                               |
| `packages/core/src/sse.test.ts`         | SSE parsing                                                                                                         |
| `packages/db/src/seed.test.ts`          | Seeder output and idempotency                                                                                       |
| `packages/db/src/stats.test.ts`         | Dashboard stats queries, log filters and cursor, retention pruning                                                  |
| `apps/gateway/test/gateway.test.ts`     | End-to-end pipeline: auth, limits, PII (JSON + SSE split placeholders), cache, failover, outage simulation, sandbox |
| `apps/gateway/test/providers.test.ts`   | OpenAI, Anthropic and Gemini adapters: request shape, usage extraction, errors                                      |
| `apps/gateway/test/redis-down.test.ts`  | Fail-open with Redis unreachable (chat, SSE, embeddings, `/readyz`)                                                 |
| `apps/gateway/test/admin.test.ts`       | Admin API: key lifecycle, validation, stats, log pagination, providers, models, config, cache flush                 |
| `apps/gateway/test/ner.test.ts`         | Optional Presidio detector: names/locations, fail-open and fail-closed                                              |
| `apps/gateway/test/env-example.test.ts` | `.env.example` parses as Docker Compose expects and is a valid gateway config as copied                             |
| `apps/worker/test/consumer.test.ts`     | Stream → Postgres batching and poison handling                                                                      |
| `apps/worker/test/consumer.int.test.ts` | Worker loop on live Redis/Postgres: ack, reclaim from crashed consumers, retry, bad-row drop                        |
| `apps/dashboard/test/lib.test.ts`       | Session signing/expiry, header relay, SSE reader, formatters                                                        |
| `apps/dashboard/test/routes.test.ts`    | Login/logout, middleware, admin proxy, playground relay, sandbox limits                                             |

**CI** (`.github/workflows/ci.yml`) runs on every PR: install, format check, lint, typecheck, migrate, tests with coverage (fails below the floor in `vitest.config.ts`), build (with Postgres and Redis Stack services), Docker image builds for all three services, and `terraform fmt/validate` for AWS and GCP. **Release** (`release.yml`) publishes images to GHCR on `v*` tags.

---

## 15. Deployment

| Target            | Where                                                                                                                                                                          |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| AWS (Terraform)   | `infra/terraform/aws`: VPC, ECS Fargate (ARM64, autoscaling), ALB with TLS and 300 s idle timeout for SSE, RDS Postgres 16 Multi-AZ, MemoryDB (vector search), Secrets Manager |
| GCP (Terraform)   | `infra/terraform/gcp`: Cloud Run, Cloud SQL Postgres 16 HA, Memorystore Redis 7.2, Secret Manager                                                                              |
| Managed platforms | [DEPLOY.md](../DEPLOY.md): Cloud Run / App Runner, Vercel, Upstash, Neon / Supabase                                                                                            |

Production checklist:

- Set strong `ADMIN_API_KEY`, `DASHBOARD_PASSWORD`, `DASHBOARD_SESSION_SECRET`; set `NODE_ENV=production`.
- Configure at least one real provider; the mock provider is off in production.
- Use Redis with vector search (Redis Stack, MemoryDB) for the semantic cache; Upstash gives exact cache only.
- Run migrations from one place (gateway default); set `RUN_MIGRATIONS=false` elsewhere.
- Keep the worker always on (it is a long-running consumer).
- Make sure the load balancer allows long-lived SSE connections.
- Restrict `CORS_ORIGINS`, set `METRICS_TOKEN`, and only enable the sandbox if you want a public demo.

---

## 16. Extending the project

**Add a model:** append to `DEFAULT_MODEL_CATALOG` in `packages/core/src/catalog.ts` (or use `MODEL_CATALOG_JSON` at runtime) with provider, tier and prices.

**Add a provider:**

1. Add the id to `ProviderId` in `packages/core/src/types.ts`.
2. Implement the adapter in `apps/gateway/src/providers/<name>.ts` (`chat`, `chatStream`, optionally `embed`), translating to and from the OpenAI format and throwing `UpstreamError` with the HTTP status.
3. Register it in `providers/registry.ts` and add its config (`*_API_KEY`, `*_BASE_URL`) to `config.ts`.
4. Add models to the catalog and usage tests in `providers.test.ts`.

**Add a PII type:** add a detector (pattern, priority, optional validator) in `packages/core/src/pii/detectors.ts`, add it to `PII_TYPES`, and add tests in `pii.test.ts`.

**Add a DB column:** add a new migration to the end of `MIGRATIONS` (never edit shipped ones), update the queries in `packages/db`, and the worker insert if it is telemetry.

**Add a dashboard page:** create `apps/dashboard/src/app/(console)/<page>/page.tsx` (automatically behind login), fetch through `/api/admin/*`, and add it to `components/nav.tsx`.

---

## 17. Troubleshooting

| Symptom                                             | Likely cause / fix                                                                                      |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| Gateway exits at start with "Invalid configuration" | A required variable is missing or invalid; the message lists which.                                     |
| `x-aegis-cache` never shows `hit-semantic`          | Redis has no RediSearch (use Redis Stack), prompt has tools / > 8,000 chars, or similarity < threshold. |
| `x-aegis-cache: bypass-redis-error`                 | Redis unreachable or slower than `REDIS_COMMAND_TIMEOUT_MS`.                                            |
| `/readyz` returns `degraded`                        | Redis is down; requests still served.                                                                   |
| 402 `budget_exceeded`                               | Key's monthly budget reached; raise it on the Keys page.                                                |
| 503 `budget_unavailable`                            | Redis is down and the key has a monthly budget; restore Redis (check `/readyz`).                        |
| 400 `model_not_priced`                              | Key has a budget but the model isn't in the catalog; add it to the catalog.                             |
| 400 `pii_detected`                                  | PII mode is `block` (key or default).                                                                   |
| 403 `simulate_outage_not_allowed`                   | Outage header used with an `ag-live-` key.                                                              |
| Dashboard charts empty                              | Worker not running, or no traffic yet; try `SEED_DEMO_DATA=true` or `pnpm seed`.                        |
| Sandbox returns 503                                 | Redis down (sandbox fails closed) or no sandbox model's provider is configured.                         |
| Ports 5432 / 6379 already in use                    | Stop other local Postgres/Redis containers before `docker compose up`.                                  |

---

## 18. Glossary

| Term                 | Meaning                                                                                 |
| -------------------- | --------------------------------------------------------------------------------------- |
| Virtual key          | An Aegis-issued API key (`ag-live-…` / `ag-test-…`) mapped to a tenant and its limits   |
| Tenant               | A group of keys sharing a cache scope and reporting unit                                |
| Placeholder          | Token like `[EMAIL_1]` that replaces a PII value before it leaves the gateway           |
| Vault                | Per-request in-memory map of placeholders to original values                            |
| Rehydration          | Replacing placeholders with original values in a response, including streams            |
| Exact / semantic hit | Cache hit by identical request hash / by vector similarity                              |
| Candidate            | A model in the ordered routing list; the first is primary, the rest are failovers       |
| Circuit breaker      | Shared per-provider switch that stops sending traffic to a failing provider for a while |
| Fail open / closed   | Keep serving without a component / refuse requests without it                           |
| Overhead             | Time spent in the gateway itself, excluding the provider call                           |
