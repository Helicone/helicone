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

interface OrgScope {
  orgId: string;
  /** Read through the relay (a canary org on Helicone's web; lib/api/db/orgCutovers.ts). */
  relayed: boolean;
}

const orgScope = new AsyncLocalStorage<OrgScope>();

/**
 * Run `fn` with every ClickHouse query inside it scoped to `orgId`; with
 * `relayed`, those queries go to Experiential's ClickHouse through the relay.
 */
export function runWithClickhouseOrg<T>(
  orgId: string,
  fn: () => T,
  relayed = false,
): T {
  if (!UUID_PATTERN.test(orgId)) {
    throw new Error("A ClickHouse organization scope must be a UUID");
  }
  return orgScope.run({ orgId: orgId.toLowerCase(), relayed }, fn);
}

export function currentClickhouseOrg(): string | undefined {
  return orgScope.getStore()?.orgId;
}

/** Whether this request's ClickHouse reads go through the relay. */
export function currentClickhouseRelayed(): boolean {
  return orgScope.getStore()?.relayed === true;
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

/**
 * The request header that names the organization again. Experiential's row
 * policies require it to equal SQL_helicone_organization_id: a query can set a
 * setting (SETTINGS ...), never its request's headers.
 */
export const CLICKHOUSE_ORG_HEADER = "X-Helicone-Organization-Id";

/**
 * Bind a client made for ONE query to its organization's header.
 *
 * web's @clickhouse/client (0.0.x) takes no per-query or configured headers,
 * so the header goes on the connection's own header map; dbQueryClickhouse
 * creates one client per query, so it never outlives the scope. Fails loudly
 * if the client's shape ever changes, never sends a query without it.
 */
export function bindClickhouseOrgHeader<C>(
  client: C,
  orgId: string | undefined = currentClickhouseOrg(),
): C {
  if (!orgId) {
    throw new MissingClickhouseOrgError();
  }
  const connection = (client as { connection?: { headers?: unknown } })
    .connection;
  const headers = connection?.headers;
  if (headers === null || typeof headers !== "object") {
    throw new Error(
      "The ClickHouse client has no header map to bind the organization to",
    );
  }
  (headers as Record<string, string>)[CLICKHOUSE_ORG_HEADER] = orgId;
  return client;
}
