# AegisAI Gateway — Go-Live Guide

What you need to take AegisAI from "works on my machine" to a public, production service: the remaining gaps, the accounts to open, which files and settings to fill in once you have them, and where every configuration value and secret should live.

[DEPLOY.md](../DEPLOY.md) has the command-by-command instructions for the managed-services path. This guide is the plan around it.

---

## 1. Choose a hosting path

| Path                                                | Runs on                                                                                                                              | Effort                                              | Best for                                          |
| --------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------- | ------------------------------------------------- |
| **A. Managed services** ([DEPLOY.md](../DEPLOY.md)) | Gateway and worker on Google Cloud Run (or gateway on AWS App Runner), dashboard on Vercel, Upstash Redis, Neon or Supabase Postgres | Lowest; mostly web consoles plus a few CLI commands | A first launch, a demo, low to medium traffic     |
| **B. Terraform on AWS** (`infra/terraform/aws`)     | ECS Fargate behind an ALB, RDS Postgres 16, MemoryDB (Redis 7.1 with vector search), Secrets Manager                                 | Medium; one `terraform apply`                       | Private networking, everything in one AWS account |
| **C. Terraform on GCP** (`infra/terraform/gcp`)     | Cloud Run in a VPC, Cloud SQL Postgres 16, Memorystore (Redis 7.2), Secret Manager                                                   | Medium; one `terraform apply`                       | Private networking, everything in one GCP project |

Differences that matter:

- **Semantic cache:** Upstash (path A) has no vector search, so only the exact cache works there. Paths B and C use MemoryDB and Memorystore, which offer vector search, but the semantic cache has only been tested on Redis Stack; if the gateway logs `semantic cache disabled` at startup, set `SEMANTIC_CACHE_ENABLED=false`.
- **Long streams:** App Runner cuts requests at 120 s. Cloud Run (path A or C) and ECS (path B) allow long streamed answers.
- **Cost floor:** paths B and C run managed databases and caches around the clock; path A can start on free or low-cost tiers.

---

## 2. What is still pending before a public launch

| #   | Item                                          | Why it matters                                                                                                                                                               | How to close it                                                                                                                                               |
| --- | --------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | **Test with real provider keys**              | All end-to-end testing used the built-in mock provider.                                                                                                                      | With real keys in a local `.env`, run the smoke test from DEPLOY.md step 8 against each provider you enable. Try streaming and a tool call too.               |
| 2   | **Run on the real managed services** (path A) | DEPLOY.md was only checked against local look-alikes (`scripts/managed-sim`).                                                                                                | Follow DEPLOY.md once on the real accounts; check plan limits on Redis commands and Postgres connections.                                                     |
| 3   | **Publish container images**                  | CI builds images but does not push them anywhere. The Terraform default `image_repository` (`ghcr.io/sagarrajkule/aegis-ai-gateway`) is empty until you push to it.          | Push images yourself (section 4.3) or add a release workflow that pushes on tags.                                                                             |
| 4   | **Terraform remote state** (paths B, C)       | State holds generated passwords and your provider keys in plain text. The backend block is commented out.                                                                    | Create a private, encrypted bucket and uncomment the backend (section 4.2).                                                                                   |
| 5   | **Domain and HTTPS**                          | The AWS load balancer serves plain HTTP without a certificate.                                                                                                               | Path B: request an ACM certificate and set `certificate_arn` and `gateway_hostname`. Paths A and C get HTTPS URLs automatically; a custom domain is optional. |
| 6   | **Settings Terraform does not wire up**       | Terraform sets only the core variables. `CORS_ORIGINS`, `METRICS_TOKEN`, `SANDBOX_VIRTUAL_KEY`, `SEMANTIC_CACHE_*`, `PII_NER_*` and other tuning settings use code defaults. | Add them to the service definitions (section 5.4) before launch if you need them. At minimum restrict `CORS_ORIGINS`.                                         |
| 7   | **Monitoring and alerts**                     | Nothing pages you today.                                                                                                                                                     | Alert on `/readyz` returning `degraded`, gateway 5xx rate, the worker being down, and provider spend (set spend limits in each provider console).             |
| 8   | **Backups**                                   | Request logs and virtual keys live only in Postgres.                                                                                                                         | Enable automated backups / point-in-time recovery on the database. Redis holds only rebuildable state (cache, counters, the telemetry queue).                 |
| 9   | **Public sandbox decision**                   | It spends your provider credits on anonymous visitors.                                                                                                                       | Leave `SANDBOX_VIRTUAL_KEY` unset to disable it, or set it with a small `SANDBOX_MONTHLY_BUDGET_USD`.                                                         |
| 10  | **Privacy and terms**                         | You process user prompts and redact personal data.                                                                                                                           | Publish a privacy notice and review each provider's data-retention settings. This is not a code change.                                                       |

