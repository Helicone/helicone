import {
  ClickHouseClient,
  createClient,
  ClickHouseSettings,
} from "@clickhouse/client";
import { ZodType } from "zod";
import { validateRowsWithSchema } from "./validation";
import { Result } from "../../packages/common/result";
import { TestClickhouseClientWrapper } from "./test/TestClickhouseWrapper";
import { SecretManager } from "@helicone-package/secrets/SecretManager";
import {
  clickhouseBackend,
  clickhouseOrgHeaders,
  clickhouseOrgSettings,
  ClickhouseBackend,
  compatDatabase,
  RequestAnnotation,
} from "./experientialClickhouse";

// On Experiential's ClickHouse (CLICKHOUSE_BACKEND=experiential) these tables
// are written by Experiential's own pipeline or not kept at all, so jawn's REST
// API never writes them there: the request store and its side tables come from
// Experiential's ingest, and the legacy property tables have no reader.
const EXPERIENTIAL_SKIPPED_INSERTS = new Set<string>([
  "property_with_response_v1",
  "properties_v3",
  "jawn_http_logs",
]);
const EXPERIENTIAL_REFUSED_INSERTS = new Set<string>([
  "request_response_rmt",
  "cache_metrics",
  "rate_limit_log_v2",
]);
// A hide or restore is one event row there; hidden_property_keys reads the newest.
const EXPERIENTIAL_RENAMED_INSERTS: Record<string, string> = {
  hidden_property_keys: "hidden_property_key_events",
};

interface ClickhouseEnv {
  CLICKHOUSE_HOST: string;
  CLICKHOUSE_USER: string;
  CLICKHOUSE_PASSWORD: string;
  CLICKHOUSE_HQL_USER: string;
  CLICKHOUSE_HQL_PASSWORD: string;
}

export class ClickhouseClientWrapper {
  private clickHouseClient: ClickHouseClient;
  private clickHouseHqlClient: ClickHouseClient;
  private backend: ClickhouseBackend;

  constructor(env: ClickhouseEnv, backend: ClickhouseBackend = clickhouseBackend()) {
    this.backend = backend;
    // Experiential: the compatibility database holds every object jawn names.
    const database =
      backend === "experiential" ? { database: compatDatabase() } : {};
    // Ensure the host contains the full URL with protocol
    // Default to https in production, http in development
    const defaultProtocol =
      process.env.NODE_ENV === "production" ? "https" : "http";
    const clickhouseHost = env.CLICKHOUSE_HOST.startsWith("http")
      ? env.CLICKHOUSE_HOST
      : `${defaultProtocol}://${env.CLICKHOUSE_HOST}`;

    this.clickHouseClient = createClient({
      host: clickhouseHost,
      username: env.CLICKHOUSE_USER,
      password: env.CLICKHOUSE_PASSWORD,
      ...database,
    });

    this.clickHouseHqlClient = createClient({
      host: clickhouseHost,
      username: env.CLICKHOUSE_HQL_USER,
      password: env.CLICKHOUSE_HQL_PASSWORD,
      ...database,
    });
  }

  /**
   * Properties and scores added to a request after the fact, on Experiential's
   * ClickHouse: one row per change into request_annotations, the newest of
   * which request_response_rmt shows. Bound to the scope's organization by the
   * table's constraint.
   */
  async insertRequestAnnotations(
    rows: RequestAnnotation[]
  ): Promise<Result<string, string>> {
    if (this.backend !== "experiential") {
      return { data: null, error: "Request annotations need CLICKHOUSE_BACKEND=experiential" };
    }
    try {
      const settings = clickhouseOrgSettings();
      const organization_id = settings.SQL_helicone_organization_id;
      const queryResult = await this.clickHouseClient.insert({
        table: "request_annotations",
        values: rows.map((row) => ({ ...row, organization_id })),
        format: "JSONEachRow",
        http_headers: clickhouseOrgHeaders(organization_id),
        // Synchronous: the table's constraint checks the organization header
        // (Experiential ClickHouse 0097), and an async insert's flush has none.
        clickhouse_settings: {
          async_insert: 0,
          wait_end_of_query: 1,
          ...settings,
        } as ClickHouseSettings,
      });
      return { data: queryResult.query_id, error: null };
    } catch (err) {
      console.error("insertRequestAnnotations error", err);
      return { data: null, error: err instanceof Error ? err.message : String(err) };
    }
  }

