import {
  NegativeKeyCache,
  PWHASH_STRBYTES,
  decodeStoredHash,
  encodeStoredHash,
  keyFingerprint,
} from "../common/proxyKeys/sodiumPwhash";
import { PER_THREAD_BYTES, SodiumPool, poolSize } from "../common/proxyKeys/sodiumPool";
import { hashProxyKey, verifyProxyKey } from "../common/proxyKeys/nodeProxyKeys";
import * as sodiumPoolModule from "../common/proxyKeys/sodiumPool";

// Made by libsodium 1.0.20 (libsodium-wrappers-sumo 0.7.15):
// crypto_pwhash_str(key, OPSLIMIT_INTERACTIVE, MEMLIMIT_INTERACTIVE), NUL-padded
// to 128 bytes and hex-encoded, i.e. encode(pgsodium.crypto_pwhash_str(key), 'hex').
const KEY = "sk-helicone-proxy-aaaa-bbbb-1f0e2d3c-4b5a-4968-8776-655443322110";
const LIBSODIUM_HEX =
  "246172676f6e32696424763d3139246d3d36353533362c743d322c703d312471586f6c6a6b504879327066493558415766624e36512448374768753742506c7077494e65766c36615749422f4a31754e4f363931346435682f377636534b312b30" +
  "00".repeat(128 - 97);

jest.setTimeout(60_000);

describe("stored hash format (pgsodium's)", () => {
  it("round-trips libsodium's string through the NUL-padded hex column", () => {
    expect(LIBSODIUM_HEX.length).toBe(PWHASH_STRBYTES * 2);
    const text = decodeStoredHash(LIBSODIUM_HEX)!;
    expect(text).toMatch(/^\$argon2id\$v=19\$m=65536,t=2,p=1\$/);
    expect(encodeStoredHash(text)).toBe(LIBSODIUM_HEX);
  });

  it("refuses anything that is not one", () => {
    for (const bad of [null, "", "zz", "00", Buffer.from("plain text").toString("hex")]) {
      expect(decodeStoredHash(bad)).toBeNull();
    }
  });
});

describe("SodiumPool (libsodium in worker threads)", () => {
  const pool = new SodiumPool(2, 20_000, () => undefined);
  afterAll(() => pool.close());

  it("verifies a hash pgsodium's libsodium made, and only for its key", async () => {
    const stored = decodeStoredHash(LIBSODIUM_HEX)!;
    await expect(pool.verify(KEY, stored)).resolves.toBe(true);
    await expect(pool.verify(KEY + "x", stored)).resolves.toBe(false);
  });

  it("hashes at pgsodium's parameters", async () => {
    const text = await pool.hash(KEY);
    expect(text).toMatch(/^\$argon2id\$v=19\$m=65536,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    await expect(pool.verify(KEY, text)).resolves.toBe(true);
  });

  it("queues past its bound and answers every job (none refused)", async () => {
    const started = Date.now();
    const results = await Promise.all(Array.from({ length: 6 }, (_, i) => pool.hash(`k${i}`)));
    expect(results).toHaveLength(6);
    expect(new Set(results).size).toBe(6);
    expect(pool.queued()).toBe(0);
    expect(Date.now() - started).toBeLessThan(20_000);
  });

  it("times a job out of the queue rather than holding it forever", async () => {
    const tiny = new SodiumPool(1, 20, () => undefined);
    try {
      // Warm the one thread (startup counts as queue wait), then keep it busy.
      (tiny as any).queueTimeoutMs = 20_000;
      await tiny.hash("warm");
      (tiny as any).queueTimeoutMs = 20;
      const first = tiny.hash("a");
      await expect(tiny.hash("b")).rejects.toThrow("queue wait exceeded");
      await expect(first).resolves.toMatch(/^\$argon2id/);
    } finally {
      await tiny.close();
    }
  });
});

describe("pool size", () => {
  it("is min(CPUs, memory headroom / 80 MiB), at least 1, at most 8", () => {
    const mem = (headroom: number) => ({ limit: 1024 * 1024 * 1024, usage: 1024 * 1024 * 1024 - headroom });
    expect(poolSize({}, 4, mem(10 * PER_THREAD_BYTES)).size).toBe(4);
    expect(poolSize({}, 4, mem(2 * PER_THREAD_BYTES + 1)).size).toBe(2);
    expect(poolSize({}, 4, mem(PER_THREAD_BYTES / 2)).size).toBe(1);
    expect(poolSize({}, 64, mem(64 * PER_THREAD_BYTES)).size).toBe(8);
    expect(poolSize({ PROXY_KEY_HASH_CONCURRENCY: "3" }, 1, mem(0)).size).toBe(3);
    expect(poolSize({}, 2, null, 1024 * 1024 * 1024).reason).toContain("host");
  });
});

describe("NegativeKeyCache", () => {
  it("remembers a failed key by SHA-256 for its TTL, bounded, and evicts on create", async () => {
    let now = 0;
    const cache = new NegativeKeyCache(60_000, 2, () => now);
    await cache.add("a");
    expect(await cache.has("a")).toBe(true);
    expect((cache as any).entries.has("a")).toBe(false);
    expect((cache as any).entries.has(await keyFingerprint("a"))).toBe(true);
    now = 60_001;
    expect(await cache.has("a")).toBe(false);
    await cache.add("b");
    await cache.add("c");
    await cache.add("d");
    expect(cache.size()).toBe(2);
    expect(await cache.has("b")).toBe(false);
    await cache.evict("d");
    expect(await cache.has("d")).toBe(false);
  });
});

describe("nodeProxyKeys", () => {
  it("hashes in pgsodium's stored shape and a repeated forged key costs no second hash", async () => {
    const stored = await hashProxyKey(KEY);
    expect(stored.length).toBe(PWHASH_STRBYTES * 2);
    await expect(verifyProxyKey(KEY, stored)).resolves.toBe(true);
    await expect(verifyProxyKey(KEY, LIBSODIUM_HEX)).resolves.toBe(true);

    const pool = sodiumPoolModule.sodiumPool();
    const spy = jest.spyOn(pool, "verify");
    await expect(verifyProxyKey("sk-helicone-proxy-forged", stored)).resolves.toBe(false);
    await expect(verifyProxyKey("sk-helicone-proxy-forged", stored)).resolves.toBe(false);
    expect(spy).toHaveBeenCalledTimes(1);
    await expect(verifyProxyKey(KEY, "not-a-hash")).resolves.toBe(false);
    await pool.close();
  });
});
