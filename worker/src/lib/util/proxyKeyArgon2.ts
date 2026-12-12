/**
 * The Argon2 primitive for the worker: @noble/hashes (pure JavaScript). Cloudflare
 * Workers refuse to compile WASM from bytes at runtime, so hash-wasm (jawn, web)
 * cannot run here. A verification costs a few seconds of CPU, paid once per key
 * per AUTH_CACHE_TTL_SECONDS (getProviderKeyFromProxyCache caches the result).
 */
import { argon2iAsync, argon2idAsync } from "@noble/hashes/argon2";
import { Argon2Function } from "../../../../packages/common/proxyKeys/sodiumPwhash";

export const workerArgon2: Argon2Function = async (password, salt, params) => {
  const options = {
    t: params.iterations,
    m: params.memoryKiB,
    p: params.parallelism,
    dkLen: params.hashLength,
  };
  return params.variant === "argon2id"
    ? await argon2idAsync(password, salt, options)
    : await argon2iAsync(password, salt, options);
};
