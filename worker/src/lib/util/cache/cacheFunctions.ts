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
/**
 * The per-slot digest, from plain values. Experiential computes the same value
 * (explabs/helicone/cache_parity.py `slot_digest`); both replay the shared
 * vectors in test/experiential/state/helicone_cache_vectors.json.
 */
export async function responseCacheDigest(params: {
  cacheSeed: string | null;
  url: string;
  bodyText: string;
  headers: Headers;
  ignoreKeys: string[];
  freeIndex: number;
}): Promise<string> {
  const keyHeaders = new Headers();
  for (const [key, value] of params.headers.entries()) {
    if (key.toLowerCase().startsWith("helicone-cache")) {
      keyHeaders.set(key, value);
    }
    if (key.toLowerCase() === "helicone-auth") {
      keyHeaders.set(key, value);
    }
    if (key.toLowerCase() === "authorization" && !isGoogleAuthHeader(value)) {
      keyHeaders.set(key, value);
    }
  }
  const body = tryGetBodyAndRemoveKeys(params.bodyText, params.ignoreKeys);
  return await hash(
    (params.cacheSeed ?? "") +
      params.url +
      body +
      JSON.stringify([...keyHeaders.entries()]) +
      (params.freeIndex >= 1 ? params.freeIndex.toString() : "")
  );
}

export async function kvKeyFromRequest(
  request: HeliconeProxyRequest,
  freeIndex: number,
  cacheSeed: string | null,
  organizationId: string
): Promise<string> {
  if (!organizationId) {
    throw new Error("Response cache requires an organization id");
  }
  const digest = await responseCacheDigest({
    cacheSeed,
    url: `${request.url}`,
    // TODO: change to use safelyGetBody
    bodyText: await request.requestWrapper.unsafeGetBodyText(),
    headers: request.requestWrapper.getHeaders(),
    ignoreKeys:
      request.requestWrapper.heliconeHeaders.cacheHeaders.cacheIgnoreKeys ?? [],
    freeIndex,
  });
  return `${RESPONSE_CACHE_KEY_VERSION}:${organizationId}:${digest}`;
}

export interface CachedEntry {
  headers: Record<string, string>;
  latency: number;
  body: string[];
}

/**
 * Where a bucket's slots live: Workers KV (CACHE_KV, today) or Experiential's
 * store while the cache moves (experiential/cacheStores.ts). Keys are always
 * this file's KV keys, `v2:<org>:<slot digest>`.
 */
export interface CacheSlotStore {
  read(keys: string[]): Promise<(CachedEntry | null)[]>;
  write(
    key: string,
    entry: CachedEntry,
    expirationTtl: number
  ): Promise<boolean>;
}

export class KvSlotStore implements CacheSlotStore {
  constructor(private readonly kv: KVNamespace) {}

  async read(keys: string[]): Promise<(CachedEntry | null)[]> {
    return await Promise.all(
      keys.map((key) => this.kv.get<CachedEntry>(key, { type: "json" }))
    );
  }

  async write(
    key: string,
    entry: CachedEntry,
    expirationTtl: number
  ): Promise<boolean> {
    const result = await safePut({
      key: this.kv,
      keyName: key,
      value: JSON.stringify(entry),
      options: { expirationTtl },
    });
    if (!result.success) {
      console.error("Error saving to cache:", result.error);
    }
    return result.success;
  }
}

function slotStore(store: KVNamespace | CacheSlotStore): CacheSlotStore {
  return "read" in store && "write" in store ? store : new KvSlotStore(store);
}

interface SaveToCacheOptions {
  request: HeliconeProxyRequest;
  response: Response;
  responseBody: string[];
  responseLatencyMs: number;
  cacheControl: string;
  settings: { bucketSize: number };
  cacheKv: KVNamespace | CacheSlotStore;
  cacheSeed: string | null;
  organizationId: string;
}

async function trySaveToCache(options: SaveToCacheOptions): Promise<boolean> {
  try {
    const {
      request,
      response,
      responseBody,
      cacheControl,
      settings,
      cacheKv,
      cacheSeed,
      organizationId,
    } = options;
    const expirationTtl = cacheControl.includes("max-age=")
      ? parseInt(cacheControl.split("max-age=")[1])
      : 0;
    const { freeIndexes } = await getMaxCachedResponses(
      request,
      settings,
      cacheKv,
      cacheSeed,
      organizationId
    );
    if (freeIndexes.length > 0) {
      return await slotStore(cacheKv).write(
        await kvKeyFromRequest(
          request,
          freeIndexes[0],
          cacheSeed,
          organizationId
        ),
        {
          headers: Object.fromEntries(response.headers.entries()),
          latency: options.responseLatencyMs,
          body: responseBody,
        },
        expirationTtl
      );
    } else {
      return false;
    }
  } catch (error) {
    console.error("Error saving to cache:", error);
    return false;
  }
}

async function saveToCacheBackoff(
  options: SaveToCacheOptions
): Promise<boolean> {
  for (let i = 0; i < CACHE_BACKOFF_RETRIES; i++) {
    const result = await trySaveToCache(options);
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 1000 * 2 ** i));
  }
  return false;
}

export async function saveToCache(
  options: SaveToCacheOptions
): Promise<boolean> {
  return await saveToCacheBackoff(options);
}

export async function getCachedResponse(
  request: HeliconeProxyRequest,
  settings: { bucketSize: number },
  cacheKv: KVNamespace | CacheSlotStore,
  cacheSeed: string | null,
  organizationId: string
): Promise<Response | null> {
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
  cacheKv: KVNamespace | CacheSlotStore,
  cacheSeed: string | null,
  organizationId: string
) {
  const keys = await Promise.all(
    Array.from(Array(bucketSize).keys()).map((idx) =>
      kvKeyFromRequest(request, idx, cacheSeed, organizationId)
    )
  );
  const previouslyCachedReqs = await slotStore(cacheKv).read(keys);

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
