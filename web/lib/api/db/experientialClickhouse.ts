/**
 * The dashboard's own ClickHouse reads on Experiential's ClickHouse.
 *
 * Some dashboard pages (Cache, rate limits, error codes, feedback, property
 * metrics, ...) query ClickHouse from web/ server code, not through jawn. With
 * CLICKHOUSE_BACKEND=experiential they read Experiential's Helicone
 * compatibility database (CLICKHOUSE_COMPAT_DATABASE, default
 * `helicone_compat`), whose row policies return one organization's rows: the
 * one named in SQL_helicone_organization_id. withAuth opens a scope for the
 * signed-in organization (runWithClickhouseOrg) and dbQueryClickhouse sends it
 * with every query. A query outside any scope fails before it is sent.
 * Unset (the default), web reads Helicone's ClickHouse as before.
 *
 * jawn has the same module (valhalla/jawn/src/lib/db/experientialClickhouse.ts).
 */
import { AsyncLocalStorage } from "async_hooks";

export type ClickhouseBackend = "helicone" | "experiential";

export function clickhouseBackend(
  env: NodeJS.ProcessEnv = process.env,
): ClickhouseBackend {
  const value = env.CLICKHOUSE_BACKEND ?? "helicone";
  if (value !== "helicone" && value !== "experiential") {
    throw new Error(`Unknown CLICKHOUSE_BACKEND: ${value}`);
  }
  return value;
}

export function isExperientialClickhouse(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return clickhouseBackend(env) === "experiential";
}

export function compatDatabase(env: NodeJS.ProcessEnv = process.env): string {
  const name = env.CLICKHOUSE_COMPAT_DATABASE ?? "helicone_compat";
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw new Error("Invalid CLICKHOUSE_COMPAT_DATABASE");
  }
  return name;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const orgScope = new AsyncLocalStorage<string>();

/** Run `fn` with every ClickHouse query inside it scoped to `orgId`. */
export function runWithClickhouseOrg<T>(orgId: string, fn: () => T): T {
  if (!UUID_PATTERN.test(orgId)) {
    throw new Error("A ClickHouse organization scope must be a UUID");
  }
  return orgScope.run(orgId.toLowerCase(), fn);
}

export function currentClickhouseOrg(): string | undefined {
  return orgScope.getStore();
}

export class MissingClickhouseOrgError extends Error {
  constructor() {
    super(
      "This query has no organization scope; cross-organization reads are not served on this deployment",
    );
    this.name = "MissingClickhouseOrgError";
  }
}

/** The settings that bind one query to its organization (row policy, quota). */
export function clickhouseOrgSettings(
  orgId: string | undefined = currentClickhouseOrg(),
): Record<string, string> {
  if (!orgId) {
    throw new MissingClickhouseOrgError();
  }
  return { SQL_helicone_organization_id: orgId, quota_key: orgId };
}
