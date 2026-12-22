import pg from "pg";

// Return NUMERIC and BIGINT as JS numbers; values we store fit comfortably in a double.
pg.types.setTypeParser(pg.types.builtins.NUMERIC, (v) => (v === null ? null : Number(v)));
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => (v === null ? null : Number(v)));

export type Db = pg.Pool;

export function createPool(
  connectionString: string,
  opts: { max?: number; applicationName?: string } = {},
): Db {
  const pool = new pg.Pool({
    connectionString,
    max: opts.max ?? 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 5_000,
    application_name: opts.applicationName ?? "aegis",
  });
  // Prevent idle-client errors (e.g. DB restart) from crashing the process.
  pool.on("error", () => undefined);
  return pool;
}
