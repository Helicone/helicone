import pgPromise from "pg-promise";
import { SecretManager } from "@helicone-package/secrets/SecretManager";
import { transactionScope } from "./transactionScope";
import { discardBrokenClients } from "../../../../../../packages/common/postgres/brokenConnection";

export const HELICONE_PGP = pgPromise();

/**
 * Behind the switch pooler (POSTGRES_BACKEND=pooler) a switch pauses the
 * pooler for a bounded time; a connection attempt or query that waits it out
 * must not time out first, so both bounds sit above the pause bound.
 * Otherwise node-postgres's defaults apply, as before.
 */
export const POOLER_CLIENT_TIMEOUT_MS = 25000;
const poolerTimeouts =
  process.env.POSTGRES_BACKEND === "pooler"
    ? {
        connectionTimeoutMillis: POOLER_CLIENT_TIMEOUT_MS,
        query_timeout: POOLER_CLIENT_TIMEOUT_MS,
      }
    : {};

const POOL = HELICONE_PGP({
  ...poolerTimeouts,
  connectionString: SecretManager.getSecret(
    "SUPABASE_DATABASE_URL", // TODO remove supabase URL eventually
    "DATABASE_URL"
  ),
  ssl:
    process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "development"
      ? {
          rejectUnauthorized: true,
          ca: SecretManager.getSecret("SUPABASE_SSL_CERT_CONTENTS")
            ?.split("\\n")
            .join("\n"),
        }
      : undefined,
});

// A client whose query timed out or whose connection failed is never reused:
// pg-promise releases through pg-pool, which removes a client marked not
// queryable (packages/common/postgres/brokenConnection.ts).
discardBrokenClients(POOL.$pool);

/**
 * Methods that check a connection out of the pool. Inside a `runInMode`
 * transaction (modeTransaction.ts) every statement must run on that
 * transaction's client: a second checkout cannot be served while the switch
 * pooler is paused (it waits for the pause, and the pause waits for this
 * transaction), which deadlocks until the pause bound. So using the pool there
 * throws, at once and by name, instead of hanging.
 */
const POOL_CHECKOUT_METHODS = new Set<string | symbol>([
  "any", "one", "none", "many", "oneOrNone", "manyOrNone", "query", "result",
  "multi", "multiResult", "tx", "task", "txIf", "taskIf", "connect", "func",
  "proc", "map", "each", "stream",
]);

export class PoolUseInTransactionError extends Error {
  constructor(method: string) {
    super(
      `HELICONE_DB.${method} inside a runInMode transaction: use dbExecute/dbTx (the transaction's client), never a second pool checkout`
    );
    this.name = "PoolUseInTransactionError";
    Object.setPrototypeOf(this, PoolUseInTransactionError.prototype);
  }
}

export const HELICONE_DB: typeof POOL = new Proxy(POOL, {
  get(target, property, receiver) {
    if (POOL_CHECKOUT_METHODS.has(property) && transactionScope.getStore()) {
      throw new PoolUseInTransactionError(String(property));
    }
    return Reflect.get(target, property, receiver);
  },
});