  async dbInsertClickhouse<T extends keyof ClickhouseDB["Tables"]>(
    table: T,
    values: ClickhouseDB["Tables"][T][]
  ): Promise<Result<string, string>> {
    let target: string = table;
    let scope: Record<string, string> = {};
    let headers: Record<string, string> | undefined;
    if (this.backend === "experiential") {
      if (EXPERIENTIAL_SKIPPED_INSERTS.has(table)) {
        return { data: "skipped", error: null };
      }
      if (EXPERIENTIAL_REFUSED_INSERTS.has(table)) {
        return {
          data: null,
          error: `${table} is written by Experiential's ingest, not by jawn`,
        };
      }
      target = EXPERIENTIAL_RENAMED_INSERTS[table] ?? table;
    }
    try {
      if (this.backend === "experiential") {
        scope = clickhouseOrgSettings();
        headers = clickhouseOrgHeaders();
      }
      const queryResult = await this.clickHouseClient.insert({
        table: target,
        values: values,
        format: "JSONEachRow",
        http_headers: headers,
        // Recommended for cluster usage to avoid situations
        // where a query processing error occurred after the response code
        // and HTTP headers were sent to the client.
        // See https://clickhouse.com/docs/en/interfaces/http/#response-buffering
        // On Experiential's ClickHouse the three tables jawn writes check the
        // organization header (0097), which an async insert's flush does not
        // carry: those writes are synchronous (they are few and small).
        clickhouse_settings: {
          async_insert: this.backend === "experiential" ? 0 : 1,
          wait_end_of_query: 1,
          ...scope,
        } as ClickHouseSettings,
      });
      return { data: queryResult.query_id, error: null };
    } catch (err) {
      console.error("dbInsertClickhouseError", err);
      return {
        data: null,
        error: err instanceof Error ? err.message : JSON.stringify(err),
      };
    }
  }

  async dbQuery<T>(
    query: string,
    parameters: (number | string | boolean | Date)[],
    schema?: ZodType<T>
  ): Promise<Result<T[], string>> {
    try {
      const query_params = paramsToValues(parameters);

      const queryResult = await this.clickHouseClient.query({
        query,
        query_params,
        format: "JSONEachRow",
        // Experiential's row policies also read the organization from this
        // header, which no query text can change.
        http_headers:
          this.backend === "experiential" ? clickhouseOrgHeaders() : undefined,
        // Recommended for cluster usage to avoid situations
        // where a query processing error occurred after the response code
        // and HTTP headers were sent to the client.
        // See https://clickhouse.com/docs/en/interfaces/http/#response-buffering
        clickhouse_settings:
          this.backend === "experiential"
            ? // The login's profile caps time and memory there (4 GiB, 60 s);
              // the query names only its organization.
              ({ wait_end_of_query: 1, ...clickhouseOrgSettings() } as ClickHouseSettings)
            : {
                wait_end_of_query: 1,
                // Safety limits to prevent runaway queries on large organizations
                max_execution_time: 60, // 60 second timeout (generous for complex queries)
                max_memory_usage: "10000000000", // 10GB memory limit
              },
      });
      const raw = (await queryResult.json()) as unknown;
      const validated = validateRowsWithSchema<T>(raw, schema);
      if (!validated.ok) {
        return { data: null, error: validated.error };
      }
      return { data: validated.data, error: null };
    } catch (err) {
      console.error("Error executing Clickhouse query: ", query);
      console.error(err);
      // Extract error message properly - Error objects don't stringify well
      const errorMessage = err instanceof Error ? err.message : String(err);
      return {
        data: null,
        error: errorMessage,
      };
    }
  }

