import { AsyncLocalStorage } from "async_hooks";
import type { ITask } from "pg-promise";
import type { PostgresMode } from "../../db/experientialPostgres";

/** Above the switch's pause bound: a query that waits out a switch is not failed. */
export const POOLER_SWITCH_WAIT_MS = 20000;

/**
 * The transaction a `runInMode` call (modeTransaction.ts) opened, if any:
 * `dbExecute` inside it runs on that transaction.
 */
export type TransactionScope = { t: ITask<unknown>; mode: PostgresMode };
export const transactionScope = new AsyncLocalStorage<TransactionScope>();
