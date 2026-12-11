/**
 * The worker on Experiential's ClickHouse (the Helicone infrastructure move).
 *
 * With CLICKHOUSE_BACKEND=experiential, ClickhouseClientWrapper reads
 * Experiential's ClickHouse through its Helicone compatibility database
 * (CLICKHOUSE_COMPAT_DATABASE, default `helicone_compat`), where views named
 * like Helicone's tables (request_response_rmt, ...) are built from
 * Experiential's request store. Unset (the default), the worker talks to
 * Helicone's own ClickHouse exactly as before, which is the rollback.
 *
 * Isolation there is a row policy bound to the organization named by the
 * setting SQL_helicone_organization_id AND by the request header
 * X-Helicone-Organization-Id; one query reads one organization. A query
 * without an organization fails here, before it is sent.
 *
 * These helpers duplicate jawn's (valhalla/jawn/src/lib/db/
 * experientialClickhouse.ts: clickhouseBackend, compatDatabase,
 * clickhouseOrgSettings, clickhouseOrgHeaders, CLICKHOUSE_ORG_HEADER); the
 * worker has no import path into valhalla. Keep the two in step.
 */

export type ClickhouseBackend = "helicone" | "experiential";

/** The backend named by CLICKHOUSE_BACKEND (jawn: clickhouseBackend). */
export function clickhouseBackend(
  value: string | undefined
): ClickhouseBackend {
  const backend = value ?? "helicone";
  if (backend !== "helicone" && backend !== "experiential") {
    throw new Error(`Unknown CLICKHOUSE_BACKEND: ${backend}`);
  }
  return backend;
}

/** The compatibility database (jawn: compatDatabase). */
export function compatDatabase(value: string | undefined): string {
  const name = value ?? "helicone_compat";
  if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(name)) {
    throw new Error("Invalid CLICKHOUSE_COMPAT_DATABASE");
  }
  return name;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class MissingClickhouseOrgError extends Error {
  constructor() {
    super(
      "This query has no organization scope; cross-organization reads are not served on this deployment"
    );
    this.name = "MissingClickhouseOrgError";
  }
}

/** The organization a query is bound to, lower case; throws without a UUID. */
export function clickhouseOrg(orgId: string | undefined | null): string {
  if (!orgId) {
    throw new MissingClickhouseOrgError();
  }
  if (!UUID_PATTERN.test(orgId)) {
    throw new Error("A ClickHouse organization scope must be a UUID");
  }
  return orgId.toLowerCase();
}

/**
 * The per-query settings that bind a query to its organization: the row
 * policy's setting, and the quota key (jawn: clickhouseOrgSettings).
 */
export function clickhouseOrgSettings(orgId: string): Record<string, string> {
  const org = clickhouseOrg(orgId);
  return { SQL_helicone_organization_id: org, quota_key: org };
}

/**
 * The request header that names the organization again; the row policies
 * require it to equal SQL_helicone_organization_id (jawn:
 * CLICKHOUSE_ORG_HEADER).
 */
export const CLICKHOUSE_ORG_HEADER = "X-Helicone-Organization-Id";

/** jawn: clickhouseOrgHeaders. */
export function clickhouseOrgHeaders(orgId: string): Record<string, string> {
  return { [CLICKHOUSE_ORG_HEADER]: clickhouseOrg(orgId) };
}