  /**
   * A query over every organization's rows (the public provider-status and
   * model-comparison pages). With CLICKHOUSE_BACKEND=experiential no query
   * reads across organizations, so it answers as Helicone does when the query
   * finds nothing: no rows (the callers then return Helicone's own empty
   * metrics or its "No data found" error, never an internal message).
   */
  async dbQueryAcrossOrganizations<T>(
    query: string,
    parameters: (number | string | boolean | Date)[],
    schema?: ZodType<T>
  ): Promise<Result<T[], string>> {
    if (this.backend === "experiential") {
      return { data: [], error: null };
    }
    return this.dbQuery<T>(query, parameters, schema);
  }

  async hqlQueryWithContext<T>({
    query,
    organizationId,
    parameters,
    schema,
  }: {
    query: string;
    organizationId: string;
    parameters: (number | string | boolean | Date)[];
    schema?: ZodType<T>;
  }): Promise<Result<T[], string>> {
    try {
      const query_params = paramsToValues(parameters);

      // Defense in depth on top of HeliconeSqlManager.validateSql. The tenant
      // row policy reads the SQL_helicone_organization_id session setting, so
      // the query must not be able to (a) name that setting, (b) carry any
      // SETTINGS clause, or (c) use backtick identifiers, inside which
      // ClickHouse decodes escapes like `\x69` (used to spell the setting name
      // without matching the plain-text check).
      const forbiddenPattern = /sql[_\s]*helicone[_\s]*organization[_\s]*id/i;
      if (forbiddenPattern.test(query)) {
        return {
          data: null,
          error:
            "Query contains 'SQL_helicone_organization_id' keyword, which is not allowed in HQL queries",
        };
      }
      if (/\bSETTINGS\b/i.test(query)) {
        return {
          data: null,
          error: "Query contains a SETTINGS clause, which is not allowed in HQL queries",
        };
      }
      if (query.includes("`")) {
        return {
          data: null,
          error: "Backtick-quoted identifiers are not allowed in HQL queries",
        };
      }

      const queryResult = await this.clickHouseHqlClient.query({
        query,
        query_params,
        format: "JSONEachRow",
        // The organization again, where the query text cannot reach: the HQL
        // row policies require this header to name the same organization as
        // the setting, so a SETTINGS clause naming another one reads nothing.
        http_headers:
          this.backend === "experiential"
            ? clickhouseOrgHeaders(organizationId)
            : undefined,
        clickhouse_settings: (this.backend === "experiential"
          ? {
              // The HQL login's profile pins readonly = 1 (no setting may change
              // but the organization, no writes, no DDL) and the caps (30 s,
              // 2 GiB, 10,000 result rows); readonly is sent too, as Helicone's
              // own backend does.
              wait_end_of_query: 1,
              readonly: "1",
              ...clickhouseOrgSettings(organizationId),
            }
          : {
              wait_end_of_query: 1,
              max_execution_time: 30,
              max_memory_usage: "4000000000",
              max_rows_to_read: Number(1_000_000_000).toString(), // 1 billion
              max_result_rows: "10000",
              SQL_helicone_organization_id: organizationId,
              readonly: "1",
              allow_ddl: 0,
            }) as ClickHouseSettings,
      });
      const raw = (await queryResult.json()) as unknown;
      const validated = validateRowsWithSchema<T>(raw, schema);
      if (!validated.ok) {
        return { data: null, error: validated.error };
      }
      return { data: validated.data, error: null };
    } catch (err) {
      console.error(
        "Error executing HQL query with context: ",
        query,
        organizationId,
        parameters
      );
      console.error(err);
      // Extract error message properly - Error objects don't stringify well
      const errorMessage = err instanceof Error ? err.message : String(err);
      return {
        data: null,
        error: errorMessage,
      };
    }
  }
}

function paramsToValues(params: (number | string | boolean | Date)[]) {
  return params
    .map((p) => {
      if (p instanceof Date) {
        return p
          .toISOString()
          .replace("T", " ")
          .replace("Z", "")
          .replace(/\.\d+$/, "");
      } else {
        return p;
      }
    })
    .reduce((acc, parameter, index) => {
      return {
        ...acc,
        [`val_${index}`]: parameter,
      };
    }, {});
}

export function formatTimeString(timeString: string): string {
  return new Date(timeString).toISOString().replace("Z", "");
}

type Nullable<T> = T | null;

interface PropertiesV3 {
  id: number;
  created_at: string;
  request_id: string;
  key: string;
  value: string;
  organization_id: string;
}

