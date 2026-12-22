# Local Development Guide

Step-by-step setup for working on AegisAI Gateway on your own machine. Every command is meant to be copied and run exactly as written, in order, from a terminal. No provider API keys are needed: with none set, the gateway answers with a built-in mock model.

This guide runs the three apps (gateway, worker, dashboard) as Node processes with live reload, and only Postgres and Redis in Docker. If you only want to try the project without changing code, the README [Quick start](../README.md#quick-start-docker-compose) (everything in Docker) is simpler.

---

## 1. Install the prerequisites (once per machine)

| Tool                          | Version | Why                                    |
| ----------------------------- | ------- | -------------------------------------- |
| Git                           | any     | Clone the repository                   |
| Node.js                       | 22      | Runs the gateway, worker and dashboard |
| pnpm                          | 9       | Workspace package manager              |
| Docker with Docker Compose v2 | any     | Runs Postgres 16 and Redis Stack       |

**Operating system:** macOS or Linux. On Windows, use [WSL 2](https://learn.microsoft.com/windows/wsl/install) (Ubuntu) and run every command inside the WSL terminal, with Docker Desktop's WSL integration turned on.

**Docker:** install [Docker Desktop](https://www.docker.com/products/docker-desktop/) (macOS/Windows) or [Docker Engine](https://docs.docker.com/engine/install/) (Linux) and make sure it is running.

**Node.js 22** with [nvm](https://github.com/nvm-sh/nvm#installing-and-updating) (skip if `node -v` already prints `v22.x`):

```bash
curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.40.1/install.sh | bash
```

Close and reopen the terminal, then:

```bash
nvm install 22
```

**pnpm 9** through Corepack, which ships with Node:

```bash
corepack enable
```

If `corepack enable` fails with a permission error, run `sudo corepack enable` instead. The exact pnpm version (9.15.0) is pinned in `package.json` and downloaded on first use; answer `Y` if Corepack asks to download it.

### Check

```bash
git --version
node -v                 # v22.x
docker compose version  # v2.x or later
docker info > /dev/null && echo "Docker is running"
```

---

## 2. First-time setup

```bash
git clone https://github.com/sagarrajkule/aegis-ai-gateway.git
cd aegis-ai-gateway
node -v                 # v22.x
pnpm -v                 # 9.15.0
pnpm install
cp .env.example .env
docker compose up -d --wait postgres redis
pnpm migrate
```

What each step does:

- `pnpm install` installs dependencies for every app and package in the workspace.
- `cp .env.example .env` creates your local settings. The defaults work as they are; you do not need to edit anything.
- `docker compose up -d --wait postgres redis` starts only the two data stores, bound to `127.0.0.1:5432` and `127.0.0.1:6379`, and waits until both report healthy (`--wait`); without it, `pnpm migrate` can run before Postgres accepts connections and fail. Data persists in Docker volumes between restarts.
- `pnpm migrate` creates the database tables. Expected output ends with `Applied: 0001_init` (or `Database is up to date` on later runs).

> **Ports must be free.** Postgres uses 5432, Redis 6379, the gateway 8080, the worker 8081 and the dashboard 3000. If you previously started the full Docker stack from the README Quick start, stop it first with `docker compose down`. If another Postgres or Redis is already running on your machine, stop it.

---

## 3. Start the apps

```bash
pnpm dev
```

This runs all three apps in one terminal. Leave it running; press `Ctrl+C` to stop them. Startup takes about 10–20 seconds. You are ready when the log shows `AegisAI gateway listening` and the dashboard's `Ready`.

| App       | URL                                                                        | Code             |
| --------- | -------------------------------------------------------------------------- | ---------------- |
| Gateway   | <http://localhost:8080> (OpenAI base URL `http://localhost:8080/v1`)       | `apps/gateway`   |
| Worker    | <http://localhost:8081/healthz> (health only; it moves logs into Postgres) | `apps/worker`    |
| Dashboard | <http://localhost:3000>, password `change-me`                              | `apps/dashboard` |

---

## 4. Check that it works

Open a **second terminal** in the same folder and run:

```bash
curl -s http://localhost:8080/readyz
```

Expected: `{"status":"ready","checks":{"redis":"ok","postgres":"ok"},"providers":["mock"]}`

Send a chat request with the development key that the gateway creates on startup:

```bash
curl -i http://localhost:8080/v1/chat/completions \
  -H "Authorization: Bearer ag-test-DevBootstrapKey00000000000000000" \
  -H "Content-Type: application/json" \
  -d '{"model":"auto","messages":[{"role":"user","content":"My email is jane@acme.com. Reply with it."}]}'
```

Expected: `HTTP/1.1 200 OK`, the header `x-aegis-pii-redacted: 1` (the email was replaced before reaching the model and restored in the reply) and `x-aegis-cache: miss`. Run the same command again and the header becomes `x-aegis-cache: hit-exact`.

Then open <http://localhost:3000>, log in with `change-me`, and look at the Overview, Request logs and Playground pages.

**Optional, demo data:** to fill the dashboard charts with 7 days of realistic traffic, run:

```bash
pnpm seed
```

It is safe to run more than once. The data belongs to a separate `demo` tenant.

---

## 5. Day-to-day workflow

### Make a change

Edit any file under `apps/` or `packages/` while `pnpm dev` is running. The gateway and worker restart automatically (the log shows `[tsx] change in ... Restarting...`), and the dashboard hot-reloads in the browser. Changes in `packages/core` or `packages/db` restart the gateway and worker too, because the apps import those packages' TypeScript source directly. No build step is needed in development.

**Exception:** changes to `.env` are read only at startup. After editing `.env`, stop `pnpm dev` with `Ctrl+C` and start it again.

### Before you commit

Run these in the second terminal. `pnpm dev` can keep running; the tests use the same Postgres and Redis.

```bash
pnpm typecheck
pnpm lint
pnpm format:check     # if it fails, run: pnpm format
pnpm test
```

All four must pass. If one test fails only while `pnpm dev` is running, run `pnpm test` again; this happened once in ten runs during validation, and CI runs the tests without the dev processes. CI runs the same checks and also `pnpm test:coverage`, which fails if coverage drops below the floor in `vitest.config.ts`. To run one test file while working on it:

```bash
pnpm vitest run apps/gateway/test/gateway.test.ts
```

Where to add tests and how the code is organised: [PROJECT_GUIDE.md](PROJECT_GUIDE.md) sections 3, 14 and 16.

### Adding a setting

Add it to the app's `config.ts` schema, to `.env.example` (comments on their own line, never after a value, because Docker Compose would read the comment as the value), and to [PROJECT_GUIDE.md](PROJECT_GUIDE.md) section 12. `apps/gateway/test/env-example.test.ts` checks that `.env.example` stays valid.

### Changing the database schema

Append a new entry with the next id (for example `0002_add_column`) to the `MIGRATIONS` array in `packages/db/src/migrations.ts`. Never edit an entry that has already been applied. Then run `pnpm migrate`. The gateway also applies pending migrations on startup.

### Stop and start again

```bash
# Stop: Ctrl+C in the pnpm dev terminal, then
docker compose stop postgres redis

# Start again later (data is kept)
docker compose up -d --wait postgres redis
pnpm dev
```

After `git pull`, run `pnpm install` and `pnpm migrate` before `pnpm dev`, in case dependencies or the schema changed.

### Reset to an empty database

```bash
docker compose down -v           # deletes the Postgres and Redis data volumes
docker compose up -d --wait postgres redis
pnpm migrate
```

---

## 6. Optional extras

### Use a real model provider

Add one or more keys to `.env`, then restart `pnpm dev`:

```dotenv
OPENAI_API_KEY=sk-...
ANTHROPIC_API_KEY=sk-ant-...
GEMINI_API_KEY=...
```

Requests are then billed by the provider. Once a real key is set, the mock provider turns off unless you also set `ENABLE_MOCK_PROVIDER=true`. Never commit `.env`; it is already in `.gitignore`.

### Detect names and locations (Presidio)

```bash
docker compose --profile ner up -d presidio     # first pull is large; ready after about a minute
```

Set `PII_NER_URL=http://localhost:5002` in `.env` and restart `pnpm dev`. Remove the value to go back to regex-only detection.

### Run the full stack in Docker instead

Stop `pnpm dev`, then follow the README [Quick start](../README.md#quick-start-docker-compose). Both setups use the same ports and the same `.env`, so run only one at a time.

---

## 7. Troubleshooting

| Symptom                                                   | Fix                                                                                                                                                                                                                                                  |
| --------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `node -v` is not v22                                      | Run `nvm install 22` (or `nvm use 22` if already installed).                                                                                                                                                                                         |
| `pnpm: command not found`                                 | Run `corepack enable` (or `sudo corepack enable`), then open a new terminal.                                                                                                                                                                         |
| `Cannot connect to the Docker daemon`                     | Start Docker Desktop / the Docker service, then retry.                                                                                                                                                                                               |
| `port is already allocated` or `EADDRINUSE`               | Something else uses 5432, 6379, 8080, 8081 or 3000: often the Docker quick-start stack (`docker compose down`) or an earlier `pnpm dev` left running after its terminal was closed. `lsof -i :8080` shows the process ID; stop it with `kill <PID>`. |
| `pnpm migrate` fails with `ECONNREFUSED`                  | Postgres is not running: `docker compose up -d --wait postgres redis`, then retry.                                                                                                                                                                   |
| Gateway exits with `Invalid configuration: ...`           | A value in `.env` is wrong; the message names it. If unsure, `cp .env.example .env` again.                                                                                                                                                           |
| `/readyz` shows `"redis":"down"` or `"status":"degraded"` | Redis is not running: `docker compose up -d redis`.                                                                                                                                                                                                  |
| Request returns 401                                       | Check the `Authorization: Bearer ag-test-DevBootstrapKey00000000000000000` header, and that `BOOTSTRAP_VIRTUAL_KEY` in `.env` is set.                                                                                                                |
| Dashboard login fails                                     | The password is `DASHBOARD_PASSWORD` in `.env` (`change-me` by default). Restart `pnpm dev` after changing it.                                                                                                                                       |
| Dashboard charts are empty                                | Send a few requests or run `pnpm seed`; the worker must be running (it is part of `pnpm dev`).                                                                                                                                                       |
| Tests fail with connection errors                         | Postgres and Redis must be running: `docker compose up -d --wait postgres redis`, then `pnpm migrate`.                                                                                                                                               |

More symptoms and their causes: [PROJECT_GUIDE.md section 17](PROJECT_GUIDE.md#17-troubleshooting).
