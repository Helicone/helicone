import { AsyncLocalStorage } from "async_hooks";
import type { ITask } from "pg-promise";
import type { PostgresMode } from "../../db/experientialPostgres";

/** Above the switch's pause bound: a query that waits out a switch is not failed. */
export const POOLER_SWITCH_WAIT_MS = 20000;

/**
 * The transaction a `runInMode` call (modeTransaction.ts) opened, if any:
 * `dbExecute` inside it runs on that transaction.
 */
export type TransactionScope = {
  t: ITask<unknown>;
  mode: PostgresMode;
  /**
   * The first statement that failed in this transaction (Postgres aborts the
   * rest). `dbExecute` returns errors as Results, so runInMode reads this to
   * roll back, and to retry when the failure means "not this database / not
   * now" rather than "this write is wrong".
   */
  failure?: { code?: string; message: string };
  /** Work to run once the transaction committed (cache resets, notifications). */
  afterCommit: Array<() => Promise<void> | void>;
};
export const transactionScope = new AsyncLocalStorage<TransactionScope>();
