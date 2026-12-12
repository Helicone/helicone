/**
 * Helicone proxy-key hashes, computed in the app instead of by pgsodium.
 *
 * Helicone stores a proxy key (`sk-helicone-proxy-...`) as
 * `encode(pgsodium.crypto_pwhash_str(key), 'hex')`: the hex of libsodium's
 * Argon2 password-hash string (`$argon2id$v=19$m=65536,t=2,p=1$<salt>$<hash>`),
 * NUL-padded to crypto_pwhash_STRBYTES (128 bytes). Experiential's database
 * (POSTGRES_BACKEND=experiential) has no pgsodium, so jawn, web and the worker
 * hash new keys and verify presented keys here, byte-compatible with the
 * hashes already stored: a key hashed by pgsodium verifies here, and a key
 * hashed here verifies with pgsodium's crypto_pwhash_str_verify.
 *
 * The Argon2 primitive is injected: Node (jawn, web) passes hash-wasm, the
 * worker passes @noble/hashes (Cloudflare Workers refuse to compile WASM from
 * bytes at runtime).
 */

export type Argon2Variant = "argon2id" | "argon2i";

export interface Argon2Params {
  variant: Argon2Variant;
  /** Memory in KiB (libsodium's memlimit / 1024). */
  memoryKiB: number;
  iterations: number;
  parallelism: number;
  hashLength: number;
}

export type Argon2Function = (
  password: Uint8Array,
  salt: Uint8Array,
  params: Argon2Params
) => Promise<Uint8Array>;

/**
 * At most `concurrency` hashes at a time; the rest wait in arrival order (none
 * is refused). One Argon2 hash at pgsodium's parameters holds 64 MiB, so an
 * unbounded burst under a CPU-throttled pod (slow hashes, overlapping
 * requests) multiplies that by the number in flight and gets the process
 * OOM-killed; bounded, the memory is `concurrency` x 64 MiB whatever the load.
 */
export function boundedArgon2(
  inner: Argon2Function,
  concurrency = 1
): Argon2Function {
  if (!Number.isInteger(concurrency) || concurrency < 1) {
    throw new Error("Argon2 concurrency must be a positive integer");
  }
  let active = 0;
  const waiting: Array<() => void> = [];
  const release = () => {
    active--;
    const next = waiting.shift();
    if (next) {
      active++;
      next();
    }
  };
  return async (password, salt, params) => {
    if (active < concurrency) {
      active++;
    } else {
      await new Promise<void>((resolve) => waiting.push(resolve));
    }
    try {
      return await inner(password, salt, params);
    } finally {
      release();
    }
  };
}

/** Parses a concurrency setting (env), falling back to 1 when unset or invalid. */
export function argon2Concurrency(value: string | undefined): number {
  const parsed = value === undefined ? NaN : Number(value);
  return Number.isInteger(parsed) && parsed >= 1 && parsed <= 16 ? parsed : 1;
}

/** crypto_pwhash_STRBYTES: pgsodium returns the string NUL-padded to this. */
export const PWHASH_STRBYTES = 128;
const SALT_BYTES = 16;
const HASH_BYTES = 32;

/** libsodium's crypto_pwhash_OPSLIMIT_INTERACTIVE / MEMLIMIT_INTERACTIVE. */
export const PGSODIUM_DEFAULT_PARAMS: Argon2Params = {
  variant: "argon2id",
  memoryKiB: 65536,
  iterations: 2,
  parallelism: 1,
  hashLength: HASH_BYTES,
};

// Bounds on parameters read from a stored hash, so a corrupt row cannot make
// a verification allocate gigabytes or spin for minutes.
const MAX_MEMORY_KiB = 262144;
const MAX_ITERATIONS = 16;

const B64 = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/";

function base64NoPad(bytes: Uint8Array): string {
  let out = "";
  let i = 0;
  for (; i + 2 < bytes.length; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63] + B64[n & 63];
  }
  const rest = bytes.length - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63];
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    out += B64[(n >> 18) & 63] + B64[(n >> 12) & 63] + B64[(n >> 6) & 63];
  }
  return out;
}

