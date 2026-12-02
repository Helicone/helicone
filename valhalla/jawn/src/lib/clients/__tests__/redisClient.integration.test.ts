/**
 * Integration tests for Jawn's caching and Redis client code.
 *
 * Requires a running Valkey (7.2+) or Redis instance with TLS for integration
 * sections. Set REDIS_HOST and NODE_EXTRA_CA_CERTS to enable.
 *
 * Uses the production redisClient singleton — no mocking. The CI workflow
 * sets NODE_EXTRA_CA_CERTS so Node trusts the self-signed cert and the
 * production `tls: {}` works as-is.
 */

import { randomBytes } from "crypto";

// Key for staticMemCache's encrypt/decrypt, read through SecretManager.
process.env.REQUEST_CACHE_KEY = randomBytes(32).toString("hex");

// --- Imports: uses the real production redisClient singleton (no mock) ---

import { redisClient } from "../../clients/redisClient";
import {
  InMemoryCache,
  encrypt,
  decrypt,
  storeInCache,
  getFromCache,
  getAndStoreInCache,
} from "../../cache/staticMemCache";
import { KVCache } from "../../cache/kvCache";
import { ok, err } from "../../../packages/common/result";
import { hashAuth } from "../../../utils/hash";
import { consumeFixedWindow } from "../../../utils/fixedWindowRateLimit";
import { checkOrgRateLimit } from "../../../managers/evaluator/orgRateLimit";
import {
  PI_SESSION_TTL_MS,
  createPendingPiSession,
  hashPiSessionId,
  linkPiSession,
  redeemPiSession,
} from "../../stores/piSessionStore";

// piSessionStore also writes to Postgres; only its Redis calls are under test.
jest.mock("../../shared/db/dbExecute", () => ({ dbExecute: jest.fn() }));
import { dbExecute } from "../../shared/db/dbExecute";
const mockDbExecute = dbExecute as jest.MockedFunction<typeof dbExecute>;

const REDIS_HOST = process.env.REDIS_HOST;

if (!REDIS_HOST) {
  console.warn(
    "REDIS_HOST not set, skipping Valkey/Redis integration tests. " +
      "Set REDIS_HOST (and NODE_EXTRA_CA_CERTS for TLS) to enable them."
  );
}

/**
 * Type-safe accessor for the Redis client inside integration tests.
 * Throws a clear message if the client is unexpectedly null, rather than
 * emitting 18 cryptic "Cannot read properties of null" errors.
 */
function getClient(): NonNullable<typeof redisClient> {
  if (!redisClient)
    throw new Error("redisClient is null. is REDIS_HOST set?");
  return redisClient;
}

afterAll(async () => {
  if (redisClient) {
    // KEYS is O(n) and blocks the event loop — acceptable here because this runs
    // in an isolated CI container with a handful of test keys. Do NOT copy this
    // pattern into production code; use SCAN or explicit key tracking instead.
    const testKeys = await redisClient.keys("test:*");
    if (testKeys.length > 0) await redisClient.del(...testKeys);
    await redisClient.quit();
  }
});

describe("InMemoryCache (staticMemCache.ts)", () => {
  let cache: InMemoryCache;

  beforeEach(() => {
    cache = new InMemoryCache(5);
  });

  it("stores and retrieves a value", () => {
    cache.set("key1", { name: "test" }, 10_000);
    expect(cache.get("key1")).toEqual({ name: "test" });
  });

  it("returns null for a missing key", () => {
    expect(cache.get("nonexistent")).toBeNull();
  });

  it("returns null and evicts after TTL expires", async () => {
    cache.set("short", "value", 50); // 50ms TTL
    expect(cache.get("short")).toBe("value");

    await new Promise((r) => setTimeout(r, 200)); // Wide margin to avoid CI flakiness
    expect(cache.get("short")).toBeNull();
  });

  it("evicts the oldest entry when maxEntries is exceeded", () => {
    // Fill to capacity (5)
    for (let i = 0; i < 5; i++) {
      cache.set(`k${i}`, i, 60_000);
    }
    expect(cache.get("k0")).toBe(0);
    expect(cache.get("k4")).toBe(4);

    cache.set("k5", 5, 60_000);
    expect(cache.get("k0")).toBeNull();
    expect(cache.get("k5")).toBe(5);
  });

  it("delete removes a key", () => {
    cache.set("del", "bye", 60_000);
    expect(cache.get("del")).toBe("bye");
    cache.delete("del");
    expect(cache.get("del")).toBeNull();
  });

  it("handles overwriting the same key", () => {
    cache.set("dup", "first", 60_000);
    cache.set("dup", "second", 60_000);
    expect(cache.get("dup")).toBe("second");
  });
});

