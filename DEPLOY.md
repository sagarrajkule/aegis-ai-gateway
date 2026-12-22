# Deploying AegisAI Gateway

This guide takes AegisAI from zero to a public URL on managed services:

| Component                    | Where                                           | Why                                                     |
| ---------------------------- | ----------------------------------------------- | ------------------------------------------------------- |
| Gateway (`gateway`)          | Google Cloud Run **or** AWS App Runner          | Autoscaling container with long-lived SSE responses     |
| Telemetry worker             | Google Cloud Run with always-on CPU (any cloud) | Must run continuously to drain the Redis stream         |
| Dashboard (`apps/dashboard`) | Vercel                                          | Next.js hosting                                         |
| Redis                        | Upstash Redis (or any Redis 7 / Redis Stack)    | Rate limits, budgets, cache, breakers, telemetry stream |
| Postgres                     | Neon or Supabase (Postgres 16)                  | Keys and request logs                                   |

For a fully private, Terraform-managed deployment (ECS Fargate or Cloud Run inside a VPC, RDS/Cloud SQL, MemoryDB/Memorystore), use `infra/terraform/aws` or `infra/terraform/gcp` instead (see the README).

> **Semantic cache needs vector search.** Upstash Redis does not support RediSearch (`FT.*`), so on Upstash the gateway logs a warning and uses exact caching only; set `SEMANTIC_CACHE_ENABLED=false` to skip the check. For semantic caching use Redis Stack / Redis Cloud, Amazon MemoryDB, or Memorystore (Redis 7.2).
>
> This guide has been run end to end against local stand-ins for these services (TLS Redis with a password and no modules, SSL-only Postgres 16, and PgBouncer in transaction mode); see [`scripts/managed-sim`](scripts/managed-sim/README.md). It has not been run against the real Upstash, Neon or Supabase, so check your plan's limits on commands and connections.

## 1. Generate secrets

```bash
openssl rand -hex 32   # ADMIN_API_KEY
openssl rand -hex 32   # DASHBOARD_SESSION_SECRET
openssl rand -hex 16   # DASHBOARD_PASSWORD (or choose your own)
# Optional public sandbox key: ag-live- followed by exactly 32 letters/digits
echo "ag-live-$(openssl rand -base64 48 | tr -dc 'A-Za-z0-9' | head -c 32)"
```

Keep these in a password manager; every service below reads them from environment variables or a secret store.

## 2. Postgres (Neon or Supabase)

1. Create a project with Postgres 16 in the region where the gateway will run.
2. Copy the **direct** (non-pooled) connection string and make sure it includes `sslmode=require`:
   - Neon: `postgres://USER:PASSWORD@ep-xxx.REGION.aws.neon.tech/neondb?sslmode=require`
   - Supabase: Project settings → Database → Connection string → URI (port `5432`, not the 6543 transaction pooler) and append `?sslmode=require`.

   The Postgres driver treats `sslmode=require` as "verify the certificate". Neon's certificates chain to public roots, so nothing more is needed. Supabase signs its certificates with its own CA: download it (Project settings → Database → SSL configuration) and set `NODE_EXTRA_CA_CERTS=/path/to/supabase-ca.crt` for `pnpm migrate`, the gateway and the worker (for example by mounting it from a secret). Without it, connections fail with `self-signed certificate in certificate chain`.

3. Apply the schema once from your machine:

   ```bash
   DATABASE_URL='postgres://…?sslmode=require' pnpm migrate
   ```

Migrations take a session-level advisory lock, so they must not run through a transaction-mode pooler (PgBouncer / Supavisor on 6543). Using the direct URL for all services is simplest; the gateway keeps at most `DATABASE_POOL_MAX` (default 10) connections per instance, so size your plan's connection limit as `instances × DATABASE_POOL_MAX + worker`. If you need more gateway instances than direct connections allow, the gateway can use the transaction-mode pooler URL at runtime as long as it has `RUN_MIGRATIONS=false`; run migrations over the direct URL.

## 3. Redis (Upstash)

