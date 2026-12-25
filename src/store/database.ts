import { PGlite } from "@electric-sql/pglite";
import pg from "pg";

/** One statement at a time is enough here: every rule that has to hold under concurrency is a single statement. */
export interface Database {
  // biome-ignore lint/suspicious/noExplicitAny: rows are typed where they are read
  query<Row = any>(sql: string, params?: unknown[]): Promise<Row[]>;
  close(): Promise<void>;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS actions (
  id text PRIMARY KEY,
  person text NOT NULL,
  tool text NOT NULL,
  arguments_digest text NOT NULL,
  params jsonb NOT NULL,
  summary jsonb NOT NULL,
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'executing', 'done', 'rejected', 'failed')),
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL,
  decided_at timestamptz,
  decided_via text CHECK (decided_via IN ('client form', 'approval page')),
  claimed_at timestamptz,
  attempts integer NOT NULL DEFAULT 0,
  result jsonb,
  failure text
);
CREATE INDEX IF NOT EXISTS actions_by_person ON actions (person, created_at DESC);
CREATE INDEX IF NOT EXISTS actions_unfinished ON actions (claimed_at) WHERE status = 'executing';

CREATE TABLE IF NOT EXISTS calls (
  id integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  started_at timestamptz NOT NULL DEFAULT now(),
  person text NOT NULL,
  role text NOT NULL,
  tool text NOT NULL,
  arguments jsonb NOT NULL,
  outcome text NOT NULL DEFAULT 'started',
  stopped_at text,
  reason text,
  duration_ms integer,
  action_id text,
  client text NOT NULL,
  instance text NOT NULL
);
CREATE INDEX IF NOT EXISTS calls_by_time ON calls (started_at DESC);

CREATE TABLE IF NOT EXISTS rate_limits (
  person text PRIMARY KEY,
  tokens double precision NOT NULL,
  updated_at timestamptz NOT NULL
);`;

/**
 * With a URL, PostgreSQL. Without one, PostgreSQL compiled to WebAssembly inside this process: the same SQL with
 * nothing to install, but only for one process and gone when it stops.
 */
export async function openDatabase(url?: string): Promise<Database> {
  if (!url) {
    const lite = new PGlite();
    await lite.exec(SCHEMA);
    return {
      query: async (sql, params) => (await lite.query(sql, params)).rows as never,
      close: () => lite.close(),
    };
  }
  const pool = new pg.Pool({
    connectionString: url,
    max: 10,
    connectionTimeoutMillis: 3_000,
    statement_timeout: 5_000,
  });
  // Without a listener, a dropped idle connection would end the process.
  pool.on("error", (err) => console.error("database:", err.message));
  // Two instances starting together would race on CREATE ... IF NOT EXISTS. The lock ends with the statement's transaction.
  await pool.query(`BEGIN; SELECT pg_advisory_xact_lock(827008270); ${SCHEMA} COMMIT;`);
  return { query: async (sql, params) => (await pool.query(sql, params)).rows as never, close: () => pool.end() };
}
