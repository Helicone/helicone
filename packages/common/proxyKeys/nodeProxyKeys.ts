/**
 * Proxy-key hash and verification for jawn and web (Node), with libsodium
 * (sodiumPool.ts) and a negative cache in front of verification.
 */
import { NegativeKeyCache, decodeStoredHash, encodeStoredHash } from "./sodiumPwhash";
import { sodiumPool } from "./sodiumPool";

const unknownKeys = new NegativeKeyCache();

/** `encode(pgsodium.crypto_pwhash_str(key), 'hex')`, computed with libsodium. */
export async function hashProxyKey(proxyKey: string): Promise<string> {
  const text = await sodiumPool().hash(proxyKey);
  // A key that failed before it existed must verify now that it does.
  await unknownKeys.evict(proxyKey);
  return encodeStoredHash(text);
}

/**
 * `pgsodium.crypto_pwhash_str_verify(decode(stored, 'hex'), key)`: false for
 * any malformed stored value. A presented key that failed is remembered (by
 * SHA-256, 60 s) and answers false without another hash.
 */
export async function verifyProxyKey(
  proxyKey: string,
  storedHex: string | null | undefined
): Promise<boolean> {
  const stored = decodeStoredHash(storedHex);
  if (stored === null) {
    return false;
  }
  if (await unknownKeys.has(proxyKey)) {
    return false;
  }
  const verified = await sodiumPool().verify(proxyKey, stored);
  if (!verified) {
    await unknownKeys.add(proxyKey);
  }
  return verified;
}