1. Create a **Regional** Redis database in the same region as the gateway (global replication adds write latency).
2. Copy the TLS URL: `rediss://default:PASSWORD@HOST.upstash.io:6379`.
3. Keep eviction **off**: rate-limit, budget and stream keys must not be evicted.

The gateway applies a 200 ms deadline to every Redis call on the request path (`REDIS_COMMAND_TIMEOUT_MS`) and fails open if Redis is slow or down, except for keys with a monthly budget, which get HTTP 503 until Redis is back (see the README's Resilience section). Keep Redis in the gateway's region so this deadline is comfortable.

## 4. Build and push images

Cloud Run pulls from Artifact Registry and App Runner from Amazon ECR, so push the images there. From the repository root:

```bash
# Google Artifact Registry
REGION=asia-south1 PROJECT=my-project
gcloud artifacts repositories create aegis --repository-format=docker --location=$REGION
gcloud auth configure-docker $REGION-docker.pkg.dev
REG=$REGION-docker.pkg.dev/$PROJECT/aegis

# …or Amazon ECR
# aws ecr create-repository --repository-name aegis-gateway
# aws ecr get-login-password | docker login --username AWS --password-stdin ACCOUNT.dkr.ecr.REGION.amazonaws.com
# REG=ACCOUNT.dkr.ecr.REGION.amazonaws.com

for svc in gateway worker; do
  docker buildx build --platform linux/amd64 -f docker/$svc.Dockerfile -t $REG/aegis-$svc:v1 --push .
done
```

(The dashboard is built by Vercel in step 7.)

## 5. Gateway

### Environment variables

| Variable                                                | Value                                                                |
| ------------------------------------------------------- | -------------------------------------------------------------------- |
| `NODE_ENV`                                              | `production`                                                         |
| `DATABASE_URL`                                          | Postgres URL from step 2 (secret)                                    |
| `REDIS_URL`                                             | Upstash URL from step 3 (secret)                                     |
| `ADMIN_API_KEY`                                         | From step 1 (secret)                                                 |
| `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY` | At least one (secrets)                                               |
| `CORS_ORIGINS`                                          | Your app origins, comma-separated (default `*`)                      |
| `METRICS_TOKEN`                                         | Bearer token for `/metrics` (secret, recommended on a public URL)    |
| `SEMANTIC_CACHE_ENABLED`                                | `false` on Upstash                                                   |
| `RUN_MIGRATIONS`                                        | `true` (default) with a direct Postgres URL; `false` behind a pooler |
| `SANDBOX_VIRTUAL_KEY`                                   | Optional, from step 1 (secret); enables the public sandbox           |
| `SANDBOX_*`                                             | Optional sandbox limits (see `.env.example`)                         |

Do not set `BOOTSTRAP_VIRTUAL_KEY` or `ENABLE_MOCK_PROVIDER` in production. Create keys in the dashboard or with `POST /admin/keys`.

### Option A: Google Cloud Run

```bash
for s in database-url redis-url admin-api-key openai-api-key; do
  gcloud secrets create aegis-$s --replication-policy=automatic
done
printf '%s' 'postgres://…' | gcloud secrets versions add aegis-database-url --data-file=-
# …repeat for the other secrets

gcloud run deploy aegis-gateway \
  --image $REG/aegis-gateway:v1 --region $REGION \
  --port 8080 --cpu 1 --memory 512Mi --min-instances 1 --max-instances 20 \
  --concurrency 200 --timeout 3600 --allow-unauthenticated \
  --set-env-vars NODE_ENV=production,SEMANTIC_CACHE_ENABLED=false \
  --set-secrets DATABASE_URL=aegis-database-url:latest,REDIS_URL=aegis-redis-url:latest,ADMIN_API_KEY=aegis-admin-api-key:latest,OPENAI_API_KEY=aegis-openai-api-key:latest
```

- `--timeout 3600` keeps long SSE streams open; `--min-instances 1` avoids cold starts on the first request.
- The runtime service account needs `roles/secretmanager.secretAccessor`.
- Health: Cloud Run's default TCP startup probe works; optionally add an HTTP liveness probe on `/healthz`.

### Option B: AWS App Runner

1. Store secrets in Secrets Manager (or SSM Parameter Store).
2. Create the service (console or CLI): image `$REG/aegis-gateway:v1`, port `8080`, 1 vCPU / 2 GB, health check `HTTP /healthz`.
3. Add the environment variables above; reference the secrets as _runtime environment secrets_. The instance role needs `secretsmanager:GetSecretValue` on them.
4. App Runner's request timeout is 120 seconds, so very long streamed generations are cut off there. Use Cloud Run, or the ECS Terraform in `infra/terraform/aws`, if you need longer streams.

Verify:

```bash
curl https://GATEWAY_URL/readyz     # {"status":"ready",…}; "degraded" means Redis is unreachable
```

## 6. Telemetry worker

The worker reads the `aegis:telemetry` stream and writes request logs to Postgres. It must run continuously, which rules out request-scoped CPU (App Runner, Cloud Run's default). On Cloud Run:

```bash
gcloud run deploy aegis-worker \
  --image $REG/aegis-worker:v1 --region $REGION \
  --port 8081 --no-cpu-throttling --min-instances 1 --max-instances 1 \
  --no-allow-unauthenticated \
  --set-env-vars RUN_MIGRATIONS=false,LOG_RETENTION_DAYS=30 \
  --set-secrets DATABASE_URL=aegis-database-url:latest,REDIS_URL=aegis-redis-url:latest
```

Any always-on container host works (ECS service, Fly.io machine, a small VM). Without the worker, requests still succeed but the dashboard shows no traffic.

## 7. Dashboard on Vercel

1. Import the repository in Vercel and set **Root Directory** to `apps/dashboard`. Vercel detects Next.js and pnpm from the workspace lockfile.
2. Add environment variables (Production):

   | Variable                   | Value                                                                  |
   | -------------------------- | ---------------------------------------------------------------------- |
   | `GATEWAY_URL`              | Public gateway URL from step 5, e.g. `https://aegis-gateway-….run.app` |
   | `ADMIN_API_KEY`            | Same value as the gateway                                              |
   | `DASHBOARD_PASSWORD`       | From step 1                                                            |
   | `DASHBOARD_SESSION_SECRET` | From step 1 (32+ characters)                                           |
   | `SANDBOX_VIRTUAL_KEY`      | Same value as the gateway, only if the sandbox is enabled              |
   | `SANDBOX_CLIENT_IP_HEADER` | `x-forwarded-for` (default; Vercel sets it to the visitor's IP)        |

   Do **not** set `DASHBOARD_INSECURE_COOKIES` in production.

3. Deploy, open `https://YOUR-DASHBOARD.vercel.app/login` and sign in.

The dashboard calls `/admin/*` from the server with `ADMIN_API_KEY`; the key never reaches the browser.

## 8. Smoke test

```bash
# Create a key (or use the dashboard → Keys)
KEY=$(curl -s https://GATEWAY_URL/admin/keys -H "Authorization: Bearer $ADMIN_API_KEY" \
  -H 'content-type: application/json' -d '{"name":"smoke","rpmLimit":60}' | jq -r .secret)

curl https://GATEWAY_URL/v1/chat/completions -H "Authorization: Bearer $KEY" \
  -H 'content-type: application/json' \
  -d '{"model":"gpt-4o-mini","messages":[{"role":"user","content":"My email is jane@acme.com. Repeat it."}]}' -i
```

Expect `x-aegis-pii-redacted: 1`, the original email in the reply, and the request on the dashboard's Logs page within a few seconds. If the sandbox is enabled, open `/sandbox` and try **Simulate Provider Outage (503)** to see the failover.

## 9. Production checklist

- Rotate `ADMIN_API_KEY`, `DASHBOARD_PASSWORD` and the session secret from their development defaults.
- Restrict `CORS_ORIGINS` and set `METRICS_TOKEN`.
- Give the sandbox key a small `SANDBOX_MONTHLY_BUDGET_USD`, and set spend alerts with each provider.
- Keep Postgres backups and point-in-time recovery enabled (Neon and Supabase include them on paid plans).
- Scale gateway instances horizontally; rate limits, budgets, caches and circuit breakers are shared through Redis.
