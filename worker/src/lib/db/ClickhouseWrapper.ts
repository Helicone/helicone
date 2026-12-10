import { Result } from "../util/results";
import { type ClickHouseSettings, createClient } from "@clickhouse/client-web";
import { WebClickHouseClient } from "@clickhouse/client-web/dist/client";
import dateFormat from "dateformat";
import {
  ClickhouseBackend,
  clickhouseBackend,
  clickhouseOrg,
  clickhouseOrgHeaders,
  clickhouseOrgSettings,
  compatDatabase,
} from "./experientialClickhouse";

export interface ClickhouseEnv {
  CLICKHOUSE_HOST: string;
  CLICKHOUSE_USER: string;
  CLICKHOUSE_PASSWORD: string;
  // Unset = "helicone", today's behaviour (see experientialClickhouse.ts).
  CLICKHOUSE_BACKEND?: string;
  CLICKHOUSE_COMPAT_DATABASE?: string;
}

const EXPERIENTIAL_ONLY_SCOPED =
  "CLICKHOUSE_BACKEND=experiential serves organization-scoped reads only (dbQueryForOrg)";

export class ClickhouseClientWrapper {
  private clickHouseClient: WebClickHouseClient;
  private readonly backend: ClickhouseBackend;
  private readonly env: ClickhouseEnv;
  private readonly database: string | undefined;
  // Experiential: one client per organization, because this client version
  // (0.2) sets request headers per client (additional_headers), not per query.
  private readonly orgClients = new Map<string, WebClickHouseClient>();

  constructor(env: ClickhouseEnv) {
    this.env = env;
    this.backend = clickhouseBackend(env.CLICKHOUSE_BACKEND);
    this.database =
      this.backend === "experiential"
        ? compatDatabase(env.CLICKHOUSE_COMPAT_DATABASE)
        : undefined;
    this.clickHouseClient = createClient({
      host: env.CLICKHOUSE_HOST,
      username: env.CLICKHOUSE_USER,
      password: env.CLICKHOUSE_PASSWORD,
      ...(this.database ? { database: this.database } : {}),
    });
  }

  private orgClient(organizationId: string): WebClickHouseClient {
    const org = clickhouseOrg(organizationId);
    let client = this.orgClients.get(org);
    if (!client) {
      client = createClient({
        host: this.env.CLICKHOUSE_HOST,
        username: this.env.CLICKHOUSE_USER,
        password: this.env.CLICKHOUSE_PASSWORD,
        database: this.database,
        additional_headers: clickhouseOrgHeaders(org),
      });
      this.orgClients.set(org, client);
    }
    return client;
  }

  // TODO dead code
  async dbInsertClickhouse<T extends keyof ClickhouseDB["Tables"]>(
    table: T,
    values: ClickhouseDB["Tables"][T][]
  ): Promise<Result<string, string>> {
    if (this.backend === "experiential") {
      return { data: null, error: EXPERIENTIAL_ONLY_SCOPED };
    }
    try {
      const queryResult = await this.clickHouseClient.insert({
        table: table,
        values: values,
        format: "JSONEachRow",
        // Recommended for cluster usage to avoid situations
        // where a query processing error occurred after the response code
        // and HTTP headers were sent to the client.
        // See https://clickhouse.com/docs/en/interfaces/http/#response-buffering
        clickhouse_settings: {
          async_insert: 1,
          wait_end_of_query: 1,
        },
      });
      return { data: queryResult.query_id, error: null };
    } catch (err) {
      console.error("dbInsertClickhouseError", err);
      return {
        data: null,
        error: JSON.stringify(err),
      };
    }
  }

  // TODO dead code
  async dbUpdateClickhouse(query: string): Promise<Result<string, string>> {
    if (this.backend === "experiential") {
      return { data: null, error: EXPERIENTIAL_ONLY_SCOPED };
    }
    try {
      const commandResult = await this.clickHouseClient.command({
        query,
        // Recommended for cluster usage to avoid situations
        // where a query processing error occurred after the response code
        // and HTTP headers were sent to the client.
        // See https://clickhouse.com/docs/en/interfaces/http/#response-buffering
        clickhouse_settings: {
          wait_end_of_query: 1,
        },
      });

      return { data: commandResult.query_id, error: null };
    } catch (error: unknown) {
      console.error("dbUpdateClickhouseError", error);
      return {
        data: null,
        error: JSON.stringify(error),
      };
    }
  }