export interface PropertyWithResponseV1 {
  response_id: Nullable<string>;
  response_created_at: Nullable<string>;
  latency: Nullable<number>;
  status: number;
  completion_tokens: Nullable<number>;
  prompt_tokens: Nullable<number>;
  model: string;
  request_id: string;
  request_created_at: string;
  auth_hash: string;
  user_id: string;
  organization_id: string;
  time_to_first_token: Nullable<number>;
  property_key: string;
  property_value: string;
  threat: Nullable<boolean>;
  provider: Nullable<string>;
  country_code: Nullable<string>;
}

interface DeleteRequestResponseVersioned {
  organization_id: string;
  provider: Nullable<string>;
  model: string;
  request_created_at: string;
  request_id: string;
  sign: -1;
  version: number;
}

export interface CacheHits {
  request_id: string;
  organization_id: string;
  completion_tokens: Nullable<number>;
  prompt_tokens: Nullable<number>;
  latency: Nullable<number>;
  model: string;
  created_at: Nullable<string>;
  provider: Nullable<string>;
  country_code: Nullable<string>;
}

export interface RateLimitLog {
  organization_id: string;
  created_at: string;
}

export interface RateLimitLogV2 {
  request_id: string;
  organization_id: string;
  rate_limit_created_at: string;
}

export interface InsertRequestResponseVersioned {
  response_id: Nullable<string>;
  response_created_at: Nullable<string>;
  latency: Nullable<number>;
  status: number;
  completion_tokens: Nullable<number>;
  prompt_tokens: Nullable<number>;
  prompt_cache_write_tokens: Nullable<number>;
  prompt_cache_read_tokens: Nullable<number>;
  prompt_audio_tokens: Nullable<number>;
  completion_audio_tokens: Nullable<number>;
  model: string;
  request_id: string;
  request_created_at: string;
  user_id: string;
  organization_id: string;
  proxy_key_id: Nullable<string>;
  threat: Nullable<boolean>;
  time_to_first_token: Nullable<number>;
  provider: Nullable<string>;
  country_code: Nullable<string>;
  target_url: Nullable<string>;
  sign: 1;
  version: number;
  properties: Record<string, string>;
  scores: Record<string, number>;
  request_body: string;
  response_body: string;
  assets: Array<string>;
}

export type RequestResponseVersioned =
  | InsertRequestResponseVersioned
  | DeleteRequestResponseVersioned;

export interface RequestResponseRMT {
  response_id: string;
  response_created_at: string;
  latency: number;
  status: number;
  completion_tokens: number;
  prompt_tokens: number;
  prompt_cache_write_tokens: number;
  prompt_cache_read_tokens: number;
  prompt_audio_tokens: number;
  completion_audio_tokens: number;
  reasoning_tokens: number;
  model: string;
  ai_gateway_body_mapping: string;
  request_id: string;
  request_created_at: string;
  user_id: string;
  organization_id: string;
  proxy_key_id: string;
  threat: boolean;
  time_to_first_token: number;
  provider: string;
  country_code: string;
  target_url: string;
  properties: Record<string, string>;
  scores: Record<string, number>;
  request_body: string;
  response_body: string;
  assets: Array<string>;
  updated_at?: string;
  cache_reference_id?: string;
  cache_enabled: boolean;
  cost: number;
  prompt_id?: string;
  prompt_version?: string;
  request_referrer?: string;
  is_passthrough_billing: boolean;
  storage_location: string;
  size_bytes: number;
}

export interface Prompt2025Input {
  request_id: string;
  version_id: string;
  inputs: Record<string, any>;
  environment?: string;
}

export interface CacheMetricSMT {
  organization_id: string;
  date: string;
  hour: number;
  request_id: string;
  model: string;
  provider: string;
  cache_hit_count: number;

  // Saving metrics
  saved_latency_ms: number;
  saved_completion_tokens: number;
  saved_prompt_tokens: number;
  saved_completion_audio_tokens: number;
  saved_prompt_audio_tokens: number;
  saved_prompt_cache_write_tokens: number;
  saved_prompt_cache_read_tokens: number;

  last_hit: string;
  first_hit: string;

