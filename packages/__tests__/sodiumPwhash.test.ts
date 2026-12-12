import { argon2idAsync } from "@noble/hashes/argon2";
import { nodeArgon2 } from "../common/proxyKeys/nodeArgon2";
import {
  Argon2Function,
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