describe("encrypt / decrypt (staticMemCache.ts)", () => {
  it("encrypts and decrypts a simple string", async () => {
    const plaintext = "hello world";
    const encrypted = await encrypt(plaintext);

    expect(encrypted).toHaveProperty("iv");
    expect(encrypted).toHaveProperty("content");
    expect(encrypted.iv).not.toBe(plaintext);
    expect(encrypted.content).not.toBe(plaintext);

    const decrypted = await decrypt(encrypted);
    expect(decrypted).toBe(plaintext);
  });

  it("encrypts and decrypts a JSON payload", async () => {
    const payload = JSON.stringify({
      orgId: "org_123",
      apiKey: "sk-abc",
      nested: { features: ["cache", "ratelimit"] },
    });

    const encrypted = await encrypt(payload);
    const decrypted = await decrypt(encrypted);
    expect(decrypted).toBe(payload);
    expect(JSON.parse(decrypted)).toEqual(JSON.parse(payload));
  });

  it("produces different ciphertexts for the same input (random IV)", async () => {
    const text = "determinism check";
    const e1 = await encrypt(text);
    const e2 = await encrypt(text);

    // IVs and ciphertexts should differ
    expect(e1.iv).not.toBe(e2.iv);
    expect(e1.content).not.toBe(e2.content);

    // But both decrypt to the same value
    expect(await decrypt(e1)).toBe(text);
    expect(await decrypt(e2)).toBe(text);
  });

  it("fails to decrypt with corrupted ciphertext", async () => {
    const encrypted = await encrypt("secret");
    encrypted.content = "0000" + encrypted.content.slice(4);

    await expect(decrypt(encrypted)).rejects.toThrow();
  });
});

const describeIfRedis = REDIS_HOST ? describe : describe.skip;

describeIfRedis("KVCache (kvCache.ts) — production subsystem", () => {
  let kvCache: KVCache;
  const suffix = Math.random().toString(36).slice(2, 10);

  beforeEach(() => {
    kvCache = new KVCache(2000);
  });

  it("set and get: round-trips a JSON object through memory + Redis", async () => {
    const key = `test:kv:${suffix}:basic`;
    const value = { org: "helicone", count: 42, tags: ["a", "b"] };

    await kvCache.set(key, value);
    const result = await kvCache.get<typeof value>(key);

    expect(result).toEqual(value);
  });

  it("get returns null for a non-existent key", async () => {
    const result = await kvCache.get("test:kv:nonexistent:" + suffix);
    expect(result).toBeNull();
  });

  it("reads Redis once on a cold get, then serves from memory", async () => {
    const key = `test:kv:${suffix}:memhit`;
    await kvCache.set(key, "memory-first");

    // set() also fills this instance's memory, so read with a cold instance.
    const coldCache = new KVCache(2000);
    const getSpy = jest.spyOn(getClient(), "get");

    try {
      expect(await coldCache.get(key)).toBe("memory-first");
      expect(getSpy).toHaveBeenCalledTimes(1);

      expect(await coldCache.get(key)).toBe("memory-first");
      expect(getSpy).toHaveBeenCalledTimes(1);
    } finally {
      getSpy.mockRestore();
    }
  });

  it("handles complex nested objects", async () => {
    const key = `test:kv:${suffix}:nested`;
    const complex = {
      users: [{ id: 1, name: "Alice" }],
      metadata: { version: 2, flags: { beta: true } },
    };

    await kvCache.set(key, complex);
    const result = await kvCache.get<typeof complex>(key);
    expect(result).toEqual(complex);
  });

  it("a fresh KVCache instance retrieves value from Redis (cold memory)", async () => {
    const key = `test:kv:${suffix}:cold`;
    await kvCache.set(key, "persisted-in-redis");

    // Create a brand-new KVCache instance (empty memory layer)
    const freshCache = new KVCache(5000);
    const result = await freshCache.get(key);
    expect(result).toBe("persisted-in-redis");
  });
});

