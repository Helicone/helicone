/**
 * jawn on Experiential's Postgres (the Helicone infrastructure move).
 *
 * With POSTGRES_BACKEND=experiential, jawn's SQL login is a member of
 * `helicone_compat_app` with `search_path = helicone`: every unqualified table
 * name resolves to a view in Experiential's `helicone` compatibility schema,
 * named and shaped like Helicone's `public` table, over Experiential's native
 * tables. Unset (the default), jawn talks to Helicone's own Postgres exactly
 * as before, which is the rollback.
 *
 * The few things that differ (Experiential's docs/helicone-native-postgres.md,
 * "Interface for the Helicone app PR"):
 *   - accounts are read from `helicone.users`, never `auth.users`;
 *   - terms acceptance is written through GoTrue's admin API (Helicone's
 *     GoTrue keeps owning accounts until the dashboard retires);
 *   - `helicone_settings` upserts call `helicone.set_system_setting`;
 *   - `prompt_input_keys` is derived from the template, never inserted;
 *   - prompt-2025 versions carry their body in `prompt_body`;
 *   - proxy keys are hashed and verified in the app (no pgsodium);
 *   - `stripe.*` was archived, not moved: staff pages read no payments;
 *   - LISTEN runs on a session-mode connection (DATABASE_LISTEN_URL).
 *
 * With POSTGRES_BACKEND=pooler the mode is not fixed: it is read live from the
 * switch pooler (`poolerModeReader`), and every statement whose SQL depends on
 * the mode is built from the mode handed to it by `dbExecuteInMode` /
 * `runInMode` (lib/shared/db/dbExecute.ts), which guard it inside its own
 * transaction. The SQL helpers below therefore take the mode as an argument.
 */

import { AsyncLocalStorage } from "async_hooks";
import {
  PoolerModeReader,
  PostgresMode,
  httpStateReader,
} from "../../../../../packages/common/postgres/poolerMode";

export type { PostgresMode } from "../../../../../packages/common/postgres/poolerMode";

/**
 * `helicone` (default) and `experiential` fix the mode for the process;
 * `pooler` reads it live from the switch pooler's `/state`
 * (packages/common/postgres/poolerMode.ts).
 */
export type PostgresBackend = PostgresMode | "pooler";

export function postgresBackend(
  env: NodeJS.ProcessEnv = process.env
): PostgresBackend {
  const value = env.POSTGRES_BACKEND ?? "helicone";
  if (value !== "helicone" && value !== "experiential" && value !== "pooler") {
    throw new Error(`Unknown POSTGRES_BACKEND: ${value}`);
  }
  return value;
}

export function isPoolerPostgres(env: NodeJS.ProcessEnv = process.env): boolean {
  return postgresBackend(env) === "pooler";
}

const DEFAULT_POOLER_STATE_URL = "http://helicone-sql-pooler:8080/state";

let reader: PoolerModeReader | null = null;
const epochListeners: Array<(epoch: number) => void> = [];

/** The process's pooler reader (created and started on first use in pooler mode). */
export function poolerModeReader(env: NodeJS.ProcessEnv = process.env): PoolerModeReader {
  if (reader === null) {
    const token = env.POSTGRES_POOLER_READ_TOKEN;
    reader = new PoolerModeReader({
      readState: httpStateReader(
        env.POSTGRES_POOLER_STATE_URL ?? DEFAULT_POOLER_STATE_URL,
        500,
        token ? { Authorization: `Bearer ${token}` } : {}
      ),
      intervalMs: 250,
      onEpochChange: (state) => {
        for (const listener of epochListeners) {
          listener(state.epoch);
        }
      },
    });
    reader.start();
  }
  return reader;
}

/** Test seam: replaces the process's reader. */
export function setPoolerModeReaderForTests(next: PoolerModeReader | null): void {
  reader?.stop();
  reader = next;
}

/** Called after every repoint the reader observes (the listener re-sends keys). */
export function onPoolerEpochChange(listener: (epoch: number) => void): void {
  epochListeners.push(listener);
}

type ModeScope = { mode: PostgresMode };
const modeScope = new AsyncLocalStorage<ModeScope>();

/** Runs `fn` with every mode read inside it answering `mode`. */
export function runWithPostgresMode<T>(mode: PostgresMode, fn: () => T): T {
  return modeScope.run({ mode }, fn);
}

/**
 * The mode a statement is built for: the enclosing mode scope (a
 * mode-dependent transaction or statement), else the configured mode, else the
 * pooler's last known mode. Throws while the pooler's mode is unknown.
 */
export function currentPostgresMode(env: NodeJS.ProcessEnv = process.env): PostgresMode {
  const scoped = modeScope.getStore();
  if (scoped) {
    return scoped.mode;
  }
  const backend = postgresBackend(env);
  if (backend !== "pooler") {
    return backend;
  }
  return poolerModeReader(env).requireMode();
}

