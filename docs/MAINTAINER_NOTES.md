# AegisAI Gateway — Maintainer Notes

Read this when you come back to the project after a break. It records what the other docs do not: **why** things are built the way they are, what has and has not been verified, known limitations, and how to get productive again quickly.

| Document                                                          | Read it for                                                                                              |
| ----------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [README.md](../README.md)                                         | Feature list, endpoints, headers, main settings, benchmark numbers                                       |
| [PROJECT_GUIDE.md](PROJECT_GUIDE.md)                              | How everything works: request flow, each component, data model, tests, CI                                |
| [DEPLOY.md](../DEPLOY.md)                                         | Step-by-step managed-cloud deployment (Cloud Run / App Runner, Vercel, Upstash, Neon/Supabase)           |
| [scripts/managed-sim/README.md](../scripts/managed-sim/README.md) | Local stand-ins for Upstash and Neon/Supabase used to validate `DEPLOY.md`                               |
| [LOCAL_DEVELOPMENT.md](LOCAL_DEVELOPMENT.md)                      | Copy-paste local setup for development: prerequisites, first run, edit/test loop, reset, troubleshooting |
| [GO_LIVE.md](GO_LIVE.md)                                          | Launch plan: pending items, accounts, where each config value and secret lives                           |
| **This file**                                                     | Decisions, verification status, limitations, open items, resume checklist                                |
| [AegisAI-Gateway-Overview.pptx](AegisAI-Gateway-Overview.pptx)    | 12-slide overview for presenting or a quick refresher                                                    |

---

## 1. Resume checklist (about 15 minutes)