describeIfRedis(
  "storeInCache / getFromCache / getAndStoreInCache — production encrypted cache subsystem",
  () => {
    // storeInCache also fills a process-wide memory cache that getFromCache
    // reads first, and it swallows Redis errors. So these tests check Valkey
    // directly, and seed Valkey directly to force the Redis read path.
    const suffix = Math.random().toString(36).slice(2, 10);
    const usedHashes: string[] = [];

    async function valkeyKey(key: string): Promise<string> {
      const hashed = await hashAuth(key);
      usedHashes.push(hashed);
      return hashed;
    }

    async function readFromValkey(key: string): Promise<string | null> {
      const raw = await getClient().get(await valkeyKey(key));
      return raw === null ? null : decrypt(JSON.parse(raw));
    }

    async function seedValkey(key: string, value: string): Promise<void> {
      const encrypted = JSON.stringify(await encrypt(value));
      await getClient().set(await valkeyKey(key), encrypted, "EX", 60);
    }

    afterAll(async () => {
      if (usedHashes.length > 0) await getClient().del(...usedHashes);
    });

    it("storeInCache writes the encrypted value to Valkey with a TTL", async () => {
      const key = `test:store:${suffix}:basic`;
      const value = "provider-key-abc123";

      await storeInCache(key, value, 60);

      const hashed = await valkeyKey(key);
      const raw = await getClient().get(hashed);
      expect(raw).not.toBeNull();
      expect(raw).not.toContain(value);
      expect(await readFromValkey(key)).toBe(value);
      const ttl = await getClient().ttl(hashed);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(60);
    });

    it("getFromCache reads from Valkey on a memory miss", async () => {
      const key = `test:store:${suffix}:cold`;
      const jsonValue = JSON.stringify({ apiKey: "sk-test", orgId: "org_x" });
      await seedValkey(key, jsonValue);

      expect(await getFromCache(key)).toBe(jsonValue);
    });

    it("getFromCache returns null for a key that was never stored", async () => {
      const result = await getFromCache(`test:store:${suffix}:missing`);
      expect(result).toBeNull();
    });

    it("getAndStoreInCache: stores the first result in Valkey and reuses it", async () => {
      const key = `test:gas:${suffix}:first`;
      let callCount = 0;

      const fn = async () => {
        callCount++;
        return ok({ name: "computed", n: 1 });
      };

      const result1 = await getAndStoreInCache(key, fn, 60);
      expect(result1.error).toBeNull();
      expect(result1.data).toEqual({ name: "computed", n: 1 });
      expect(callCount).toBe(1);
      expect(JSON.parse((await readFromValkey(key))!)).toEqual({
        name: "computed",
        n: 1,
      });

      const result2 = await getAndStoreInCache(key, fn, 60);
      expect(result2.data).toEqual({ name: "computed", n: 1 });
      expect(callCount).toBe(1);
    });

    it("getAndStoreInCache: serves a Valkey-only value without calling fn", async () => {
      const key = `test:gas:${suffix}:cold`;
      await seedValkey(key, JSON.stringify({ name: "from-valkey" }));
      const fn = jest.fn(async () => ok({ name: "computed" }));

      const result = await getAndStoreInCache(key, fn, 60);
      expect(result.data).toEqual({ name: "from-valkey" });
      expect(fn).not.toHaveBeenCalled();
    });

    it("getAndStoreInCache: does not cache errors", async () => {
      const key = `test:gas:${suffix}:err`;
      let callCount = 0;

      const fn = async () => {
        callCount++;
        return err<string, string>("something went wrong");
      };

      const result1 = await getAndStoreInCache<string, string>(key, fn, 60);
      expect(result1.error).toBe("something went wrong");
      expect(await readFromValkey(key)).toBeNull();

      const result2 = await getAndStoreInCache<string, string>(key, fn, 60);
      expect(result2.error).toBe("something went wrong");
      expect(callCount).toBe(2);
    });

    it("getAndStoreInCache: round-trips string values through Valkey", async () => {
      const key = `test:gas:${suffix}:str`;
      await getAndStoreInCache(key, async () => ok("just-a-string-value"), 60);
      const stored = await readFromValkey(key);

      // A cold reader (value only in Valkey) must unwrap the string the same way.
      const coldKey = `test:gas:${suffix}:str-cold`;
      await seedValkey(coldKey, stored!);
      const fn = jest.fn(async () => ok("computed"));
      const result = await getAndStoreInCache(coldKey, fn, 60);
      expect(result.data).toBe("just-a-string-value");
      expect(fn).not.toHaveBeenCalled();
    });
  }
);