  request_body: string;
  response_body: string;
}

export interface JawnHttpLogs {
  organization_id: string;
  method: string;
  url: string;
  status: number;
  duration: number;
  user_agent: string;
  timestamp: string;
  properties: Record<string, string>;
}

export interface HiddenPropertyKeyRow {
  organization_id: string;
  key: string;
  is_hidden: number; // UInt8 in ClickHouse
}

export interface Tags {
  organization_id: string;
  entity_type: string;
  entity_id: string;
  tag: string;
  created_at?: string;
  updated_at?: string;
}

export interface ClickhouseDB {
  Tables: {
    properties_v3: PropertiesV3;
    property_with_response_v1: PropertyWithResponseV1;
    request_response_versioned: RequestResponseVersioned;
    cache_metrics: CacheMetricSMT;
    rate_limit_log: RateLimitLog;
    rate_limit_log_v2: RateLimitLogV2;
    cache_hits: CacheHits;
    request_response_rmt: RequestResponseRMT;
    tags: Tags;
    jawn_http_logs: JawnHttpLogs;
    hidden_property_keys: HiddenPropertyKeyRow;
  };
}

let {
  CLICKHOUSE_USER,
  CLICKHOUSE_PASSWORD,
  CLICKHOUSE_HOST,
  CLICKHOUSE_HQL_USER,
  CLICKHOUSE_HQL_PASSWORD,
} = JSON.parse(SecretManager.getSecret("CLICKHOUSE_CREDS") ?? "{}") as {
  CLICKHOUSE_USER?: string;
  CLICKHOUSE_PASSWORD?: string;
  CLICKHOUSE_HOST?: string;
  CLICKHOUSE_HQL_USER?: string;
  CLICKHOUSE_HQL_PASSWORD?: string;
};

CLICKHOUSE_HOST = CLICKHOUSE_HOST ?? SecretManager.getSecret("CLICKHOUSE_HOST");
CLICKHOUSE_USER = CLICKHOUSE_USER ?? SecretManager.getSecret("CLICKHOUSE_USER");
CLICKHOUSE_PASSWORD =
  CLICKHOUSE_PASSWORD ?? SecretManager.getSecret("CLICKHOUSE_PASSWORD");
CLICKHOUSE_HQL_USER =
  CLICKHOUSE_HQL_USER ?? SecretManager.getSecret("CLICKHOUSE_HQL_USER");
CLICKHOUSE_HQL_PASSWORD =
  CLICKHOUSE_HQL_PASSWORD ?? SecretManager.getSecret("CLICKHOUSE_HQL_PASSWORD");

export const clickhouseDb = (() => {
  if (process.env.NODE_ENV === "test") {
    return new TestClickhouseClientWrapper({
      CLICKHOUSE_HOST: "http://localhost:18123",
      CLICKHOUSE_USER: "default",
      CLICKHOUSE_HQL_USER:
        CLICKHOUSE_HQL_USER ?? process.env.CLICKHOUSE_HQL_USER ?? "hql_user",
      CLICKHOUSE_HQL_PASSWORD:
        CLICKHOUSE_HQL_PASSWORD ?? process.env.CLICKHOUSE_HQL_PASSWORD ?? "",
      CLICKHOUSE_PASSWORD: "",
    });
  }
  return new ClickhouseClientWrapper({
    CLICKHOUSE_HOST:
      CLICKHOUSE_HOST ??
      process.env.CLICKHOUSE_HOST ??
      "http://localhost:18123",
    CLICKHOUSE_USER:
      CLICKHOUSE_USER ?? process.env.CLICKHOUSE_USER ?? "default",
    CLICKHOUSE_PASSWORD:
      CLICKHOUSE_PASSWORD ?? process.env.CLICKHOUSE_PASSWORD ?? "",
    CLICKHOUSE_HQL_USER:
      CLICKHOUSE_HQL_USER ?? process.env.CLICKHOUSE_HQL_USER ?? "hql_user",
    CLICKHOUSE_HQL_PASSWORD:
      CLICKHOUSE_HQL_PASSWORD ?? process.env.CLICKHOUSE_HQL_PASSWORD ?? "",
  });
})();