1. `nvm use` (Node version in `.nvmrc`), `corepack enable`, `pnpm install`.
2. `docker compose up --build -d` — Postgres, Redis Stack, gateway (`:8080`), worker (`:8081`), dashboard (`:3000`). Add `SEED_DEMO_DATA=true` for 7 days of demo traffic.
3. Dashboard: <http://localhost:3000>, password from `DASHBOARD_PASSWORD` (`change-me` in development).
4. Try a request with the development key `ag-test-DevBootstrapKey00000000000000000` (see README "Quick start").
5. `pnpm test:coverage` — all tests need the Compose Postgres and Redis running. CI fails below the coverage floor in `vitest.config.ts`.
6. `pnpm typecheck && pnpm lint && pnpm format:check` before every PR; CI runs the same steps.
7. Skim [section 4](#4-known-limitations) and [section 5](#5-open-items) below before starting new work.

---

## 2. Design decisions and why

| Decision                                                                                                     | Why                                                                                                                                                                                                    | Where                                           |
| ------------------------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ----------------------------------------------- |
| OpenAI-compatible API in front of every provider                                                             | Clients switch to the gateway by changing only the base URL and key; adapters translate to Anthropic and Gemini.                                                                                       | `apps/gateway/src/providers/`                   |
| PII is replaced with placeholders (`[EMAIL_1]`) and restored in the response, including streams              | Providers never see raw PII, but the end user still gets a natural answer. Streams hold back a partial placeholder split across chunks until it is complete.                                           | `packages/core/src/pii/`                        |
| Model-based name/location detection (Presidio) is optional and off by default                                | It adds about 7 ms per request and an extra service; regex detection covers structured PII. Fails open to regex-only unless `PII_NER_FAIL_CLOSED=true`.                                                | `apps/gateway/src/services/ner.ts`              |
| Two-tier cache: exact hash, then semantic (Redis Stack vector search, cosine ≥ 0.94)                         | Exact hits are cheap and safe; semantic hits catch rephrased prompts. Default embedder is local feature hashing, so no extra provider calls or cost. Prompts with tools are never semantically cached. | `apps/gateway/src/services/cache.ts`            |
| Rate limits, budgets and circuit breakers live in Redis (Lua scripts)                                        | Shared state lets gateway instances scale horizontally with consistent limits.                                                                                                                         | `apps/gateway/src/services/`                    |
| **Redis down → fail open** for ordinary keys (no rate limit, no cache, breakers treated as closed)           | A cache/limits outage should not become a full API outage. `/readyz` reports `degraded` but stays 200, otherwise the load balancer would take every gateway offline.                                   | `apps/gateway/src/redis.ts`                     |
| **Redis down → fail closed (503 `budget_unavailable`) for keys with a monthly budget**                       | Budgets are hard caps; without Redis spend cannot be counted, so an outage could run up an unbounded bill.                                                                                             | `services/budget.ts`                            |
| Public sandbox fails closed (503) when Redis is down                                                         | Its per-IP quota (10/hour) cannot be enforced without Redis, and it spends real credits.                                                                                                               | `services/sandbox.ts`                           |
| Budgets reserve the worst-case cost **before** calling the provider, then settle to the actual cost          | Stops concurrent requests from jointly overspending. If a budgeted request sets no output limit, it is capped at `BUDGET_RESERVE_OUTPUT_TOKENS` (4,096) so the reservation is meaningful.              | `services/budget.ts`                            |
| Telemetry goes through a Redis Stream to a worker, falling back to direct Postgres writes if Redis fails     | Keeps the request path fast (one `XADD`) while never losing logs during a Redis outage. Inserts use `ON CONFLICT (id) DO NOTHING`, so a log that arrives both ways is stored once.                     | `services/telemetry.ts`, `apps/worker`          |
| Outage simulation header works only for `ag-test-` and sandbox keys and never trips the real circuit breaker | Lets anyone see failover without letting one client take a provider down for every tenant.                                                                                                             | `pipeline/chat.ts`                              |
| Virtual keys are stored as SHA-256 hashes; the admin key and sandbox key stay server-side                    | A database leak does not expose usable keys; the browser never sees privileged keys.                                                                                                                   | `packages/db/src/keys.ts`, dashboard API routes |
| Demo seeding is opt-in (`SEED_DEMO_DATA=true`)                                                               | Fake traffic must never mix with real statistics.                                                                                                                                                      | `packages/db/src/seed.ts`                       |

---

## 3. What has been verified, and how

| Area                                                                  | Verified by                                                                                                                            | Not verified                                                                        |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------- |
| Gateway pipeline, PII, cache, limits, budgets, failover, Redis outage | Automated integration tests against real Postgres + Redis (`pnpm test`)                                                                | —                                                                                   |
| Coverage                                                              | `pnpm test:coverage`: about 84% lines, 68% branches, 85% functions (Vitest 4 counting, stricter than earlier versions)                 | `apps/*/src/index.ts` entrypoints are excluded (covered only by the Compose checks) |
| Provider adapters (OpenAI, Anthropic, Gemini)                         | Unit tests with recorded-style responses and the offline `mock` provider                                                               | **Never run against real provider APIs or keys**                                    |
| Dashboard UI, playground, sandbox                                     | Browser tests against the Compose stack                                                                                                | Sandbox per-IP limit from more than one IP                                          |
| Latency                                                               | `pnpm benchmark` (numbers in README "Performance")                                                                                     | Production hardware / network                                                       |
| Worker throughput                                                     | `pnpm benchmark:worker`: ~11k events/s (1 worker), ~29k (4 workers)                                                                    | —                                                                                   |
| `DEPLOY.md`                                                           | Local stand-ins (`scripts/managed-sim`): TLS+password Redis without vector search, SSL-only Postgres behind PgBouncer, 21 smoke checks | **Real Upstash, Neon, Supabase, Cloud Run, App Runner and Vercel**                  |
| Terraform (AWS, GCP)                                                  | `terraform fmt` / `validate` in CI                                                                                                     | Never applied to a real account                                                     |
| Presidio name/location detection                                      | Real Presidio container                                                                                                                | Addresses like "42 MG Road" are missed                                              |

---

## 4. Known limitations

- **Semantic cache needs Redis Stack.** Upstash and plain Redis have no vector search, so the semantic tier switches itself off there (exact cache still works).
- **Abandoned budget reservations.** If a gateway process crashes mid-request, its reservation is never settled or refunded and stays counted until the monthly counter resets.
- **Budget overestimate.** Reservations price the most expensive model a request might fail over to, so a key close to its limit can be refused slightly early.
- **Regex PII detection** finds structured data (emails, phones, cards, IDs, keys). Names and places need the optional Presidio detector, which still misses some street addresses.
- **Sandbox per-IP limit** depends on the proxy-appended last value of `X-Forwarded-For` (or `SANDBOX_CLIENT_IP_HEADER`); a misconfigured proxy chain weakens it.

---

## 5. Open items

| Item                                              | Status / what it needs                                                                                                                                   |
| ------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Test with real OpenAI, Anthropic and Gemini keys  | Deliberately skipped so far; needs at least one real API key.                                                                                            |
| Validate `DEPLOY.md` on the real managed services | Needs Upstash Redis and Neon or Supabase connection URLs.                                                                                                |
| Reclaim abandoned budget reservations             | Would need reservation expiry or a sweeper.                                                                                                              |
| Raise coverage floor                              | Raise the thresholds in `vitest.config.ts` as coverage grows.                                                                                            |
| Dependency advisories                             | `pnpm audit` shows one low-severity esbuild advisory inside `tsup` (affects esbuild's dev server, which is not used). Rerun `pnpm audit` before go-live. |

---

## 6. Project history

| PR                                                              | What it added                                                                                            |
| --------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| [#1](https://github.com/sagarrajkule/aegis-ai-gateway/pull/1)   | Initial gateway, worker, dashboard, Terraform, CI                                                        |
| [#2](https://github.com/sagarrajkule/aegis-ai-gateway/pull/2)   | Mermaid architecture diagram in the README                                                               |
| [#3](https://github.com/sagarrajkule/aegis-ai-gateway/pull/3)   | Redis fail-open, public sandbox, outage simulation, demo seeder, benchmark, `DEPLOY.md`                  |
| [#4](https://github.com/sagarrajkule/aegis-ai-gateway/pull/4)   | Project guide                                                                                            |
| [#5](https://github.com/sagarrajkule/aegis-ai-gateway/pull/5)   | Budgeted keys fail closed while Redis is down                                                            |
| [#7](https://github.com/sagarrajkule/aegis-ai-gateway/pull/7)   | Telemetry written straight to Postgres during Redis outages                                              |
| [#8](https://github.com/sagarrajkule/aegis-ai-gateway/pull/8)   | Budget reservations before provider calls                                                                |
| [#9](https://github.com/sagarrajkule/aegis-ai-gateway/pull/9)   | Worker throughput benchmark (and a batch-size fix it uncovered)                                          |
| [#10](https://github.com/sagarrajkule/aegis-ai-gateway/pull/10) | Optional Presidio name/location detection                                                                |
| [#11](https://github.com/sagarrajkule/aegis-ai-gateway/pull/11) | Local managed-service simulation and `DEPLOY.md` fixes                                                   |
| [#12](https://github.com/sagarrajkule/aegis-ai-gateway/pull/12) | Coverage tooling, CI floor and new unit/integration tests                                                |
| [#13](https://github.com/sagarrajkule/aegis-ai-gateway/pull/13) | Docs refresh: test map and undocumented settings                                                         |
| [#14](https://github.com/sagarrajkule/aegis-ai-gateway/pull/14) | Maintainer notes and slide overview                                                                      |
| [#15](https://github.com/sagarrajkule/aegis-ai-gateway/pull/15) | Removed the unused `TRUST_PROXY` setting                                                                 |
| [#16](https://github.com/sagarrajkule/aegis-ai-gateway/pull/16) | Go-live guide                                                                                            |
| [#17](https://github.com/sagarrajkule/aegis-ai-gateway/pull/17) | `.env.example` made safe for Docker Compose, with a regression test                                      |
| [#18](https://github.com/sagarrajkule/aegis-ai-gateway/pull/18) | Step-by-step local development guide                                                                     |
| [#19](https://github.com/sagarrajkule/aegis-ai-gateway/pull/19) | Final scan: dependency security upgrades (zod 4, @hono/node-server 2, Vitest 4, PostCSS) and doc refresh |

---

## 7. Keeping the docs current

When a PR changes behaviour, update in the same PR:

- **New setting:** `config.ts` → `.env.example` (commented default) → PROJECT_GUIDE "Configuration" (and README if it is important).
- **New test file:** PROJECT_GUIDE "Test map".
- **New decision or limitation:** sections 2 and 4 of this file.
- **New account, secret or deployment setting:** GO_LIVE.md sections 3–5.
- **Behaviour on failure:** README "Resilience" and PROJECT_GUIDE "Resilience" and "Troubleshooting".
- **Merged PR:** add a row to section 6.
