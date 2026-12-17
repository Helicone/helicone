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
  currentClickhouseRelayed,
  isExperientialClickhouse,
} from "./experientialClickhouse";
import { relayTarget } from "./orgCutovers";
import { relayClient } from "./clickhouseRelayAuth";
import {
  PostgresMode,
  currentPostgresMode,
  isPoolerPostgres,
  poolerModeReader,
  sessionModeDsnError,
} from "./experientialPostgres";
import {
  isModeMismatchError,
  isPoolerLoginFailure,
  modeGuardSql,
} from "@helicone-package/common/postgres/poolerMode";
import {
  DiscardableClient,
  destroyClient,
  isBrokenConnectionError,
} from "@helicone-package/common/postgres/brokenConnection";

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
    // A canary org on Helicone's web: Experiential's ClickHouse through the
    // relay, which binds the organization from a signature over it
    // (lib/api/db/orgCutovers.ts, valhalla/jawn/.../clickhouseRelay.ts).
    const relay = !experiential && currentClickhouseRelayed() ? relayTarget() : null;
    const scope = experiential ? clickhouseOrgSettings() : {};

    const created =
      relay !== null
        ? relayClient(relay)
        : clickhouseCreateClient({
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
    logger.error(
      { query, parameters, error: err, ...pgErrorFields(err) },
      "Error executing query",
    );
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
  if (isPoolerPostgres()) {
    // The switch pooler is paused while it repoints: wait (bounded) first.
    await poolerModeReader().waitUntilServing(POOLER_SWITCH_WAIT_MS);
  }
  for (let attempt = 1; ; attempt++) {
    const client = newClient();
    try {
      // Let's print out the time it takes to execute the query
      await client.connect();

      const result = await client.query(query, parameters);

      await client.end();

      return { data: result.rows, error: null };
    } catch (err) {
      await closeClient(client, err);
      // Behind the switch pooler a statement refused before it ran (PgBouncer's
      // cached login failure right after a resume) is sent once more.
      if (attempt === 1 && isPoolerPostgres() && isPoolerLoginFailure(err)) {
        logger.warn({ error: err }, "postgres_pooler_login_retry");
        await poolerModeReader().waitUntilServing(POOLER_SWITCH_WAIT_MS);
        continue;
      }
      logger.error(
        { query, parameters, error: err, ...pgErrorFields(err) },
        "Error executing query",
      );
      return { data: null, error: DB_QUERY_ERROR_MESSAGE };
    }
  }
}

/**
 * The pg error's message and SQLSTATE as plain fields: the logger serializes
 * an Error under `error` without its (non-enumerable) message.
 */
function pgErrorFields(err: unknown): {
  errorMessage?: string;
  sqlstate?: string;
} {
  return {
    errorMessage: err instanceof Error ? err.message : undefined,
    sqlstate: (err as { code?: string } | null)?.code,
  };
}

/**
 * Ends a failed query's client. After a query timeout or a connection-level
 * failure the socket may be half open: it is destroyed rather than ended
 * (a graceful end would wait on the dead connection), so nothing is sent into
 * it again (packages/common/postgres/brokenConnection.ts).
 */
async function closeClient(client: Client, err: unknown): Promise<void> {
  if (isBrokenConnectionError(err)) {
    destroyClient(client as unknown as DiscardableClient);
  }
  await client.end().catch(() => undefined);
}

/** Above the switch's pause bound: a query that waits out a switch is not failed. */
export const POOLER_SWITCH_WAIT_MS = 20000;
const POOLER_CLIENT_TIMEOUT_MS = 25000;
const MODE_ATTEMPTS = 3;

function newClient(): Client {
  const connectionString = SecretManager.getSecret(
    "DATABASE_URL",
    "SUPABASE_DATABASE_URL",
  );
  const dsnError = sessionModeDsnError(connectionString);
  if (dsnError) {
    throw new Error(dsnError);
  }
  const ssl =
    process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "development"
      ? {
          rejectUnauthorized: true,
          ca: SecretManager.getSecret("SUPABASE_SSL_CERT_CONTENTS")!
            .split("\\n")
            .join("\n"),
        }
      : undefined;
  return new Client({
    connectionString,
    ssl,
    // Behind the switch pooler a connect or query may wait out a pause.
    ...(isPoolerPostgres()
      ? {
          connectionTimeoutMillis: POOLER_CLIENT_TIMEOUT_MS,
          query_timeout: POOLER_CLIENT_TIMEOUT_MS,
        }
      : {}),
  });
}

/**
 * One statement whose SQL depends on the Postgres mode: `build` receives the
 * mode and returns the query and its parameters.
 *
 * POSTGRES_BACKEND=pooler: the statement runs in its own transaction whose
 * first statement checks the database is the one the mode names; after a
 * switch the transaction rolls back before the statement runs, and the
 * statement is rebuilt in the pooler's new mode. Otherwise it runs as before.
 */
export async function dbExecuteInMode<T>(
  build: (mode: PostgresMode) => [string, any[]],
): Promise<Result<T[], string>> {
  if (!isPoolerPostgres()) {
    const [query, parameters] = build(currentPostgresMode());
    return dbExecute<T>(query, parameters);
  }
  const reader = poolerModeReader();
  for (let attempt = 1; ; attempt++) {
    await reader.waitUntilServing(POOLER_SWITCH_WAIT_MS);
    let mode: PostgresMode;
    try {
      mode = reader.requireMode();
    } catch (err) {
      logger.error({ error: err }, "Postgres mode unknown");
      return { data: null, error: DB_QUERY_ERROR_MESSAGE };
    }
    const [query, parameters] = build(mode);
    const client = newClient();
    try {
      await client.connect();
      await client.query("BEGIN");
      await client.query(modeGuardSql(mode));
      const result = await client.query(query, parameters);
      await client.query("COMMIT");
      await client.end();
      return { data: result.rows, error: null };
    } catch (err) {
      if (!isBrokenConnectionError(err)) {
        await client.query("ROLLBACK").catch(() => undefined);
      }
      await closeClient(client, err);
      if (
        (isModeMismatchError(err) || isPoolerLoginFailure(err)) &&
        attempt < MODE_ATTEMPTS
      ) {
        logger.warn({ mode, attempt }, "postgres_mode_mismatch: rebuilding");
        if (isModeMismatchError(err)) {
          await reader.waitForModeChange(mode, POOLER_SWITCH_WAIT_MS);
        }
        continue;
      }
      logger.error(
        { query, parameters, error: err, ...pgErrorFields(err) },
        "Error executing query",
      );
      return { data: null, error: DB_QUERY_ERROR_MESSAGE };
    }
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
