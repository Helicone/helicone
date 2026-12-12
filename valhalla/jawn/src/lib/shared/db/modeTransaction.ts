/**
 * One logical database operation in one Postgres mode (POSTGRES_BACKEND=pooler):
 * runInMode, dbExecuteInMode and dbTx. See lib/db/experientialPostgres.ts.
 */
import type { ITask } from "pg-promise";
import { Result } from "../../../packages/common/result";
import { HELICONE_DB } from "./pgpClient";
import { dbExecute } from "./dbExecute";
import { POOLER_SWITCH_WAIT_MS, TransactionScope, transactionScope } from "./transactionScope";
import {
  PostgresMode,
  isPoolerPostgres,
  poolerModeReader,
  postgresBackend,
  runWithPostgresMode,
} from "../../db/experientialPostgres";
import {
  isModeMismatchError,
  isPoolerLoginFailure,
  modeGuardSql,
} from "../../../../../../packages/common/postgres/poolerMode";

export { POOLER_SWITCH_WAIT_MS } from "./transactionScope";

const MODE_ATTEMPTS = 5;
/** How long a non-mismatch retry waits for the pooler to repoint before trying again. */
const RETRY_WAIT_MS = 4000;

/**
 * Failures that mean "not this database, or not right now": the pooler
 * repointed (guard mismatch), the old database was fenced read-only, or a
 * server connection was ended under the switch. A transaction that failed with
 * one of these before COMMIT did not commit, so the operation is rebuilt and
 * run again. Any other failure is the operation's own and is returned.
 */
const RETRYABLE_SQLSTATES = new Set([
  "25006", // read_only_sql_transaction (fence)
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
  "08000", // connection_exception
  "08003", // connection_does_not_exist
  "08006", // connection_failure
  "08P01", // protocol_violation: PgBouncer's cached "server login has been failing"
]);

function sqlstate(error: unknown): string | undefined {
  return (error as { code?: string } | null)?.code;
}

function message(error: unknown): string {
  if (error instanceof Error) return error.message;
  const text = (error as { message?: unknown } | null)?.message;
  return typeof text === "string" ? text : String(error);
}

function isMismatch(error: unknown): boolean {
  return isModeMismatchError(new Error(message(error)));
}

export function isRetryableSwitchFailure(error: unknown): boolean {
  return (
    isMismatch(error) ||
    RETRYABLE_SQLSTATES.has(sqlstate(error) ?? "") ||
    isPoolerLoginFailure(error)
  );
}

/** Thrown inside the transaction callback to roll back (never escapes runInMode). */
class RollBack<T> extends Error {
  constructor(readonly result: T, readonly retry: { code?: string; message: string } | null) {
    super("roll back");
    Object.setPrototypeOf(this, RollBack.prototype);
  }
}

function isErrorResult(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    "error" in value &&
    (value as { error: unknown }).error !== null &&
    (value as { error: unknown }).error !== undefined
  );
}

/**
 * Runs one logical database operation in one mode.
 *
 * POSTGRES_BACKEND=pooler: the mode is read ONCE, every statement inside
 * `work` (its `dbExecute` and `dbTx` calls) runs in ONE transaction on one
 * server connection, and the transaction's first statement checks that the
 * database is the one the mode names. While the pooler is paused the work
 * waits (bounded) before it starts. A call nested in another joins it.
 *
 * The transaction commits only when `work` succeeds: a thrown error, or a
 * returned Result carrying an error (a failed statement, a failed S3 write),
 * rolls it back, so nothing of a failed operation lands. When the failure
 * happened BEFORE COMMIT and is a switch failure (guard mismatch, read-only
 * fence, connection ended), the operation is rebuilt in the pooler's current
 * mode and run again, at most MODE_ATTEMPTS times, each retry logged with its
 * SQLSTATE. A failure AT COMMIT is ambiguous (it may have committed) and is
 * never retried: it reaches the caller.
 *
 * Side effects inside `work` must tolerate a rolled-back attempt: the prompt
 * writers put S3 bodies only after their last statement succeeded, so a retried
 * attempt never follows an attempt that wrote S3.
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
    let callbackFinished = false;
    let retry: { code?: string; message: string } | null = null;
    let committed: TransactionScope | null = null;
    try {
      const value = await HELICONE_DB.tx(async (t) => {
        await t.one(modeGuardSql(mode));
        const scope: TransactionScope = { t, mode, afterCommit: [] };
        committed = scope;
        let result: T;
        try {
          result = await transactionScope.run(scope, () =>
            runWithPostgresMode(mode, () => work(mode))
          );
        } catch (error) {
          if (scope.failure && isRetryableSwitchFailure(scope.failure)) {
            throw new RollBack(undefined as unknown as T, scope.failure);
          }
          throw error;
        }
        if (scope.failure || isErrorResult(result)) {
          const failure = scope.failure ?? null;
          throw new RollBack(
            result,
            failure && isRetryableSwitchFailure(failure) ? failure : null
          );
        }
        callbackFinished = true;
        return result;
      });
      await runAfterCommit(committed);
      return value;
    } catch (error) {
      if (error instanceof RollBack) {
        if (error.retry === null) {
          return error.result as T;
        }
        retry = error.retry;
      } else if (callbackFinished) {
        // COMMIT itself failed: it may have committed. Never retry.
        console.error(
          `postgres_mode_commit_ambiguous mode=${mode} sqlstate=${sqlstate(error) ?? "none"}`
        );
        throw error;
      } else if (isRetryableSwitchFailure(error)) {
        retry = { code: sqlstate(error), message: message(error) };
      } else {
        throw error;
      }
      if (attempt >= MODE_ATTEMPTS) {
        throw new Error(`postgres switch failure after ${attempt} attempts: ${retry.message}`);
      }
      console.warn(
        `postgres_mode_retry mode=${mode} attempt=${attempt} sqlstate=${retry.code ?? (isMismatch(retry) ? "mode_mismatch" : "none")}: rebuilding`
      );
      // A mismatch means the pooler already repointed; a fence or an ended
      // connection usually precedes the repoint: wait (bounded) for it either way.
      await reader.waitForModeChange(
        mode,
        isMismatch(retry) ? POOLER_SWITCH_WAIT_MS : RETRY_WAIT_MS
      );
    }
  }
}

async function runAfterCommit(scope: TransactionScope | null): Promise<void> {
  for (const task of scope?.afterCommit ?? []) {
    try {
      await task();
    } catch (error) {
      console.error(`after_commit_failed ${String(error)}`);
    }
  }
}

/**
 * Runs `task` once the enclosing runInMode transaction has committed (never if
 * it rolls back), or at once outside one. For work that is not a database
 * statement (a cache reset, a notification): it must not hold the transaction,
 * and it must not see a write that did not land.
 */
export async function afterCommit(task: () => Promise<void> | void): Promise<void> {
  const scope = transactionScope.getStore();
  if (scope) {
    scope.afterCommit.push(task);
    return;
  }
  await task();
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
    try {
      return await scope.t.tx((t) => fn(t));
    } catch (error) {
      // Statements run on `t` directly bypass dbExecute: record the failure so
      // runInMode can roll back (and retry a switch failure).
      scope.failure ??= { code: sqlstate(error), message: message(error) };
      throw error;
    }
  }
  if (isPoolerPostgres()) {
    await poolerModeReader().waitUntilServing(POOLER_SWITCH_WAIT_MS);
  }
  return HELICONE_DB.tx((t) => fn(t));
}
