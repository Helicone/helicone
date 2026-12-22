import { createClient } from "@supabase/supabase-js";
import { hash } from "../../..";
import { HeliconeProxyRequest } from "../../models/HeliconeProxyRequest";
import {
  ClickhouseClientWrapper,
  RequestResponseRMT,
} from "../../db/ClickhouseWrapper";
import { Database } from "../../../../supabase/database.types";
import { safePut } from "../../safePut";
import { DBLoggable } from "../../dbLogger/DBLoggable";
import { RESPONSE_CACHE_KEY_VERSION } from "./cacheKeys";
const CACHE_BACKOFF_RETRIES = 5;

// Cloudflare KV rejects expirationTtl values below 60 seconds.
export const MIN_KV_EXPIRATION_TTL = 60;
export const MAX_BUCKET_SIZE = 20;

/**
 * Discriminated outcome of a cache save. Only "failed" is an error:
 * "full" (bucket has no free slot) and "skipped" (sub-60s TTL or
 * invalid bucket size) are terminal, expected outcomes that must not
 * be retried or reported as failures.
 */
export type SaveToCacheOutcome = "saved" | "full" | "skipped" | "failed";

function isValidBucketSize(bucketSize: number): boolean {
  return (
    Number.isInteger(bucketSize) &&
    bucketSize >= 1 &&
    bucketSize <= MAX_BUCKET_SIZE
  );
}

function isGoogleAuthHeader(value: string): boolean {
  if (typeof value !== "string") {
    return false;
  }

  return value.split(" ").some((part) => part.startsWith("ya29."));
}

function tryGetBodyAndRemoveKeys(text: string, ignoreKeys: string[]): string {
  try {
    const json = JSON.parse(text);
    for (const key of ignoreKeys) {
      delete json[key];
    }
    return JSON.stringify(json);
  } catch {
    return text;
  }
}

/**
 * Response cache key. Scoped to the authenticated organization so two
 * tenants sending identical requests (same body, no per-tenant header in the
 * hash, e.g. Google OAuth or gateway-injected keys) can never read each
 * other's cached responses. The version prefix abandons pre-scoping entries.
 */
export async function kvKeyFromRequest(
  request: HeliconeProxyRequest,
  freeIndex: number,
  cacheSeed: string | null,
  organizationId: string
): Promise<string> {
  if (!organizationId) {
    throw new Error("Response cache requires an organization id");
  }
  const headers = new Headers();
  for (const [key, value] of request.requestWrapper.getHeaders().entries()) {
    if (key.toLowerCase().startsWith("helicone-cache")) {
      headers.set(key, value);
    }
    if (key.toLowerCase() === "helicone-auth") {
      headers.set(key, value);
    }
    if (key.toLowerCase() === "authorization" && !isGoogleAuthHeader(value)) {
      headers.set(key, value);
    }
  }
  const ignoreKeys =
    request.requestWrapper.heliconeHeaders.cacheHeaders.cacheIgnoreKeys ?? [];

  // TODO: change to use safelyGetBody
  const body = tryGetBodyAndRemoveKeys(
    await request.requestWrapper.unsafeGetBodyText(),
    ignoreKeys
  );

  const digest = await hash(
    (cacheSeed ?? "") +
      request.url +
      body +
      JSON.stringify([...headers.entries()]) +
      (freeIndex >= 1 ? freeIndex.toString() : "")
  );
  return `${RESPONSE_CACHE_KEY_VERSION}:${organizationId}:${digest}`;
}

interface SaveToCacheOptions {
  request: HeliconeProxyRequest;
  response: Response;
  responseBody: string[];
  responseLatencyMs: number;
  cacheControl: string;
  settings: { bucketSize: number };
  cacheKv: KVNamespace;
  cacheSeed: string | null;
  organizationId: string;
}

async function trySaveToCache(
  options: SaveToCacheOptions,
  expirationTtl: number
): Promise<SaveToCacheOutcome> {
  try {
    const {
      request,
      response,
      responseBody,
      settings,
      cacheKv,
      cacheSeed,
      organizationId,
    } = options;
        const { freeIndexes } = await getMaxCachedResponses(
      request,
      settings,
      cacheKv,
      cacheSeed,
      organizationId
    );
    if (freeIndexes.length > 0) {
      const result = await safePut({
        // Retries are handled by saveToCacheBackoff; do not retry
        // again inside safePut.
        maxRetries: 0,
        key: cacheKv,
        keyName: await kvKeyFromRequest(
          request,
          freeIndexes[0],
          cacheSeed,
          organizationId
        ),
        value: JSON.stringify({
          headers: Object.fromEntries(response.headers.entries()),
          latency: options.responseLatencyMs,
          body: responseBody,
        }),
        options: {
          expirationTtl,
        },
      });
      if (!result.success) {
        console.error("Error saving to cache:", result.error);
      }
      return result.success ? "saved" : "failed";
    } else {
      // Bucket is full: a terminal, expected outcome.
      return "full";
    }
  } catch (error) {
    console.error("Error saving to cache:", error);
    return "failed";
  }
}

