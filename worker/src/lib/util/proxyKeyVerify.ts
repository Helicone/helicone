/**
 * Proxy-key verification for the worker on Experiential's Postgres.
 *
 * Helicone's worker asks its database (verify_helicone_proxy_key, pgsodium).
 * Experiential's database has no pgsodium, and a Worker cannot compile
 * WebAssembly at runtime, so libsodium cannot run here: the worker asks jawn
 * (POST /v1/internal/proxy-keys/verify, the server-held manual access key),
 * which verifies with libsodium (packages/common/proxyKeys/sodiumPool.ts).
 * The result is cached by the caller (getProviderKeyFromProxyCache); a key
 * that failed is remembered here by SHA-256 for 60 s, so a forged-key flood
 * costs jawn one verification per distinct key per minute.
 */
import {
  NegativeKeyCache,
  decodeStoredHash,
} from "../../../../packages/common/proxyKeys/sodiumPwhash";

const unknownKeys = new NegativeKeyCache();

export async function verifyProxyKeyViaJawn(
  env: Pick<Env, "VALHALLA_URL" | "HELICONE_MANUAL_ACCESS_KEY">,
  proxyKey: string,
  storedHex: string | null | undefined,
  fetcher: typeof fetch = fetch
): Promise<boolean> {
  if (decodeStoredHash(storedHex) === null) {
    return false;
  }
  if (await unknownKeys.has(proxyKey)) {
    return false;
  }
  const response = await fetcher(`${env.VALHALLA_URL}/v1/internal/proxy-keys/verify`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Authorization: `Bearer ${env.HELICONE_MANUAL_ACCESS_KEY}`,
    },
    body: JSON.stringify({ proxyKey, storedHash: storedHex }),
  });
  if (!response.ok) {
    // Not a verdict: do not cache, let the caller fail this request.
    throw new Error(`proxy-key verification unavailable (${response.status})`);
  }
  const body = (await response.json()) as { verified?: unknown };
  const verified = body.verified === true;
  if (!verified) {
    await unknownKeys.add(proxyKey);
  }
  return verified;
}
