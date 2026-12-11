/**
 * jawn on Experiential's ClickHouse (the Helicone infrastructure move).
 *
 * With CLICKHOUSE_BACKEND=experiential, jawn reads Experiential's ClickHouse
 * through its Helicone compatibility database (default `helicone_compat`):
 * views named and shaped like Helicone's tables (request_response_rmt,
 * cache_metrics, organization_properties, hidden_property_keys, tags,
 * organization_ptb_spend_mv, rate_limit_log(_v2)), built from Experiential's
 * request store. Unset (the default), jawn talks to Helicone's own ClickHouse
 * exactly as before, which is the rollback.
 *
 * Isolation on that side is a row policy per base table, bound to the
 * organization named in the setting SQL_helicone_organization_id. So every
 * query jawn sends carries the organization of the request it serves: the
 * auth middleware opens a scope for the authenticated organization
 * (runWithClickhouseOrg), and the client reads it (clickhouseOrgSettings). A
 * query outside any scope fails here, before it is sent, and would fail on
 * the server too: there is no cross-organization read in this mode.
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

/**
 * The per-query settings that bind a query to its organization: the row
 * policy's setting, and the quota key that counts it against the
 * organization's own budget.
 */
export function clickhouseOrgSettings(
  orgId: string | undefined = currentClickhouseOrg(),
): Record<string, string> {
  if (!orgId) {
    throw new MissingClickhouseOrgError();
  }
  return { SQL_helicone_organization_id: orgId, quota_key: orgId };
}

/**
 * The request header that names the organization again. The row policies on
 * Experiential's side require it to equal SQL_helicone_organization_id: a
 * query can set a setting (SETTINGS ...), never its request's headers, so a
 * query naming another organization reads nothing.
 */
export const CLICKHOUSE_ORG_HEADER = "X-Helicone-Organization-Id";

/** The headers that bind one query to its organization (see CLICKHOUSE_ORG_HEADER). */
export function clickhouseOrgHeaders(
  orgId: string | undefined = currentClickhouseOrg(),
): Record<string, string> {
  if (!orgId) {
    throw new MissingClickhouseOrgError();
  }
  return { [CLICKHOUSE_ORG_HEADER]: orgId };
}

export type RequestAnnotation = {
  request_id: string;
  kind: "property" | "score";
  key: string;
  value: string;
};

// What a ClickHouse error may not show a customer on this deployment: the row
// policies' expression (its settings, header function and our source label),
// our database names and any URL (verify-2b N6).
const INTERNAL_ERROR_TEXT =
  /SQL_|getSetting|getClientHTTPHeader|explabs|helicone_compat|https?:\/\/|row polic|_scope\b/i;

/**
 * An HQL error as a customer sees it with CLICKHOUSE_BACKEND=experiential:
 * ClickHouse's own message up to its context (the "while executing" and
 * "in scope" parts quote the analysed query, row policy included), plus the
 * error name. A message that still names something internal is replaced by a
 * generic one; the name stays, so the customer still knows what kind of
 * failure it was.
 */
export function publicHqlError(message: string): string {
  const name = message.match(/\(([A-Z][A-Z0-9_]+)\)(?:\s*\(version [^)]*\))?\s*$/)?.[1];
  let text = message
    .split(/:\s*while executing|\.?\s*in scope\b|\s*\(version \d/i)[0]
    .replace(/\s*\(([A-Z][A-Z0-9_]+)\)\s*$/, "")
    .trim();
  if (text === "" || INTERNAL_ERROR_TEXT.test(text)) {
    text = "Error executing query";
  }
  return name && !text.includes(`(${name})`) ? `${text} (${name})` : text;
}

/**
 * Helicone's own column metadata for request_response_rmt (its clickhouse/migrations:
 * DEFAULT, CODEC and TTL clauses), which a view cannot carry. The HQL schema panel
 * (GET /v1/helicone-sql/schema) shows them on this backend as Helicone's table does
 * (verify-2b section 3); names and types already come from the view.
 */
export type ColumnMetadata = {
  default_type?: string;
  default_expression?: string;
  codec_expression?: string;
  ttl_expression?: string;
  comment?: string;
};

export const HELICONE_RMT_COLUMN_METADATA: Record<string, ColumnMetadata> = {
  completion_audio_tokens: { default_type: "DEFAULT", default_expression: "0" },
  request_referrer: { default_type: "DEFAULT", default_expression: "''" },
  is_passthrough_billing: { default_type: "DEFAULT", default_expression: "false" },
  prompt_cache_write_tokens: { default_type: "DEFAULT", default_expression: "0" },
  prompt_cache_read_tokens: { default_type: "DEFAULT", default_expression: "0" },
  prompt_audio_tokens: { default_type: "DEFAULT", default_expression: "0" },
  model: { codec_expression: "ZSTD(1)" },
  ai_gateway_body_mapping: { default_type: "DEFAULT", default_expression: "''" },
  gateway_endpoint_version: { default_type: "DEFAULT", default_expression: "''" },
  user_id: { codec_expression: "ZSTD(1)" },
  provider: { codec_expression: "ZSTD(1)" },
  cache_enabled: { default_type: "DEFAULT", default_expression: "false" },
  properties: { codec_expression: "ZSTD(1)" },
  scores: { codec_expression: "ZSTD(1)" },
  request_body: { default_type: "DEFAULT", default_expression: "''", ttl_expression: "toDateTime(request_created_at) + toIntervalMonth(3)" },
  response_body: { default_type: "DEFAULT", default_expression: "''", ttl_expression: "toDateTime(request_created_at) + toIntervalMonth(3)" },
  cost: { default_type: "DEFAULT", default_expression: "0" },
  prompt_id: { default_type: "DEFAULT", default_expression: "''" },
  prompt_version: { default_type: "DEFAULT", default_expression: "''" },
  assets: { codec_expression: "ZSTD(1)" },
  updated_at: { default_type: "DEFAULT", default_expression: "now()" },
  storage_location: { default_type: "DEFAULT", default_expression: "'s3'" },
  size_bytes: { default_type: "DEFAULT", default_expression: "0" },
  reasoning_tokens: { default_type: "DEFAULT", default_expression: "0" },
};

/** A DESCRIBE row of a compat view with Helicone's metadata for that column. */
export function withHeliconeColumnMetadata<T extends { name: string } & ColumnMetadata>(
  table: string,
  column: T
): T {
  if (table !== "request_response_rmt") {
    return column;
  }
  const meta = HELICONE_RMT_COLUMN_METADATA[column.name];
  return meta ? { ...column, ...meta } : column;
}