---

## 3. Accounts you need

| Account                                                              | Needed for                                                       | Path                               | What you take from it                                                                                   |
| -------------------------------------------------------------------- | ---------------------------------------------------------------- | ---------------------------------- | ------------------------------------------------------------------------------------------------------- |
| **GitHub** (have it)                                                 | Code, CI; optionally GHCR for images                             | All                                | Optional: a token with `write:packages` to push images to GHCR                                          |
| **OpenAI** and/or **Anthropic** and/or **Google AI Studio (Gemini)** | Actual model calls; at least one                                 | All                                | `OPENAI_API_KEY`, `ANTHROPIC_API_KEY`, `GEMINI_API_KEY`. Also set a monthly spend limit in each console |
| **Google Cloud** (billing enabled)                                   | Cloud Run, Artifact Registry, Secret Manager (A); everything (C) | A, C                               | Project ID, region                                                                                      |
| **AWS** (billing enabled)                                            | App Runner or ECS, ECR, Secrets Manager, ACM                     | A (App Runner option), B           | Account ID, region, an ACM certificate ARN                                                              |
| **Upstash**                                                          | Redis                                                            | A                                  | `rediss://default:PASSWORD@HOST.upstash.io:6379`                                                        |
| **Neon** or **Supabase**                                             | Postgres 16                                                      | A                                  | Direct connection URL with `sslmode=require` (Supabase: also its CA certificate)                        |
| **Vercel**                                                           | Dashboard hosting                                                | A                                  | Project linked to the repo, root directory `apps/dashboard`                                             |
| **Domain registrar / DNS**                                           | Custom hostnames                                                 | Optional (required for HTTPS on B) | DNS records for e.g. `ai.example.com` and `dashboard.example.com`                                       |
| **Password manager**                                                 | Keeping generated secrets                                        | All                                | Store `ADMIN_API_KEY`, `DASHBOARD_PASSWORD`, `DASHBOARD_SESSION_SECRET`, `SANDBOX_VIRTUAL_KEY`          |

Optional later: an error/uptime monitor (for example Grafana Cloud scraping `/metrics`, or an uptime checker on `/readyz`), and a host for a Presidio analyzer if you want name and place detection (`PII_NER_URL`).

---

## 4. What to update once you have the accounts

No application code needs to change. You fill in configuration in the places below.

### 4.1 Files in this repository

| File                                                                                                      | Change                                                                                                                           | Committed?                           |
| --------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------ |
| `.env` (copy of `.env.example`)                                                                           | Real provider keys for local testing (pending item 1)                                                                            | **No**, ignored by git               |
| `infra/terraform/aws/terraform.tfvars` or `infra/terraform/gcp/terraform.tfvars` (copy of the `.example`) | Region, project, image repository and tag, certificate, dashboard password, provider keys                                        | **No**, `*.tfvars` is ignored by git |
| `infra/terraform/aws/versions.tf` or `infra/terraform/gcp/main.tf`                                        | Uncomment the `backend` block and set your state bucket                                                                          | Yes                                  |
| `infra/terraform/aws/variables.tf`                                                                        | Change the default `image_repository` if you don't use `ghcr.io/sagarrajkule/aegis-ai-gateway` (or set it in `terraform.tfvars`) | Yes, if changed                      |
| `infra/terraform/aws/ecs.tf` / `infra/terraform/gcp/main.tf`                                              | Add extra environment variables and secrets (section 5.4)                                                                        | Yes                                  |
| `.github/workflows/`                                                                                      | Optional: a release workflow that pushes images on a tag (pending item 3)                                                        | Yes                                  |

### 4.2 Terraform state backend (paths B and C)

```hcl
# infra/terraform/aws/versions.tf, inside terraform { }
backend "s3" { bucket = "my-tf-state" key = "aegis/terraform.tfstate" region = "us-east-1" }

# infra/terraform/gcp/main.tf, inside terraform { }
backend "gcs" { bucket = "my-tf-state" prefix = "aegis" }
```

Create the bucket first, with versioning and encryption on and access limited to the people who run Terraform.

### 4.3 Images

Terraform expects `<image_repository>/gateway`, `/worker` and `/dashboard` tagged with `image_tag`. DEPLOY.md (path A) uses `aegis-gateway` and `aegis-worker` names instead, because Vercel builds the dashboard there.

```bash
REG=ghcr.io/sagarrajkule/aegis-ai-gateway   # or your Artifact Registry / ECR prefix
TAG=0.1.0
for svc in gateway worker dashboard; do
  docker buildx build --platform linux/amd64 -f docker/$svc.Dockerfile -t $REG/$svc:$TAG --push .
done
```

