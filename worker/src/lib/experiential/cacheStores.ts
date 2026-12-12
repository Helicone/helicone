/**
 * The response cache's slot stores while CACHE_KV moves to Experiential.
 *
 * Keys stay this worker's own KV keys (`v2:<org>:<slot digest>`, see
 * util/cache/cacheFunctions.ts): Experiential stores each slot under the same
 * digest (behind its capture, zero-data-retention, verification and erasure
 * gates), so the bucket rule (a HIT only when every slot is filled, a random
 * slot answers, a save fills the first free one) runs here unchanged on either
 * store, and Experiential's gateway reads the same entries after the traffic
 * moves.
 *
 * - `dual`: CACHE_KV answers; every save goes to both; Experiential's slots are
 *   read after the response and compared (filled or free, per slot).
 * - `experiential`: Experiential answers; a slot it does not hold is read from
 *   CACHE_KV (entries saved before the switch, until the longest TTL passes);
 *   saves go to Experiential only.
 */
import type { CacheSlotStore, CachedEntry } from "../util/cache/cacheFunctions";
import { KvSlotStore } from "../util/cache/cacheFunctions";
import type { CacheMode, StateClient } from "./stateClient";

function parseKey(key: string): { org: string; digest: string } {
  const [version, org, digest] = key.split(":");
  if (version !== "v2" || !org || !digest) {
    throw new Error("unexpected response cache key");
  }
  return { org, digest };
}

/** Experiential's store: one read for the whole bucket, the epoch kept for the save. */
export class ExperientialSlotStore implements CacheSlotStore {
  private epochs = new Map<string, number>();

  constructor(private readonly client: StateClient) {}

  async read(keys: string[]): Promise<(CachedEntry | null)[]> {
    if (keys.length === 0) {
      return [];
    }
    const parsed = keys.map(parseKey);
    const slots = await this.client.cacheRead(
      parsed[0].org,
      parsed.map((p) => p.digest)
    );
    for (const p of parsed) {
      this.epochs.set(p.org, slots.epoch);
    }
    return slots.entries;
  }

  async write(
    key: string,
    entry: CachedEntry,
    expirationTtl: number
  ): Promise<boolean> {
    const { org, digest } = parseKey(key);
    const result = await this.client.cacheWrite(
      org,
      digest,
      entry,
      expirationTtl,
      this.epochs.get(org) ?? 0
    );
    return result === 1;
  }
}

/** CACHE_KV decides; Experiential receives every save and is compared on every read. */
export class DualSlotStore implements CacheSlotStore {
  constructor(
    private readonly kv: KvSlotStore,
    private readonly ours: ExperientialSlotStore,
    private readonly waitUntil: (work: Promise<unknown>) => void
  ) {}

  async read(keys: string[]): Promise<(CachedEntry | null)[]> {
    const primary = await this.kv.read(keys);
    this.waitUntil(
      this.ours
        .read(keys)
        .then((theirs) => {
          const same = theirs.every(
            (entry, i) => (entry === null) === (primary[i] === null)
          );
          if (!same) {
            console.log(
              JSON.stringify({
                cf_state: "cache_slots_differ",
                kv: primary.map((e) => (e === null ? 0 : 1)).join(""),
                experiential: theirs.map((e) => (e === null ? 0 : 1)).join(""),
              })
            );
          }
        })
        .catch((error) =>
          console.error("[cf-state] cache shadow read failed", error)
        )
    );
    return primary;
  }

  async write(
    key: string,
    entry: CachedEntry,
    expirationTtl: number
  ): Promise<boolean> {
    // Experiential refuses a save without its current erasure epoch: read it first.
    this.waitUntil(
      this.ours
        .read([key])
        .then(() => this.ours.write(key, entry, expirationTtl))
        .catch((error) =>
          console.error("[cf-state] cache shadow save failed", error)
        )
    );
    return await this.kv.write(key, entry, expirationTtl);
  }
}

/** Experiential decides; CACHE_KV fills the slots it does not hold, read only. */
export class FallbackSlotStore implements CacheSlotStore {
  constructor(
    private readonly ours: ExperientialSlotStore,
    private readonly kv: KvSlotStore
  ) {}

  async read(keys: string[]): Promise<(CachedEntry | null)[]> {
    let entries: (CachedEntry | null)[];
    try {
      entries = await this.ours.read(keys);
    } catch (error) {
      console.error(
        "[cf-state] Experiential cache read failed; reading CACHE_KV",
        error
      );
      return await this.kv.read(keys);
    }
    const missing = keys.filter((_, i) => entries[i] === null);
    if (missing.length === 0) {
      return entries;
    }
    const older = await this.kv.read(missing);
    let next = 0;
    return entries.map((entry) => (entry === null ? older[next++] : entry));
  }

  async write(
    key: string,
    entry: CachedEntry,
    expirationTtl: number
  ): Promise<boolean> {
    return await this.ours.write(key, entry, expirationTtl);
  }
}

/** The store this request's cache uses, by mode (one per request: it holds the epoch). */
export function responseCacheStore(
  kv: KVNamespace,
  mode: CacheMode,
  client: StateClient,
  waitUntil: (work: Promise<unknown>) => void
): CacheSlotStore {
  const kvStore = new KvSlotStore(kv);
  switch (mode) {
    case "off":
      return kvStore;
    case "dual":
      return new DualSlotStore(
        kvStore,
        new ExperientialSlotStore(client),
        waitUntil
      );
    case "experiential":
      return new FallbackSlotStore(new ExperientialSlotStore(client), kvStore);
  }
}
