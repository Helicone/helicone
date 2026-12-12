/**
 * One logical database operation in one Postgres mode (POSTGRES_BACKEND=pooler):
 * runInMode, dbExecuteInMode and dbTx. See lib/db/experientialPostgres.ts.
 */
import type { ITask } from "pg-promise";
import { Result } from "../../../packages/common/result";
import { HELICONE_DB } from "./pgpClient";
import { dbExecute } from "./dbExecute";
import { POOLER_SWITCH_WAIT_MS, transactionScope } from "./transactionScope";
import {
  PostgresMode,
  isPoolerPostgres,
  poolerModeReader,
  postgresBackend,
  runWithPostgresMode,
} from "../../db/experientialPostgres";
import {
  isModeMismatchError,
  modeGuardSql,
} from "../../../../../../packages/common/postgres/poolerMode";

export { POOLER_SWITCH_WAIT_MS } from "./transactionScope";

const MODE_ATTEMPTS = 3;


/**
 * Runs one logical database operation in one mode.
 *
 * POSTGRES_BACKEND=pooler: the mode is read ONCE, every statement inside
 * `work` (its `dbExecute` and `dbTx` calls) runs in ONE transaction on one
 * server connection, and the transaction's first statement checks that the
 * database is the one the mode names. A switch that repointed the pooler after
 * the mode was read rolls the transaction back before anything ran; the work is
 * then rebuilt in the new mode and run again. While the pooler is paused the
 * work waits (bounded) before it starts. A call nested in another joins it.
 *
 * POSTGRES_BACKEND unset, `helicone` or `experiential`: `work` runs with the
 * configured mode exactly as before (no transaction is added).
 */
export async function runInMode<T>(
  work: (mode: PostgresMode) => Promise<T>
): Promise<T> {
  const backend = postgresBackend();
  if (backend !== "pooler") {
    return runWithPostgresMode(backend, () => work(backend));
  }
  const outer = transactionScope.getStore();
  if (outer) {
    return runWithPostgresMode(outer.mode, () => work(outer.mode));
  }
  const reader = poolerModeReader();
  for (let attempt = 1; ; attempt++) {
    await reader.waitUntilServing(POOLER_SWITCH_WAIT_MS);
    const mode = reader.requireMode();
    try {
      return await HELICONE_DB.tx(async (t) => {
        await t.one(modeGuardSql(mode));
        return transactionScope.run({ t, mode }, () =>
          runWithPostgresMode(mode, () => work(mode))
        );
      });
    } catch (error) {
      if (!isModeMismatchError(error) || attempt >= MODE_ATTEMPTS) {
        throw error;
      }
      console.warn(
        `postgres_mode_mismatch mode=${mode} attempt=${attempt}: rebuilding in the pooler's new mode`
      );
      await reader.waitForModeChange(mode, POOLER_SWITCH_WAIT_MS);
    }
  }
}

/**
 * One statement whose SQL depends on the mode: `build` receives the mode and
 * returns the query and its parameters (rebuilt if a switch intervenes).
 */
export async function dbExecuteInMode<T>(
  build: (mode: PostgresMode) => [string, any[]]
): Promise<Result<T[], string>> {
  try {
    return await runInMode(async (mode) => {
      const [query, parameters] = build(mode);
      return dbExecute<T>(query, parameters);
    });
  } catch (error) {
    console.error("Error executing query in mode: ", error);
    return {
      data: null,
      error: error instanceof Error ? error.message : "Database query failed",
    };
  }
}

/**
 * A pg-promise transaction that joins the enclosing `runInMode` transaction
 * (as a savepoint) when there is one, so nested writes stay in its mode.
 */
export async function dbTx<T>(fn: (t: ITask<unknown>) => Promise<T>): Promise<T> {
  const scope = transactionScope.getStore();
  if (scope) {
    return scope.t.tx((t) => fn(t));
  }
  if (isPoolerPostgres()) {
    await poolerModeReader().waitUntilServing(POOLER_SWITCH_WAIT_MS);
  }
  return HELICONE_DB.tx((t) => fn(t));
}
