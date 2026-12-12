import { argon2idAsync } from "@noble/hashes/argon2";
import { nodeArgon2 } from "../common/proxyKeys/nodeArgon2";
import {
  Argon2Function,
  argon2Concurrency,
  boundedArgon2,
  PWHASH_STRBYTES,
  hashProxyKey,
  parsePwhashString,
  verifyProxyKey,
} from "../common/proxyKeys/sodiumPwhash";

// Made by libsodium 1.0.20 (libsodium-wrappers-sumo 0.7.15):
// crypto_pwhash_str(key, OPSLIMIT_INTERACTIVE, MEMLIMIT_INTERACTIVE), NUL-padded
// to 128 bytes and hex-encoded, i.e. encode(pgsodium.crypto_pwhash_str(key), 'hex').
const KEY = "sk-helicone-proxy-aaaa-bbbb-1f0e2d3c-4b5a-4968-8776-655443322110";
const LIBSODIUM_HEX =
  "246172676f6e32696424763d3139246d3d36353533362c743d322c703d312471586f6c6a6b504879327066493558415766624e36512448374768753742506c7077494e65766c36615749422f4a31754e4f363931346435682f377636534b312b30" +
  "00".repeat(128 - 97);

const nobleArgon2: Argon2Function = (password, salt, params) =>
  argon2idAsync(password, salt, {
    t: params.iterations,
    m: params.memoryKiB,
    p: params.parallelism,
    dkLen: params.hashLength,
  });

jest.setTimeout(60_000);

describe("proxy-key hashes compatible with pgsodium", () => {
  it("fixture is a 128-byte padded libsodium string", () => {
    expect(LIBSODIUM_HEX.length).toBe(PWHASH_STRBYTES * 2);
  });

  it("verifies a libsodium hash with the Node primitive", async () => {
    await expect(verifyProxyKey(KEY, LIBSODIUM_HEX, nodeArgon2)).resolves.toBe(true);
    await expect(verifyProxyKey(KEY + "x", LIBSODIUM_HEX, nodeArgon2)).resolves.toBe(false);
  });

  it("verifies a libsodium hash with the worker primitive", async () => {
    await expect(verifyProxyKey(KEY, LIBSODIUM_HEX, nobleArgon2)).resolves.toBe(true);
  });

  it("hashes in libsodium's exact shape and verifies its own hash", async () => {
    const stored = await hashProxyKey(KEY, nodeArgon2);
    expect(stored.length).toBe(PWHASH_STRBYTES * 2);
    const text = Buffer.from(stored, "hex").toString("utf8").replace(/\0+$/, "");
    expect(text).toMatch(/^\$argon2id\$v=19\$m=65536,t=2,p=1\$[A-Za-z0-9+/]{22}\$[A-Za-z0-9+/]{43}$/);
    await expect(verifyProxyKey(KEY, stored, nodeArgon2)).resolves.toBe(true);
    await expect(verifyProxyKey("other", stored, nodeArgon2)).resolves.toBe(false);
  });

  it("refuses malformed or abusive stored values without throwing", async () => {
    for (const stored of [null, "", "zz", "00", Buffer.from("$argon2id$v=19$m=99999999,t=2,p=1$qXoljkPHy2pfI5XAWfbN6Q$H7Ghu7BPlpwINevl6aWIB/J1uNO6914d5h/7v6SK1+0").toString("hex")]) {
      await expect(verifyProxyKey(KEY, stored, nodeArgon2)).resolves.toBe(false);
    }
    expect(parsePwhashString("$argon2d$v=19$m=65536,t=2,p=1$qXoljkPHy2pfI5XAWfbN6Q$H7Ghu7BPlpwINevl6aWIB/J1uNO6914d5h/7v6SK1+0")).toBeNull();
  });
});

describe("boundedArgon2", () => {
  it("runs at most `concurrency` hashes at once, in arrival order, refusing none", async () => {
    let active = 0;
    let peak = 0;
    const order: number[] = [];
    const slow: Argon2Function = async (password) => {
      active++;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 5));
      order.push(password[0]);
      active--;
      return new Uint8Array(32);
    };
    const bounded = boundedArgon2(slow, 2);
    const params = { variant: "argon2id" as const, memoryKiB: 8, iterations: 1, parallelism: 1, hashLength: 32 };
    const results = await Promise.all(
      Array.from({ length: 20 }, (_, i) => bounded(new Uint8Array([i]), new Uint8Array(16), params))
    );
    expect(results).toHaveLength(20);
    expect(peak).toBe(2);
    expect(order.slice(0, 2).sort()).toEqual([0, 1]);
    expect(order).toHaveLength(20);
  });

  it("releases its slot when a hash fails", async () => {
    let calls = 0;
    const flaky: Argon2Function = async () => {
      calls++;
      if (calls === 1) throw new Error("boom");
      return new Uint8Array(32);
    };
    const bounded = boundedArgon2(flaky, 1);
    const params = { variant: "argon2id" as const, memoryKiB: 8, iterations: 1, parallelism: 1, hashLength: 32 };
    await expect(bounded(new Uint8Array([1]), new Uint8Array(16), params)).rejects.toThrow("boom");
    await expect(bounded(new Uint8Array([2]), new Uint8Array(16), params)).resolves.toHaveLength(32);
  });

  it("reads its bound from configuration, defaulting to 1", () => {
    expect(argon2Concurrency(undefined)).toBe(1);
    expect(argon2Concurrency("3")).toBe(3);
    expect(argon2Concurrency("0")).toBe(1);
    expect(argon2Concurrency("lots")).toBe(1);
  });
});
