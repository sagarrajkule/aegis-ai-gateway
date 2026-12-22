# Managed-service simulation

Runs the [`DEPLOY.md`](../../DEPLOY.md) setup locally with stand-ins for the managed services, so it can be checked without cloud accounts.

| Stand-in      | Imitates         | How                                                                  |
| ------------- | ---------------- | -------------------------------------------------------------------- |
| `upstash`     | Upstash Redis    | Redis 7 over TLS only, password, no modules (no `FT.*`), no eviction |
| `neon`        | Neon / Supabase  | Postgres 16 accepting only SSL + SCRAM logins                        |
| `pooler`      | Supavisor (6543) | PgBouncer in transaction mode over SSL                               |
| `fake-openai` | OpenAI           | Echoes the last message and logs what it received                    |

The gateway runs twice: `gateway` (direct Postgres, runs migrations) on port 18080 and `gateway-pooled` (via the pooler, `RUN_MIGRATIONS=false`) on 18082. The worker and dashboard (13000) use the direct URL.

```bash
docker compose build gateway worker dashboard   # from the repo root; tags aegis-*:local
cd scripts/managed-sim
./gen-certs.sh            # throwaway CA + server certificate in certs/
docker compose up -d
./smoke.sh                # readiness, metrics auth, PII, cache, pooler, dashboard, sandbox, Redis outage
docker compose down -v
```

The certificates are self-signed, so the services trust them through `NODE_EXTRA_CA_CERTS`, the same setting Supabase's CA needs. This does not test the real services' quotas, connection limits or latency.