describeIfRedis(
  "Fixed-window rate limiter (fixedWindowRateLimit.ts) — production subsystem",
  () => {
    const suffix = Math.random().toString(36).slice(2, 10);
    const usedKeys: string[] = [];
    const key = (name: string) => {
      const k = `test:fw:${suffix}:${name}`;
      usedKeys.push(`rl:fixed:${k}`);
      return k;
    };

    afterAll(async () => {
      if (usedKeys.length > 0) await getClient().del(...usedKeys);
    });

    it("counts in Valkey and rejects past the limit", async () => {
      const k = key("limit");
      expect(await consumeFixedWindow(k, 2, 60_000)).toBe(true);
      expect(await consumeFixedWindow(k, 2, 60_000)).toBe(true);
      expect(await consumeFixedWindow(k, 2, 60_000)).toBe(false);

      // The count lives in Valkey, not the per-process memory fallback.
      expect(await getClient().get(`rl:fixed:${k}`)).toBe("3");
      const pttl = await getClient().pttl(`rl:fixed:${k}`);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(60_000);
    });

    it("allows again once the window expires", async () => {
      const k = key("reset");
      expect(await consumeFixedWindow(k, 1, 300)).toBe(true);
      expect(await consumeFixedWindow(k, 1, 300)).toBe(false);

      await new Promise((r) => setTimeout(r, 600));
      expect(await consumeFixedWindow(k, 1, 300)).toBe(true);
    });
  }
);

describeIfRedis(
  "Org rate limiter (orgRateLimit.ts) — MULTI/EXEC production subsystem",
  () => {
    const bucket = `test-${Math.random().toString(36).slice(2, 10)}`;
    const pattern = `jawn:org-rl:${bucket}:*`;

    afterAll(async () => {
      const keys = await getClient().keys(pattern);
      if (keys.length > 0) await getClient().del(...keys);
    });

    it("shares the count across instances and blocks past the limit, per org", async () => {
      // A long window keeps the test clear of a window rollover.
      const windowSeconds = 3600;
      const params = { bucket, limit: 3, windowSeconds };
      const windowIndex = Math.floor(Date.now() / (windowSeconds * 1000));
      const orgAKey = `jawn:org-rl:${bucket}:org-a:${windowIndex}`;

      // Hits from another Jawn instance. A misread EXEC reply would fall
      // back to this process's memory and start again at 1.
      await getClient().set(orgAKey, "2");

      const r1 = await checkOrgRateLimit({ ...params, orgId: "org-a" });
      const r2 = await checkOrgRateLimit({ ...params, orgId: "org-a" });
      expect(r1).toEqual({ allowed: true, count: 3, limit: 3 });
      expect(r2).toEqual({ allowed: false, count: 4, limit: 3 });

      const other = await checkOrgRateLimit({ ...params, orgId: "org-b" });
      expect(other).toEqual({ allowed: true, count: 1, limit: 3 });

      const ttl = await getClient().ttl(orgAKey);
      expect(ttl).toBeGreaterThan(0);
      expect(ttl).toBeLessThanOrEqual(windowSeconds + 1);
    });
  }
);

