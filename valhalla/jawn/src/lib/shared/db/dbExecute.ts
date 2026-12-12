import { Client } from "pg";
import { Result } from "../../../packages/common/result";
import { clickhouseDb } from "../../db/ClickhouseWrapper";
import { HELICONE_DB } from "./pgpClient";
import { isPoolerPostgres, poolerModeReader } from "../../db/experientialPostgres";
import { POOLER_SWITCH_WAIT_MS, transactionScope } from "./transactionScope";
import { isPoolerLoginFailure } from "../../../../../../packages/common/postgres/poolerMode";
import { SecretManager } from "@helicone-package/secrets/SecretManager";

export function paramsToValues(params: (number | string | boolean | Date)[]) {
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

export function printRunnableQuery(
  query: string,
  parameters: (number | string | boolean | Date)[]
) {
  const queryParams = paramsToValues(parameters);
  const setParams = Object.entries(queryParams)
    .map(([key, value]) => `SET param_${key} = '${value}';`)
    .join("\n");

  console.log(`\n\n${setParams}\n\n${query}\n\n`);
}

export async function dbQueryClickhouse<T>(
  query: string,
  parameters: (number | string | boolean | Date)[]
): Promise<Result<T[], string>> {
  return clickhouseDb.dbQuery<T>(query, parameters);
}

export function getPGClient() {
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
    connectionString: SecretManager.getSecret("SUPABASE_DATABASE_URL"),
    ssl,
    statement_timeout: 10000,
  });
  return client;
}
/**
 * Executes a database query with the given parameters.
 * @param query - The SQL query to execute.
 * @param parameters - The parameters to be used in the query.
 * @returns A promise that resolves to a Result object containing the query result or an error message.
 */
export async function dbExecute<T>(
  query: string,
  parameters: any[]
): Promise<Result<T[], string>> {
  const databaseUrl = SecretManager.getSecret(
    "SUPABASE_DATABASE_URL", // TODO remove supabase URL eventually
    "DATABASE_URL"
  );
  if (!databaseUrl) {
    console.error("SUPABASE_DATABASE_URL not set");
    return { data: null, error: "DATABASE_URL not set" };
  }

  const scope = transactionScope.getStore();
  if (scope?.failure) {
    // The transaction is already aborted: nothing more runs in it.
    return { data: null, error: scope.failure.message };
  }
  try {
    if (!scope && isPoolerPostgres()) {
      // The switch pooler is paused while it repoints: wait here (bounded)
      // rather than queue a statement the pooler would hold anyway.
      await poolerModeReader().waitUntilServing(POOLER_SWITCH_WAIT_MS);
    }
    let result;
    try {
      result = await (scope ? scope.t : HELICONE_DB).any(query, parameters);
    } catch (error) {
      // Behind the switch pooler, a statement outside a transaction refused
      // before it ran (PgBouncer's cached login failure right after a resume)
      // is sent once more when the pooler serves. Inside a transaction the
      // whole operation is retried by runInMode instead.
      if (scope || !isPoolerPostgres() || !isPoolerLoginFailure(error)) {
        throw error;
      }
      console.warn(
        `postgres_pooler_login_retry sqlstate=${(error as { code?: string }).code ?? "none"}`
      );
      await poolerModeReader().waitUntilServing(POOLER_SWITCH_WAIT_MS);
      result = await HELICONE_DB.any(query, parameters);
    }

    return { data: result, error: null };
  } catch (err) {
    if (scope) {
      scope.failure = {
        code: (err as { code?: string } | null)?.code,
        message: err instanceof Error ? err.message : String(err),
      };
    }
    console.error("Error executing query: ", query);
    console.error(err);
    const safeMessage =
      err instanceof Error ? err.message : "Database query failed";
    return { data: null, error: safeMessage };
  }
}

