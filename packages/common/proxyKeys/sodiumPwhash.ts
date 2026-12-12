/**
 * Helicone proxy-key hashes as stored, and a negative cache for the verify
 * paths. Runtime-neutral (Node and Cloudflare Workers): no hashing here.
 *
 * Helicone stores a proxy key (`sk-helicone-proxy-...`) as
 * `encode(pgsodium.crypto_pwhash_str(key), 'hex')`: the hex of libsodium's
 * Argon2id string (`$argon2id$v=19$m=65536,t=2,p=1$<salt>$<hash>`, from
 * OPSLIMIT_INTERACTIVE = 2 and MEMLIMIT_INTERACTIVE = 64 MiB), NUL-padded to
 * crypto_pwhash_STRBYTES (128 bytes). The hashing itself is libsodium:
 * sodiumPool.ts in jawn and web; the worker asks jawn (it cannot compile
 * WebAssembly at runtime).
 */

/** crypto_pwhash_STRBYTES: pgsodium returns the string NUL-padded to this. */
export const PWHASH_STRBYTES = 128;

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

/** The stored column value for libsodium's hash string (as pgsodium returns it). */
export function encodeStoredHash(text: string): string {
  const encoded = new TextEncoder().encode(text);
  if (encoded.length >= PWHASH_STRBYTES) {
    throw new Error("Encoded proxy-key hash exceeds crypto_pwhash_STRBYTES");
  }
  const padded = new Uint8Array(PWHASH_STRBYTES);
  padded.set(encoded);
  return toHex(padded);
}

/** libsodium's hash string from the stored column value; null if it is not one. */
export function decodeStoredHash(storedHex: string | null | undefined): string | null {
  if (!storedHex || storedHex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(storedHex)) {
    return null;
  }
  const bytes = new Uint8Array(storedHex.length / 2);
  for (let i = 0; i < bytes.length; i++) {
    bytes[i] = parseInt(storedHex.slice(i * 2, i * 2 + 2), 16);
  }
  const end = bytes.indexOf(0);
  const text = new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end));
  return /^\$argon2(id|i)\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+\$[A-Za-z0-9+/]+$/.test(text)
    ? text
    : null;
}

/** SHA-256 hex of a presented key: the negative cache never holds a key. */
export async function keyFingerprint(key: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key));
  return toHex(new Uint8Array(digest));
}

/**
 * Presented proxy keys that failed verification, by SHA-256, for a short TTL:
 * a flood of forged keys costs one Argon2 hash per distinct key per TTL.
 * Bounded in size (oldest entries go first).
 */
export class NegativeKeyCache {
  private entries = new Map<string, number>();

  constructor(
    private readonly ttlMs = 60_000,
    private readonly maxEntries = 10_000,
    private readonly now: () => number = () => Date.now()
  ) {}

  async has(key: string): Promise<boolean> {
    const fingerprint = await keyFingerprint(key);
    const expiresAt = this.entries.get(fingerprint);
    if (expiresAt === undefined) {
      return false;
    }
    if (expiresAt <= this.now()) {
      this.entries.delete(fingerprint);
      return false;
    }
    return true;
  }

  async add(key: string): Promise<void> {
    const fingerprint = await keyFingerprint(key);
    this.entries.delete(fingerprint);
    this.entries.set(fingerprint, this.now() + this.ttlMs);
    while (this.entries.size > this.maxEntries) {
      const oldest = this.entries.keys().next().value as string;
      this.entries.delete(oldest);
    }
  }

  /** Forget a key (it was just created, so it now verifies). */
  async evict(key: string): Promise<void> {
    this.entries.delete(await keyFingerprint(key));
  }

  size(): number {
    return this.entries.size;
  }
}