async function saveToCacheBackoff(
  options: SaveToCacheOptions,
  expirationTtl: number
): Promise<SaveToCacheOutcome> {
  for (let i = 0; i < CACHE_BACKOFF_RETRIES; i++) {
    const outcome = await trySaveToCache(options, expirationTtl);
    // Only genuine failures are retried; "saved" and the terminal
    // "full" outcome return immediately.
    if (outcome !== "failed") return outcome;
    if (i < CACHE_BACKOFF_RETRIES - 1) {
      await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** i));
    }
  }
  return "failed";
}

export async function saveToCache(
  options: SaveToCacheOptions
): Promise<SaveToCacheOutcome> {
  if (!isValidBucketSize(options.settings.bucketSize)) {
    return "skipped";
  }
  const maxAgeMatch = options.cacheControl?.match(/max-age=(-?\d+)/);
  const expirationTtl = maxAgeMatch ? parseInt(maxAgeMatch[1], 10) : 0;
  // KV rejects expirationTtl below 60s, so a shorter TTL can never be
  // stored; skip it instead of retrying a doomed write.
  if (expirationTtl < MIN_KV_EXPIRATION_TTL) {
    return "skipped";
  }
  return await saveToCacheBackoff(options, expirationTtl);
}

export async function getCachedResponse(
  request: HeliconeProxyRequest,
  settings: { bucketSize: number },
  cacheKv: KVNamespace,
  cacheSeed: string | null,
  organizationId: string
): Promise<Response | null> {
  if (!isValidBucketSize(settings.bucketSize)) {
    return null;
  }
  const CACHE_TIMEOUT = 2000;

  try {
    const { requests: requestCaches, freeIndexes } = (await Promise.race([
      getMaxCachedResponses(
        request,
        settings,
        cacheKv,
        cacheSeed,
        organizationId
      ),
      new Promise((resolve, reject) =>
        setTimeout(() => reject(new Error("Cache timeout")), CACHE_TIMEOUT)
      ),
    ])) as {
      requests: {
        headers: Record<string, string>;
        latency: number;
        body: string[];
      }[];
      freeIndexes: number[];
    };

    if (freeIndexes.length > 0) {
      return null;
    } else {
      const cacheIdx = Math.floor(Math.random() * requestCaches.length);
      const randomCache = requestCaches[cacheIdx];
      const cachedResponseHeaders = new Headers(randomCache.headers);
      cachedResponseHeaders.append("Helicone-Cache", "HIT");
      cachedResponseHeaders.append(
        "Helicone-Cache-Bucket-Idx",
        cacheIdx.toString()
      );
      cachedResponseHeaders.append(
        "Helicone-Cache-Latency",
        randomCache.latency ? randomCache.latency.toString() : "0"
      );

      const cachedStream = new ReadableStream({
        start(controller) {
          let index = 0;
          const encoder = new TextEncoder();
          function pushChunk() {
            if (index < randomCache.body.length) {
              const chunk = encoder.encode(randomCache.body[index]);
              controller.enqueue(chunk);
              index++;
              pushChunk();
            } else {
              controller.close();
            }
          }
          pushChunk();
        },

        cancel() {
          console.log("Stream canceled");
        },
      });

      return new Response(cachedStream, {
        headers: cachedResponseHeaders,
      });
    }
  } catch (error) {
    console.error("Error fetching cache:", error);
    return null;
  }
}

async function getMaxCachedResponses(
  request: HeliconeProxyRequest,
  { bucketSize: bucketSize }: { bucketSize: number },
  cacheKv: KVNamespace,
  cacheSeed: string | null,
  organizationId: string
) {
  const previouslyCachedReqs = await Promise.all(
    Array.from(Array(bucketSize).keys()).map(async (idx) => {
      const requestCache = await kvKeyFromRequest(
        request,
        idx,
        cacheSeed,
        organizationId
      );
      return cacheKv.get<{
        headers: Record<string, string>;
        latency: number;
        body: string[];
      }>(requestCache, { type: "json" });
    })
  );

  return {
    requests: previouslyCachedReqs.filter((r) => r !== null) as {
      headers: Record<string, string>;
      latency: number;
      body: string[];
    }[],
    freeIndexes: previouslyCachedReqs
      .map((_r, idx) => idx)
      .filter((idx) => previouslyCachedReqs[idx] === null),
  };
}