function fromBase64NoPad(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9+/]*$/.test(text) || text.length % 4 === 1) {
    return null;
  }
  const out: number[] = [];
  let buffer = 0;
  let bits = 0;
  for (let i = 0; i < text.length; i++) {
    buffer = (buffer << 6) | B64.indexOf(text[i]);
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      out.push((buffer >> bits) & 0xff);
    }
  }
  // libsodium refuses non-canonical trailing bits.
  if (bits > 0 && (buffer & ((1 << bits) - 1)) !== 0) {
    return null;
  }
  return new Uint8Array(out);
}

function toHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

function fromHex(hex: string): Uint8Array | null {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex)) {
    return null;
  }
  const out = new Uint8Array(hex.length / 2);
  for (let i = 0; i < out.length; i++) {
    out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
  }
  return out;
}

function constantTimeEqual(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) {
    return false;
  }
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a[i] ^ b[i];
  }
  return diff === 0;
}

export interface ParsedPwhash {
  params: Argon2Params;
  salt: Uint8Array;
  hash: Uint8Array;
}

/** Parses libsodium's encoded hash string; null when it is not one. */
export function parsePwhashString(encoded: string): ParsedPwhash | null {
  const match =
    /^\$(argon2id|argon2i)\$v=19\$m=(\d{1,10}),t=(\d{1,10}),p=(\d{1,3})\$([A-Za-z0-9+/]+)\$([A-Za-z0-9+/]+)$/.exec(
      encoded
    );
  if (!match) {
    return null;
  }
  const params: Argon2Params = {
    variant: match[1] as Argon2Variant,
    memoryKiB: Number(match[2]),
    iterations: Number(match[3]),
    parallelism: Number(match[4]),
    hashLength: 0,
  };
  const salt = fromBase64NoPad(match[5]);
  const hash = fromBase64NoPad(match[6]);
  if (
    !salt ||
    !hash ||
    salt.length < 8 ||
    hash.length < 16 ||
    params.parallelism !== 1 ||
    params.iterations < 1 ||
    params.iterations > MAX_ITERATIONS ||
    params.memoryKiB < 8 ||
    params.memoryKiB > MAX_MEMORY_KiB
  ) {
    return null;
  }
  params.hashLength = hash.length;
  return { params, salt, hash };
}

export function encodePwhashString(
  params: Argon2Params,
  salt: Uint8Array,
  hash: Uint8Array
): string {
  return (
    `$${params.variant}$v=19$m=${params.memoryKiB},t=${params.iterations},p=${params.parallelism}` +
    `$${base64NoPad(salt)}$${base64NoPad(hash)}`
  );
}

/**
 * The stored column value for a new key: hex of the libsodium string, NUL-padded
 * to 128 bytes, exactly what `encode(pgsodium.crypto_pwhash_str($1), 'hex')`
 * returned.
 */
export async function hashProxyKey(
  proxyKey: string,
  argon2: Argon2Function,
  randomBytes: (length: number) => Uint8Array = (length) =>
    crypto.getRandomValues(new Uint8Array(length))
): Promise<string> {
  const params = PGSODIUM_DEFAULT_PARAMS;
  const salt = randomBytes(SALT_BYTES);
  const hash = await argon2(new TextEncoder().encode(proxyKey), salt, params);
  const encoded = new TextEncoder().encode(encodePwhashString(params, salt, hash));
  if (encoded.length >= PWHASH_STRBYTES) {
    throw new Error("Encoded proxy-key hash exceeds crypto_pwhash_STRBYTES");
  }
  const padded = new Uint8Array(PWHASH_STRBYTES);
  padded.set(encoded);
  return toHex(padded);
}

/**
 * pgsodium.crypto_pwhash_str_verify(decode(stored, 'hex'), key): false for any
 * malformed stored value, never an exception.
 */
export async function verifyProxyKey(
  proxyKey: string,
  storedHex: string | null | undefined,
  argon2: Argon2Function
): Promise<boolean> {
  if (!storedHex) {
    return false;
  }
  const bytes = fromHex(storedHex);
  if (!bytes) {
    return false;
  }
  const end = bytes.indexOf(0);
  const encoded = new TextDecoder().decode(end === -1 ? bytes : bytes.subarray(0, end));
  const parsed = parsePwhashString(encoded);
  if (!parsed) {
    return false;
  }
  const computed = await argon2(
    new TextEncoder().encode(proxyKey),
    parsed.salt,
    parsed.params
  );
  return constantTimeEqual(computed, parsed.hash);
}