Use a version tag rather than `latest`, so a rollback is just applying the previous tag.

### 4.4 Values per account → where they go

| Value                      | Path A (managed)                                | Path B (AWS Terraform)                                     | Path C (GCP Terraform)                                    |
| -------------------------- | ----------------------------------------------- | ---------------------------------------------------------- | --------------------------------------------------------- |
| Provider API keys          | Cloud Run / App Runner secrets                  | `provider_secrets` in `terraform.tfvars` → Secrets Manager | `provider_secrets` in `terraform.tfvars` → Secret Manager |
| `DATABASE_URL`             | Neon/Supabase URL → secret                      | Generated by Terraform (RDS)                               | Generated by Terraform (Cloud SQL)                        |
| `REDIS_URL`                | Upstash URL → secret                            | Generated by Terraform (MemoryDB)                          | Generated by Terraform (Memorystore)                      |
| `ADMIN_API_KEY`            | You generate → secret on gateway **and** Vercel | Generated by Terraform                                     | Generated by Terraform                                    |
| `DASHBOARD_PASSWORD`       | You generate → Vercel                           | `dashboard_password` in `terraform.tfvars`                 | `dashboard_password` in `terraform.tfvars`                |
| `DASHBOARD_SESSION_SECRET` | You generate → Vercel                           | Generated by Terraform                                     | Generated by Terraform                                    |
| `GATEWAY_URL` (dashboard)  | Gateway URL → Vercel                            | Set by Terraform                                           | Set by Terraform                                          |
| Certificate                | Automatic                                       | `certificate_arn` + `gateway_hostname`                     | Automatic (`*.run.app`)                                   |

To read a generated value after `terraform apply` (for example the admin key, to create the first virtual key):

```bash
# AWS: one JSON secret holds all runtime secrets
aws secretsmanager get-secret-value --secret-id aegis/app --query SecretString --output text | jq -r .ADMIN_API_KEY
# GCP: one secret per value
gcloud secrets versions access latest --secret=aegis-admin-api-key
```

### 4.5 Launch order

1. Generate secrets (DEPLOY.md step 1) and save them in the password manager.
2. Close pending item 1 locally: real keys in `.env`, `docker compose up --build -d`, smoke test.
3. Create the accounts for your path.
4. **Path A:** follow DEPLOY.md steps 2–8.
   **Paths B/C:** configure the backend, push images, then:
   ```bash
   cd infra/terraform/aws    # or gcp
   cp terraform.tfvars.example terraform.tfvars   # fill in
   terraform init && terraform plan && terraform apply
   terraform output
   ```
   On AWS, point DNS for `gateway_hostname` and `dashboard.<domain>` at the `load_balancer_dns` output.
5. Create real virtual keys (dashboard → Keys, or `POST /admin/keys`) with budgets and rate limits.
6. Run the smoke test (DEPLOY.md step 8) and check the dashboard shows the requests.
7. Work through the DEPLOY.md production checklist and pending items 6–10 above.

---

## 5. Configuration and secrets: where they live and how they are read

### 5.1 How the code reads configuration

All three apps read **only environment variables**. None of them calls a secret-manager API or reads a config file in production.

| App               | Where it reads                                              | When            | On a bad value                                                                   |
| ----------------- | ----------------------------------------------------------- | --------------- | -------------------------------------------------------------------------------- |
| Gateway           | `apps/gateway/src/config.ts` — one zod schema with defaults | Once at startup | Exits with `Invalid configuration:` and the list of problems                     |
| Worker            | `apps/worker/src/config.ts` — zod schema                    | Once at startup | Exits with an error                                                              |
| Dashboard         | `process.env` in `apps/dashboard/src/lib/*` and API routes  | On each request | That request fails (for example a short `DASHBOARD_SESSION_SECRET` breaks login) |
| Migrations / seed | `DATABASE_URL` in `packages/db/src/cli.ts`, `seed-cli.ts`   | When run        | Exits with an error                                                              |

How environment variables get there:

- **Local development:** the repo-root `.env`. The gateway, worker, `pnpm migrate` and `pnpm seed` load it with `tsx --env-file-if-exists=../../.env`; the dashboard loads it in `apps/dashboard/next.config.mjs`. Docker Compose passes it to the gateway and worker with `env_file`, and gives the dashboard development defaults in `docker-compose.yml`. Real environment variables always win over `.env`.
- **Production:** no `.env` file exists in the images. The platform injects the values: ECS task `secrets` (`valueFrom` Secrets Manager), Cloud Run `secret_key_ref` (Secret Manager), App Runner runtime environment secrets, and Vercel environment variables.

