/**
 * web on Experiential's Postgres (the Helicone infrastructure move).
 *
 * With POSTGRES_BACKEND=experiential, web's direct `pg` login is a member of
 * `helicone_compat_app` with `search_path = helicone`, so unqualified table
 * names resolve to Experiential's `helicone` compatibility views (jawn's
 * lib/db/experientialPostgres.ts states the contract). Unset (the default),
 * web talks to Helicone's own Postgres exactly as before.
 */

export type PostgresBackend = "helicone" | "experiential";

export function postgresBackend(
  env: NodeJS.ProcessEnv = process.env,
): PostgresBackend {
  const value = env.POSTGRES_BACKEND ?? "helicone";
  if (value !== "helicone" && value !== "experiential") {
    throw new Error(`Unknown POSTGRES_BACKEND: ${value}`);
  }
  return value;
}

export function isExperientialPostgres(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return postgresBackend(env) === "experiential";
}

/** The accounts relation: Helicone's `auth.users`, or the compat `helicone.users`. */
export function authUsersTable(
  env: NodeJS.ProcessEnv = process.env,
): "auth.users" | "helicone.users" {
  return isExperientialPostgres(env) ? "helicone.users" : "auth.users";
}
