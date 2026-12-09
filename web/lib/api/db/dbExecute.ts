import { Client } from "pg";
import { Result } from "@/packages/common/result";
import { createClient as clickhouseCreateClient } from "@clickhouse/client";
import dateFormat from "dateformat";
import { logger } from "@/lib/telemetry/logger";
import { SecretManager } from "@helicone-package/secrets/SecretManager";
import {
  bindClickhouseOrgHeader,
  clickhouseOrgSettings,
  compatDatabase,
  isExperientialClickhouse,
} from "./experientialClickhouse";

export function paramsToValues(params: (number | string | boolean | Date)[]) {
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

export function printRunnableQuery(
  query: string,
  parameters: (number | string | boolean | Date)[],
) {
  const queryParams = paramsToValues(parameters);
  const setParams = Object.entries(queryParams)
    .map(([key, value]) => `SET param_${key} = '${value}';`)
    .join("\n");

  logger.info({ setParams, query }, "Runnable query");
}

const DB_QUERY_ERROR_MESSAGE = "Error executing query";

export async function dbQueryClickhouse<T>(
  query: string,
  parameters: (number | string | boolean | Date)[],
): Promise<Result<T[], string>> {
  try {
    const query_params = paramsToValues(parameters);

    const getClickhouseHost = () => {
      const clickhouseHost = SecretManager.getSecret("CLICKHOUSE_HOST");
      if (clickhouseHost) {
        return clickhouseHost;
      }

      // Use APP_URL to construct clickhouse host if not specified in env
      const appUrl =
        process.env.APP_URL ||
        process.env.NEXT_PUBLIC_APP_URL ||
        "http://localhost";
      try {
        const url = new URL(appUrl);
        return `${url.protocol}//${url.hostname}:18123`;
      } catch {
        return "http://localhost:18123";
      }
    };

    // Experiential's ClickHouse: the compatibility database, and every query
    // names its organization (lib/api/db/experientialClickhouse.ts).
    const experiential = isExperientialClickhouse();
    const scope = experiential ? clickhouseOrgSettings() : {};

    const created = clickhouseCreateClient({
      host: getClickhouseHost(),
      username: SecretManager.getSecret("CLICKHOUSE_USER") ?? "default",
      password: SecretManager.getSecret("CLICKHOUSE_PASSWORD") ?? "",
      ...(experiential ? { database: compatDatabase() } : {}),
    });
    // The organization again, as a header the query text cannot change.
    const client = experiential ? bindClickhouseOrgHeader(created) : created;

    const queryResult = await client.query({
      query,
      query_params,
      format: "JSONEachRow",
      // Recommended for cluster usage to avoid situations
      // where a query processing error occurred after the response code
      // and HTTP headers were sent to the client.
      // See https://clickhouse.com/docs/en/interfaces/http/#response-buffering
      clickhouse_settings: {
        wait_end_of_query: 1,
        ...scope,
      } as Record<string, string | number>,
    });
    return { data: await queryResult.json<T[]>(), error: null };
  } catch (err) {
    // Log the real error server-side only; never return raw database errors
    // (which can include SQL, schema details or parameters) to clients.
    logger.error({ query, parameters, error: err }, "Error executing query");
    return {
      data: null,
      error: DB_QUERY_ERROR_MESSAGE,
    };
  }
}

/**
 * Executes a database query with the given parameters.
 * @param query - The SQL query to execute.
 * @param parameters - The parameters to be used in the query.
 * @returns A promise that resolves to a Result object containing the query result or an error message.
 */
export async function dbExecute<T>(
  query: string,
  parameters: any[],
): Promise<Result<T[], string>> {
  const ssl =
    process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "development"
      ? {
          rejectUnauthorized: true,
          ca: SecretManager.getSecret("SUPABASE_SSL_CERT_CONTENTS")!
            .split("\\n")
            .join("\n"),
        }
      : undefined;

  const client = new Client({
    connectionString: SecretManager.getSecret(
      "DATABASE_URL",
      "SUPABASE_DATABASE_URL",
    ),
    ssl,
  });
  try {
    // Let's print out the time it takes to execute the query
    await client.connect();

    const result = await client.query(query, parameters);

    await client.end();

    return { data: result.rows, error: null };
  } catch (err) {
    logger.error({ query, parameters, error: err }, "Error executing query");
    await client.end();
    return { data: null, error: DB_QUERY_ERROR_MESSAGE };
  }
}

/**
 * Builds a dynamic UPDATE query that only includes fields with defined values
 * @param options - Object containing query building options
 * @param options.from - The name of the table to update
 * @param options.set - Object containing fields to update with their values
 * @param options.where - Object containing field name and value for the WHERE clause
 * @returns An object with the SQL query string and parameters array
 */
export function buildDynamicUpdateQuery(options: {
  from: string;
  set: Record<string, any>;
  where: {
    field: string;
    equals: any;
  };
}): { query: string; params: any[] } {
  const { from, set, where } = options;

  // Validate table and field names to prevent SQL injection
  if (!/^[a-zA-Z0-9_]+$/.test(from)) {
    throw new Error(`Invalid table name: ${from}`);
  }
  if (!/^[a-zA-Z0-9_]+$/.test(where.field)) {
    throw new Error(`Invalid where field name: ${where.field}`);
  }

  const queryParts: string[] = [];
  const params: any[] = [];
  let paramCounter = 1;

  // Add only defined fields to the query
  for (const [key, value] of Object.entries(set)) {
    if (value !== undefined) {
      if (!/^[a-zA-Z0-9_]+$/.test(key)) {
        throw new Error(`Invalid column name: ${key}`);
      }

      queryParts.push(`"${key}" = $${paramCounter++}`);
      params.push(value);
    }
  }

  // Add the WHERE clause parameter
  params.push(where.equals);

  // Build the final query
  const query = `UPDATE ${from} SET ${queryParts.join(", ")} WHERE ${
    where.field
  } = $${paramCounter}`;

  return { query, params };
}
