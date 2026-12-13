/**
 * A pooled pg client whose query timed out ("Query read timeout") or whose
 * connection failed is never handed out again.
 *
 * node-postgres rejects a query after `query_timeout` but leaves the client
 * connected and queryable, and pg-pool (and pg-promise, which releases
 * through it) puts it back in the pool: behind a pooler whose backend
 * restarted, the next query on it is sent into the same half-open socket
 * (2026-12-13, 05:12-05:40Z: jawn kept timing out on reused clients for 28
 * minutes). `discardBrokenClients(pool)` wraps each new client's `query`: on
 * such a failure the socket is destroyed and the client marked not
 * queryable, so pg-pool removes it on release and opens a fresh one.
 */

/** Messages node-postgres gives a failed connection (not a failed statement). */
const BROKEN_MESSAGES = [
  "Query read timeout",
  "Connection terminated",
  "connection timeout",
  "is not queryable",
  "Client was closed",
];
const BROKEN_CODES = new Set([
  "ECONNRESET",
  "EPIPE",
  "ETIMEDOUT",
  "ENOTCONN",
  "EHOSTUNREACH",
  "ENETUNREACH",
  "57P01", // admin_shutdown
  "57P02", // crash_shutdown
  "57P03", // cannot_connect_now
]);

/** True for a query timeout or a connection-level failure; false for a statement's own error. */
export function isBrokenConnectionError(error: unknown): boolean {
  if (!error || typeof error !== "object") {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && (BROKEN_CODES.has(code) || code.startsWith("08"))) {
    return true;
  }
  const message = (error as { message?: unknown }).message;
  return typeof message === "string" && BROKEN_MESSAGES.some((m) => message.includes(m));
}

export interface DiscardableClient {
  query: (...args: any[]) => any;
  _queryable?: boolean;
  connection?: { stream?: { destroy?: (error?: Error) => void } };
}

/** Close the socket now (no Terminate into a dead connection) and mark the client unusable. */
export function destroyClient(client: DiscardableClient): void {
  client._queryable = false;
  try {
    client.connection?.stream?.destroy?.();
  } catch {
    // Already closed.
  }
}

/** Wrap one client's `query` (promise and callback forms) so a broken query discards it. */
export function discardOnBrokenQuery<C extends DiscardableClient>(client: C): C {
  const original = client.query.bind(client);
  const marked = client as C & { __discardOnBroken?: true };
  if (marked.__discardOnBroken) {
    return client;
  }
  marked.__discardOnBroken = true;
  client.query = (...args: any[]) => {
    const last = args[args.length - 1];
    if (typeof last === "function") {
      args[args.length - 1] = (error: unknown, ...rest: unknown[]) => {
        if (isBrokenConnectionError(error)) destroyClient(client);
        return last(error, ...rest);
      };
      return original(...args);
    }
    const result = original(...args);
    if (result && typeof result.then === "function") {
      return result.then(undefined, (error: unknown) => {
        if (isBrokenConnectionError(error)) destroyClient(client);
        throw error;
      });
    }
    return result;
  };
  return client;
}

/** Applies discardOnBrokenQuery to every client the pool opens. */
export function discardBrokenClients<P extends { on: (event: "connect", listener: (client: any) => void) => unknown }>(
  pool: P
): P {
  pool.on("connect", (client) => discardOnBrokenQuery(client));
  return pool;
}
