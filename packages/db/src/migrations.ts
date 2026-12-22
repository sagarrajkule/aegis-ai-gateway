export interface Migration {
  id: string;
  sql: string;
}

/** Append-only. Never edit a migration that has shipped; add a new one. */
export const MIGRATIONS: Migration[] = [
  {
    id: "0001_init",
    sql: /* sql */ `
      CREATE TABLE virtual_keys (
        id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
        name               text NOT NULL,
        tenant             text NOT NULL DEFAULT 'default',
        key_prefix         text NOT NULL,
        key_hash           text NOT NULL UNIQUE,
        status             text NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'revoked')),
        rpm_limit          integer CHECK (rpm_limit IS NULL OR rpm_limit > 0),
        tpm_limit          integer CHECK (tpm_limit IS NULL OR tpm_limit > 0),
        monthly_budget_usd numeric(12, 4) CHECK (monthly_budget_usd IS NULL OR monthly_budget_usd >= 0),
        allowed_models     text[] NOT NULL DEFAULT '{}',
        routing_policy     text,
        pii_mode           text,
        metadata           jsonb NOT NULL DEFAULT '{}'::jsonb,
        expires_at         timestamptz,
        last_used_at       timestamptz,
        created_at         timestamptz NOT NULL DEFAULT now(),
        updated_at         timestamptz NOT NULL DEFAULT now(),
        revoked_at         timestamptz
      );
      CREATE INDEX virtual_keys_tenant_idx ON virtual_keys (tenant);

      CREATE TABLE request_logs (
        id                  uuid PRIMARY KEY,
        created_at          timestamptz NOT NULL,
        key_id              uuid,
        tenant              text,
        endpoint            text NOT NULL,
        requested_model     text NOT NULL,
        routed_model        text,
        provider            text,
        routing_policy      text,
        complexity          real,
        stream              boolean NOT NULL DEFAULT false,
        status              text NOT NULL,
        http_status         smallint NOT NULL,
        error_code          text,
        cache_status        text NOT NULL,
        latency_ms          integer NOT NULL,
        upstream_latency_ms integer,
        ttfb_ms             integer,
        overhead_ms         real,
        prompt_tokens       integer NOT NULL DEFAULT 0,
        completion_tokens   integer NOT NULL DEFAULT 0,
        cost_usd            numeric(16, 8) NOT NULL DEFAULT 0,
        cost_saved_usd      numeric(16, 8) NOT NULL DEFAULT 0,
        pii_mode            text,
        pii_count           integer NOT NULL DEFAULT 0,
        pii_types           jsonb NOT NULL DEFAULT '{}'::jsonb,
        failovers           smallint NOT NULL DEFAULT 0,
        attempts            jsonb NOT NULL DEFAULT '[]'::jsonb
      );
      CREATE INDEX request_logs_created_at_idx ON request_logs (created_at DESC);
      CREATE INDEX request_logs_key_created_idx ON request_logs (key_id, created_at DESC);
    `,
  },
];