export function isExperientialPostgres(
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return currentPostgresMode(env) === "experiential";
}

/** The accounts relation: Helicone's `auth.users`, or the compat `helicone.users`. */
export function authUsersTable(
  mode: PostgresMode
): "auth.users" | "helicone.users" {
  return mode === "experiential" ? "helicone.users" : "auth.users";
}

/**
 * The connection jawn LISTENs on. On Experiential's Postgres the SQL pool may
 * be a transaction pooler, which drops LISTEN, so the listener needs its own
 * session-mode URL; on Helicone's Postgres it is the pool, as before.
 */
export function listenDatabaseUrl(
  env: NodeJS.ProcessEnv = process.env
): string | undefined {
  const backend = postgresBackend(env);
  if (backend === "helicone") {
    return undefined;
  }
  const url = env.DATABASE_LISTEN_URL;
  if (!url) {
    throw new Error(
      `POSTGRES_BACKEND=${backend} needs DATABASE_LISTEN_URL (a session-mode connection for LISTEN)`
    );
  }
  return url;
}

/**
 * Configuration that cannot work on Experiential's Postgres, refused at boot.
 * Better Auth keeps its tables (`public.user`, sessions) in Helicone's own
 * database, which the compatibility schema does not carry.
 */
export function experientialPostgresConfigErrors(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  const backend = postgresBackend(env);
  if (backend === "helicone") {
    return [];
  }
  const errors: string[] = [];
  if (env.NEXT_PUBLIC_BETTER_AUTH === "true") {
    errors.push(
      `POSTGRES_BACKEND=${backend} cannot run with NEXT_PUBLIC_BETTER_AUTH=true: Better Auth's tables are not in the compatibility schema`
    );
  }
  if (!env.DATABASE_LISTEN_URL) {
    errors.push(
      `POSTGRES_BACKEND=${backend} needs DATABASE_LISTEN_URL (a session-mode connection for LISTEN)`
    );
  }
  if (backend === "pooler" && !env.POSTGRES_POOLER_READ_TOKEN) {
    errors.push(
      "POSTGRES_BACKEND=pooler needs POSTGRES_POOLER_READ_TOKEN (the pooler's /state read token)"
    );
  }
  return errors;
}

/**
 * The Stripe payment totals of the staff wallet pages. Helicone's Postgres
 * joins the stripe-sync-engine tables; Experiential's has none (archived, not
 * moved), so the totals read zero and the join is dropped.
 */
export function stripePaymentsSql(
  mode: PostgresMode,
  productIdParam: string
): {
  columns: string;
  join: string;
} {
  if (mode === "experiential") {
    return {
      columns: `0::bigint as total_amount_received,
          0::bigint as payments_count,
          null::bigint as last_payment_date`,
      join: "",
    };
  }
  return {
    columns: `COALESCE(SUM(stripe.payment_intents.amount_received), 0) as total_amount_received,
          COALESCE(COUNT(stripe.payment_intents.id), 0) as payments_count,
          MAX(stripe.payment_intents.created) as last_payment_date`,
    join: `LEFT JOIN stripe.payment_intents ON
          organization.stripe_customer_id = stripe.payment_intents.customer
          AND stripe.payment_intents.metadata->>'productId' = ${productIdParam}
          AND stripe.payment_intents.status = 'succeeded'`,
  };
}

/**
 * Upsert of one `helicone_settings` row, parameters `$1` (name) and `$2` (the
 * settings as JSON text). The compat view writes through an INSTEAD OF
 * trigger, where `ON CONFLICT (name)` cannot work, so Experiential's Postgres
 * takes the change through its setter.
 */
export function upsertSystemSettingSql(mode: PostgresMode): string {
  if (mode === "experiential") {
    return "SELECT helicone.set_system_setting($1, $2::jsonb)";
  }
  return `INSERT INTO helicone_settings (name, settings) VALUES ($1, $2)
      ON CONFLICT (name) DO UPDATE SET settings = $2`;
}

/**
 * A prompt-2025 version insert also writes the body it stores in S3, as the
 * compat view's extra `prompt_body` column: Experiential's prompt registry
 * serves versions from the database. On Helicone's Postgres these add nothing.
 */
export function promptBodyColumn(mode: PostgresMode): string {
  return mode === "experiential" ? ",\n        prompt_body" : "";
}

/** The placeholder for promptBodyColumn's value, parameter `$<index>`. */
export function promptBodyValue(mode: PostgresMode, index: number): string {
  return mode === "experiential" ? `, $${index}::jsonb` : "";
}

/** The parameter for promptBodyColumn's value (the body as JSON text). */
export function promptBodyParams(mode: PostgresMode, promptBody: unknown): string[] {
  return mode === "experiential" ? [JSON.stringify(promptBody)] : [];
}