This keeps the code identical everywhere: moving a value between a plain variable and a secret store needs no code change.

### 5.2 Secret or plain setting?

| Kind                 | Variables                                                                                                                                                                          | Where it belongs in production                                                                                                       |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------ |
| **Secrets**          | `DATABASE_URL`, `REDIS_URL` (both contain passwords), `ADMIN_API_KEY`, provider API keys, `DASHBOARD_PASSWORD`, `DASHBOARD_SESSION_SECRET`, `SANDBOX_VIRTUAL_KEY`, `METRICS_TOKEN` | A secret store: AWS Secrets Manager, GCP Secret Manager, or Vercel encrypted environment variables. Never in git, images or logs     |
| **Plain settings**   | Everything else: `NODE_ENV`, `PORT`, `CORS_ORIGINS`, cache, routing, PII, circuit-breaker, sandbox-limit and worker settings                                                       | Service environment variables, defined in Terraform (`ecs.tf` / `main.tf`) or the service configuration, so they are reviewed in PRs |
| **Development only** | `BOOTSTRAP_VIRTUAL_KEY`, `ENABLE_MOCK_PROVIDER`, `SEED_DEMO_DATA`, `DASHBOARD_INSECURE_COOKIES`                                                                                    | Leave unset in production                                                                                                            |

The full list of settings with defaults is in `.env.example` and the project guide's [Configuration section](PROJECT_GUIDE.md#12-configuration).

### 5.3 Values that must match across services

| Value                       | Must be identical on                                   |
| --------------------------- | ------------------------------------------------------ |
| `ADMIN_API_KEY`             | Gateway and dashboard                                  |
| `SANDBOX_VIRTUAL_KEY`       | Gateway and dashboard (only if the sandbox is enabled) |
| `DATABASE_URL`, `REDIS_URL` | Gateway and worker                                     |
| `GATEWAY_URL`               | Dashboard; must be the gateway's public URL            |

### 5.4 Adding a setting to a Terraform deployment

Plain value, AWS (`infra/terraform/aws/ecs.tf`, in `local.services.gateway.env`):

```hcl
env = [
  { name = "PORT", value = "8080" },
  { name = "CORS_ORIGINS", value = "https://app.example.com" },
]
```

Plain value, GCP (`infra/terraform/gcp/main.tf`, in `local.run.gateway.env`):

```hcl
env = { NODE_ENV = "production", REDIS_URL = local.redis_url, CORS_ORIGINS = "https://app.example.com" }
```

Secret value (for example `METRICS_TOKEN`): the simplest route is to pass it through `provider_secrets` in `terraform.tfvars`, which both modules already store in the secret manager and expose to the gateway:

```hcl
provider_secrets = {
  OPENAI_API_KEY = "sk-..."
  METRICS_TOKEN  = "a-long-random-token"
}
```

For a secret the dashboard also needs (such as `SANDBOX_VIRTUAL_KEY`), add it to the secret values and to the dashboard's `secrets` list in the same file, following how `ADMIN_API_KEY` is wired.

### 5.5 Adding a brand-new setting to the code

1. Add it to the zod schema in `apps/gateway/src/config.ts` (or `apps/worker/src/config.ts`) with a safe default.
2. Add a commented line to `.env.example`.
3. Add it to the project guide's Configuration table.
4. If production needs a non-default value, add it to Terraform (section 5.4) or the DEPLOY.md variable tables.

### 5.6 Rotating a secret

| Secret                     | Steps                                                                                                                                                                           |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Provider key               | Create the new key in the provider console, store it as a new secret version, redeploy (ECS: force a new deployment; Cloud Run: deploy a new revision), then revoke the old key |
| `ADMIN_API_KEY`            | Update it on the gateway and dashboard together, then redeploy both                                                                                                             |
| `DASHBOARD_SESSION_SECRET` | Update and redeploy the dashboard; everyone is signed out                                                                                                                       |
| `DASHBOARD_PASSWORD`       | Update and redeploy the dashboard                                                                                                                                               |
| Database / Redis password  | Change it in the provider, update `DATABASE_URL` / `REDIS_URL`, redeploy gateway and worker                                                                                     |
| Virtual keys               | Create a new key in the dashboard, move clients over, revoke the old key (takes effect immediately)                                                                             |

Services read secrets only at startup, so a new secret version takes effect after a redeploy or restart.

### 5.7 Rules of thumb

- Never commit `.env` or `terraform.tfvars`; `.gitignore` already excludes them. Commit only the `.example` files.
- Terraform state contains secrets. Keep it in a private, encrypted remote backend.
- Give each environment (staging, production) its own secrets, database and Redis.
- Generate secrets with `openssl rand -hex 32` and keep a copy in a password manager.
