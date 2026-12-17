/**
 * The ClickHouse read scope of one dashboard request whose organization is on
 * Experiential's canary map at a reads stage (orgCutovers.ts): every
 * dbQueryClickhouse inside it goes to Experiential's ClickHouse through the
 * relay, bound to that organization (clickhouseRelayAuth.ts). Outside any
 * scope (every request today), queries go to Helicone's ClickHouse as before.
 */
import { AsyncLocalStorage } from "async_hooks";

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

const relayScope = new AsyncLocalStorage<string>();

/** Run `fn` with its ClickHouse reads relayed for `orgId`. */
export function runWithClickhouseRelay<T>(orgId: string, fn: () => T): T {
  if (!UUID_PATTERN.test(orgId)) {
    throw new Error("A ClickHouse relay scope must be an organization UUID");
  }
  return relayScope.run(orgId.toLowerCase(), fn);
}

/** The organization whose reads are relayed in this request, if any. */
export function currentRelayedOrg(): string | undefined {
  return relayScope.getStore();
}
