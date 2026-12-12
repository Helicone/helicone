/**
 * web on Experiential's Postgres (the Helicone infrastructure move).
 *
 * With POSTGRES_BACKEND=experiential, web's direct `pg` login is a member of
 * `helicone_compat_app` with `search_path = helicone`, so unqualified table
 * names resolve to Experiential's `helicone` compatibility views (jawn's
 * lib/db/experientialPostgres.ts states the contract). Unset (the default),
 * web talks to Helicone's own Postgres exactly as before.
 *
 * With POSTGRES_BACKEND=pooler the mode is read live from the switch pooler's
 * `/state` (packages/common/postgres/poolerMode.ts), and every statement whose
 * SQL depends on it is built through `dbExecuteInMode` (dbExecute.ts), which
 * guards it inside its own transaction and rebuilds it after a switch.
 */
import {
  PoolerModeReader,
  PostgresMode,
  httpStateReader,
} from "@helicone-package/common/postgres/poolerMode";

export type { PostgresMode } from "@helicone-package/common/postgres/poolerMode";

export type PostgresBackend = PostgresMode | "pooler";

export function postgresBackend(
  env: NodeJS.ProcessEnv = process.env,
): PostgresBackend {
  const value = env.POSTGRES_BACKEND ?? "helicone";
  if (value !== "helicone" && value !== "experiential" && value !== "pooler") {
    throw new Error(`Unknown POSTGRES_BACKEND: ${value}`);
  }
  return value;
}

export function isPoolerPostgres(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return postgresBackend(env) === "pooler";
}

const DEFAULT_POOLER_STATE_URL = "http://helicone-sql-pooler:8080/state";
let reader: PoolerModeReader | null = null;

/** The process's pooler reader (created and started on first use). */
export function poolerModeReader(
  env: NodeJS.ProcessEnv = process.env,
): PoolerModeReader {
  if (reader === null) {
    const token = env.POSTGRES_POOLER_READ_TOKEN;
    reader = new PoolerModeReader({
      readState: httpStateReader(
        env.POSTGRES_POOLER_STATE_URL ?? DEFAULT_POOLER_STATE_URL,
        500,
        token ? { Authorization: `Bearer ${token}` } : {},
      ),
      intervalMs: 250,
    });
    reader.start();
  }
  return reader;
}

/** Test seam: replaces the process's reader. */
export function setPoolerModeReaderForTests(
  next: PoolerModeReader | null,
): void {
  reader?.stop();
  reader = next;
}

/**
 * The configured mode, or the pooler's last known one. Throws while the
 * pooler's mode is unknown (never guesses).
 */
export function currentPostgresMode(
  env: NodeJS.ProcessEnv = process.env,
): PostgresMode {
  const backend = postgresBackend(env);
  if (backend !== "pooler") {
    return backend;
  }
  return poolerModeReader(env).requireMode();
}

export function isExperientialPostgres(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return currentPostgresMode(env) === "experiential";
}

/** The accounts relation: Helicone's `auth.users`, or the compat `helicone.users`. */
export function authUsersTable(
  mode: PostgresMode,
): "auth.users" | "helicone.users" {
  return mode === "experiential" ? "helicone.users" : "auth.users";
}

/**
 * web opens a new connection per query (Helicone's own pattern). Through a
 * session-mode pooler (Supavisor on :5432) each one holds a pooler slot for its
 * life, so a burst exhausts the login's session pool (FATAL XX000). On
 * Experiential's Postgres web's DATABASE_URL must be a transaction-mode pooler
 * (the switch pooler's `helicone` alias, or Supavisor :6543). Helicone's own
 * deployment (POSTGRES_BACKEND unset or helicone) is not checked.
 */
export function sessionModeDsnError(
  url: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): string | null {
  if (postgresBackend(env) === "helicone" || !url) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (
    parsed.hostname.endsWith(".pooler.supabase.com") &&
    (parsed.port === "5432" || parsed.port === "")
  ) {
    return "DATABASE_URL is Supavisor session mode (:5432); web needs a transaction-mode pooler (:6543 or helicone-sql-pooler)";
  }
  return null;
}