describeIfRedis(
  "PI device-link sessions (piSessionStore.ts) — production subsystem",
  () => {
    const usedHashes: string[] = [];

    beforeEach(() => {
      mockDbExecute.mockReset();
    });

    afterAll(async () => {
      const keys = usedHashes.flatMap((h) => [`pi:pending:${h}`, `pi:user:${h}`]);
      if (keys.length > 0) await getClient().del(...keys);
    });

    async function newSession() {
      const sessionId = await createPendingPiSession();
      const hash = hashPiSessionId(sessionId);
      usedHashes.push(hash);
      return { sessionId, hash };
    }

    it("createPendingPiSession stores the pending marker with a PX TTL", async () => {
      const { hash } = await newSession();

      expect(await getClient().get(`pi:pending:${hash}`)).toBe("1");
      const pttl = await getClient().pttl(`pi:pending:${hash}`);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(PI_SESSION_TTL_MS);
    });

    it("linkPiSession claims the pending id only once", async () => {
      mockDbExecute.mockResolvedValue({ data: [], error: null });
      const { sessionId, hash } = await newSession();
      const params = { sessionId, organizationId: "org-1", userId: "user-1" };

      expect((await linkPiSession(params)).error).toBeNull();
      expect(await getClient().get(`pi:pending:${hash}`)).toBeNull();
      expect(await getClient().get(`pi:user:${hash}`)).toBe("user-1");

      const second = await linkPiSession(params);
      expect(second.error).toBe("Session not found or expired");
      expect(mockDbExecute).toHaveBeenCalledTimes(1);
    });

    it("redeemPiSession returns the linked user once", async () => {
      mockDbExecute.mockResolvedValue({ data: [], error: null });
      const { sessionId, hash } = await newSession();
      await linkPiSession({ sessionId, organizationId: "org-1", userId: "user-1" });

      mockDbExecute.mockResolvedValue({
        data: [{ organization_id: "org-1" }],
        error: null,
      });
      const redeemed = await redeemPiSession(sessionId);
      expect(redeemed.error).toBeNull();
      expect(redeemed.data).toEqual({ organizationId: "org-1", userId: "user-1" });
      expect(await getClient().get(`pi:user:${hash}`)).toBeNull();

      // Even if the DB row were still there, the Valkey key is gone.
      expect((await redeemPiSession(sessionId)).error).toBe("Session not found");
    });
  }
);

describeIfRedis(
  "HTTP API Rate Limiter — Lua script commands (ratelimitter.ts pattern)",
  () => {
    const suffix = Math.random().toString(36).slice(2, 10);

    // Mirrors the rate-limit-redis Lua pattern used by ratelimitter.ts:
    // INCR a key, set PEXPIRE on first hit, return [current count, ttl]
    const RATE_LIMIT_LUA_SCRIPT = `
      local current = redis.call('INCR', KEYS[1])
      if current == 1 then
        redis.call('PEXPIRE', KEYS[1], ARGV[1])
      end
      local ttl = redis.call('PTTL', KEYS[1])
      return {current, ttl}
    `;

    it("SCRIPT LOAD + EVALSHA: loads and executes the rate-limit Lua script", async () => {
      const sha = (await getClient().script(
        "LOAD",
        RATE_LIMIT_LUA_SCRIPT
      )) as string;

      expect(sha).toMatch(/^[0-9a-f]{40}$/);

      const key = `test:rl:${suffix}:lua`;
      const windowMs = "5000"; // 5s window

      // First call: INCR to 1, PEXPIRE set
      const result1 = (await getClient().evalsha(sha, 1, key, windowMs)) as [
        number,
        number,
      ];

      expect(result1[0]).toBe(1); // count = 1
      expect(result1[1]).toBeGreaterThan(0); // TTL is positive
      expect(result1[1]).toBeLessThanOrEqual(5000);

      // Second call: INCR to 2, PEXPIRE not re-set
      const result2 = (await getClient().evalsha(sha, 1, key, windowMs)) as [
        number,
        number,
      ];

      expect(result2[0]).toBe(2); // count = 2
      expect(result2[1]).toBeGreaterThan(0);
    });

    it("EVALSHA with non-existent SHA returns NOSCRIPT error", async () => {
      const fakeSha = "0000000000000000000000000000000000000000";
      const key = `test:rl:${suffix}:noscript`;

      await expect(
        getClient().evalsha(fakeSha, 1, key, "1000")
      ).rejects.toThrow(/NOSCRIPT/);
    });

    it("PEXPIRE sets millisecond TTL on a key", async () => {
      const key = `test:rl:${suffix}:pexpire`;
      await getClient().set(key, "value");
      const result = await getClient().pexpire(key, 3000);
      expect(result).toBe(1); // 1 = success

      const pttl = await getClient().pttl(key);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(3000);
    });

    it("INCR + PTTL: atomic increment with TTL inspection", async () => {
      const key = `test:rl:${suffix}:incr`;

      // Set initial value with TTL
      await getClient().set(key, "0", "PX", 5000);

      const val1 = await getClient().incr(key);
      expect(val1).toBe(1);

      const val2 = await getClient().incr(key);
      expect(val2).toBe(2);

      const pttl = await getClient().pttl(key);
      expect(pttl).toBeGreaterThan(0);
      expect(pttl).toBeLessThanOrEqual(5000);
    });
  }
);

