/**
 * The Argon2 primitive for Node (jawn, web): hash-wasm, compiled once per
 * process. Not for the Cloudflare worker, which cannot compile WASM from bytes
 * (worker/src/lib/util/proxyKeyArgon2.ts uses @noble/hashes instead).
 */
import { argon2i, argon2id } from "hash-wasm";
import { Argon2Function, argon2Concurrency, boundedArgon2 } from "./sodiumPwhash";

const hashWasmArgon2: Argon2Function = async (password, salt, params) => {
  const options = {
    password,
    salt,
    iterations: params.iterations,
    memorySize: params.memoryKiB,
    parallelism: params.parallelism,
    hashLength: params.hashLength,
    outputType: "binary" as const,
  };
  return params.variant === "argon2id"
    ? await argon2id(options)
    : await argon2i(options);
};

/**
 * Bounded to PROXY_KEY_HASH_CONCURRENCY hashes at a time (default 1): each holds
 * 64 MiB (pgsodium's crypto_pwhash_MEMLIMIT_INTERACTIVE), so the process's
 * extra memory is that times the bound, however many requests arrive.
 */
export const nodeArgon2: Argon2Function = boundedArgon2(
  hashWasmArgon2,
  argon2Concurrency(process.env.PROXY_KEY_HASH_CONCURRENCY)
);