  /**
   * A read with no organization. Refused with CLICKHOUSE_BACKEND=experiential,
   * where every read must name its organization (dbQueryForOrg).
   */
  async dbQuery<T>(
    query: string,
    parameters: (number | string | boolean | Date)[]
  ): Promise<Result<T[], string>> {
    if (this.backend === "experiential") {
      console.error("dbQuery refused: no organization scope");
      return { data: null, error: EXPERIENTIAL_ONLY_SCOPED };
    }
    try {
      const query_params = paramsToValues(parameters);

      const queryResult = await this.clickHouseClient.query({
        query,
        query_params,
        format: "JSONEachRow",
        // Recommended for cluster usage to avoid situations
        // where a query processing error occurred after the response code
        // and HTTP headers were sent to the client.
        // See https://clickhouse.com/docs/en/interfaces/http/#response-buffering
        clickhouse_settings: {
          wait_end_of_query: 1,
        },
      });
      return { data: await queryResult.json<T[]>(), error: null };
    } catch (err) {
      console.error("Error executing query: ", query);
      console.error(err);
      return {
        data: null,
        error: JSON.stringify(err),
      };
    }
  }

  /**
   * A read of one organization's rows. With the helicone backend this is
   * exactly dbQuery (the SQL filters the organization itself). With
   * CLICKHOUSE_BACKEND=experiential the query also carries the organization
   * as SQL_helicone_organization_id and quota_key, and as the
   * X-Helicone-Organization-Id header, as jawn's dbQuery does; only
   * wait_end_of_query is sent besides (the login's profile owns the caps).
   * Without an organization it fails before anything is sent.
   */
  async dbQueryForOrg<T>(
    organizationId: string,
    query: string,
    parameters: (number | string | boolean | Date)[]
  ): Promise<Result<T[], string>> {
    if (this.backend !== "experiential") {
      return this.dbQuery<T>(query, parameters);
    }
    try {
      const client = this.orgClient(organizationId);
      const queryResult = await client.query({
        query,
        query_params: paramsToValues(parameters),
        format: "JSONEachRow",
        clickhouse_settings: {
          wait_end_of_query: 1,
          ...clickhouseOrgSettings(organizationId),
        } as ClickHouseSettings,
      });
      return { data: await queryResult.json<T[]>(), error: null };
    } catch (err) {
      console.error("Error executing query: ", query);
      console.error(err);
      return {
        data: null,
        error: err instanceof Error ? err.message : JSON.stringify(err),
      };
    }
  }
}

function paramsToValues(params: (number | string | boolean | Date)[]) {
  return params
    .map((p) => {
      if (p instanceof Date) {
        //ex: 2023-05-27T08:21:26
        return dateFormat(p, "yyyy-mm-dd HH:MM:ss", true);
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

type Nullable<T> = T | null;

export interface RequestResponseLog {
  response_id: Nullable<string>;
  response_created_at: Nullable<string>;
  latency: Nullable<number>;
  status: Nullable<number>;
  completion_tokens: Nullable<number>;
  prompt_tokens: Nullable<number>;
  model: Nullable<string>;
  request_id: string;
  request_created_at: string;
  auth_hash: string;
  user_id: Nullable<string>;
  organization_id: string;
  node_id: Nullable<string>;
  job_id: Nullable<string>;
  proxy_key_id: Nullable<string>;
  threat: Nullable<boolean>;
  time_to_first_token: Nullable<number>;
  target_url: Nullable<string>;
  request_ip: Nullable<string>;
  provider: Nullable<string>;
  country_code: Nullable<string>;
}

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
}

export interface RateLimitLogV2 {
  request_id: string;
  organization_id: string;
  rate_limit_created_at: string;
  tier: Nullable<string>;
}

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
  ai_gateway_body_mapping: string;
}

export interface ClickhouseDB {
  Tables: {
    properties_v3: PropertiesV3;
    request_response_log: RequestResponseLog;
    property_with_response_v1: PropertyWithResponseV1;
    cache_hits: CacheHits;
    rate_limit_log: RateLimitLog;
    rate_limit_log_v2: RateLimitLogV2;
    request_response_rmt: RequestResponseRMT;
  };
}