describeIfRedis(
  "Usage Limit Cache — GET/SET EX commands (UsageLimitManager.ts pattern)",
  () => {
    const suffix = Math.random().toString(36).slice(2, 10);

    it("SET EX + GET: stores and retrieves a cached usage limit result", async () => {
      const key = `test:usage:${suffix}:basic`;
      const value = JSON.stringify({ count: 42, limit: 100, remaining: 58 });

      await getClient().set(key, value, "EX", 60);
      const retrieved = await getClient().get(key);

      expect(retrieved).toBe(value);
      expect(JSON.parse(retrieved!)).toEqual({
        count: 42,
        limit: 100,
        remaining: 58,
      });
    });

    it("SET EX respects TTL (key expires)", async () => {
      const key = `test:usage:${suffix}:ttl`;
      await getClient().set(key, "expires-soon", "EX", 1);

      const immediate = await getClient().get(key);
      expect(immediate).toBe("expires-soon");

      await new Promise((r) => setTimeout(r, 1500)); // Wide margin to avoid CI flakiness
      const expired = await getClient().get(key);
      expect(expired).toBeNull();
    });

    it("GET returns null for non-existent key (cache miss path)", async () => {
      const result = await getClient().get(
        `test:usage:${suffix}:nonexistent`
      );
      expect(result).toBeNull();
    });
  }
);

describeIfRedis(
  "RedisStore (rate-limit-redis) — production sendCommand interface smoke test",
  () => {
    /**
     * Exercises the exact sendCommand interface used by ratelimitter.ts:
     *   new RedisStore({ sendCommand: (...args) => redisClient.call(...args) })
     *
     * This is the highest-signal compatibility check because rate-limit-redis
     * uses SCRIPT LOAD + EVALSHA internally — the least trivially-compatible
     * Redis commands in the Valkey context.
     */
    it("RedisStore increment/decrement/resetKey work against Valkey", async () => {
      const { RedisStore } = require("rate-limit-redis");

      const store = new RedisStore({
        prefix: "test:rlstore:",
        // @ts-expect-error - Known issue: the `call` function is not present in @types/ioredis
        sendCommand: (...args: string[]) => getClient().call(...args),
      });

      // init() is normally called by express-rate-limit; it sets windowMs
      store.init({ windowMs: 60_000 });

      const suffix = Math.random().toString(36).slice(2, 10);
      const testKey = `smoke_${suffix}`;

      // Simulate hitting the rate limiter — increment should return totalHits
      const incrResult = await store.increment(testKey);
      expect(incrResult).toHaveProperty("totalHits");
      expect(incrResult.totalHits).toBe(1);
      expect(incrResult).toHaveProperty("resetTime");

      // Second hit
      const incrResult2 = await store.increment(testKey);
      expect(incrResult2.totalHits).toBe(2);

      // Decrement (used when a request is allowed but later fails)
      await store.decrement(testKey);
      const afterDecr = await store.increment(testKey);
      expect(afterDecr.totalHits).toBe(2); // was 2, decremented to 1, incremented back to 2

      // Reset the key entirely
      await store.resetKey(testKey);
      const afterReset = await store.increment(testKey);
      expect(afterReset.totalHits).toBe(1); // back to 1 after reset
    });
  }
);
