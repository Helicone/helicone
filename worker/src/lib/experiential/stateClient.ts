/**
 * Experiential's state service: where this worker's rate-limit buckets, tier
 * log and response cache live once they leave Durable Objects and Workers KV.
 *
 * Experiential side: explabs/api/routes/helicone_state.py over
 * explabs/helicone/state_service.py (token buckets in MemoryDB with the exact
 * BucketRateLimiterDO arithmetic, Helicone's cache slots on its own Valkey).
 * Server to server: `Authorization: Bearer EXPERIENTIAL_STATE_SECRET`.
 *
 * Each piece moves under its own mode (worker vars, read by name):
 *
 * - EXPERIENTIAL_RATE_LIMIT_MODE: `off` (the Durable Object alone, today),
 *   `shadow` (the object decides; the same call with the same instant runs on
 *   Experiential after the response and is compared; Experiential's bucket is
 *   overwritten with the object's state when it was new or disagreed, which is
 *   the warm start), `experiential` (Experiential decides; the object runs the
 *   same call after the response and is overwritten on disagreement, so a
 *   rollback to `shadow` or `off` resumes from current counts).
 * - EXPERIENTIAL_CACHE_MODE: `off` (CACHE_KV), `dual` (reads from CACHE_KV,
 *   saves to both, Experiential's slots read and compared after the response),
 *   `experiential` (reads Experiential, a slot it lacks read from CACHE_KV
 *   until the KV horizon passes; saves to Experiential only).
 * - EXPERIENTIAL_TIER_LIMIT_MODE: `off` (InMemoryRateLimiter DO) or
 *   `experiential`.
 *
 * Every Experiential call is bounded (STATE_TIMEOUT_MS). A failure in a mode
 * where Experiential decides falls back to the Cloudflare state, which keeps
 * receiving every operation in those modes, so a fallback never starts from
 * stale counts.
 */
import type {
  BucketRequest,
  BucketResponse,
  BucketState,
} from "../durable-objects/BucketRateLimiterDO";

export type RateLimitMode = "off" | "shadow" | "experiential";
export type CacheMode = "off" | "dual" | "experiential";
export type TierMode = "off" | "experiential";

export const STATE_TIMEOUT_MS = 1_500;

export interface StateEnv {
  url: string | null;
  secret: string | null;
  rateLimitMode: RateLimitMode;
  cacheMode: CacheMode;
  tierMode: TierMode;
  /** Preview only: answer the shadow's verdict in a response header. */
  shadowHeader: boolean;
}

function read(env: object, name: string): string | undefined {
  const value: unknown = Reflect.get(env, name);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

export function stateEnv(env: object): StateEnv {
  const url = read(env, "EXPERIENTIAL_STATE_URL") ?? null;
  const secret = read(env, "EXPERIENTIAL_STATE_SECRET") ?? null;
  const configured = url !== null && secret !== null;
  const pick = <T extends string>(name: string, allowed: readonly T[]): T => {
    const value = read(env, name);
    return configured && value && (allowed as readonly string[]).includes(value)
      ? (value as T)
      : allowed[0];
  };
  return {
    url,
    secret,
    rateLimitMode: pick("EXPERIENTIAL_RATE_LIMIT_MODE", [
      "off",
      "shadow",
      "experiential",
    ] as const),
    cacheMode: pick("EXPERIENTIAL_CACHE_MODE", [
      "off",
      "dual",
      "experiential",
    ] as const),
    tierMode: pick("EXPERIENTIAL_TIER_LIMIT_MODE", [
      "off",
      "experiential",
    ] as const),
    shadowHeader: read(env, "EXPERIENTIAL_STATE_SHADOW_HEADER") === "true",
  };
}

export interface StateBucketAnswer extends BucketResponse {
  state: { tokens: number; lastRefillMs: number; policyHash: string };
  created: boolean;
}

export interface HeliconeCacheEntry {
  headers: Record<string, string>;
  latency: number;
  body: string[];
}

export interface CacheSlots {
  entries: (HeliconeCacheEntry | null)[];
  epoch: number;
  allowed: boolean;
}

export class StateClient {
  constructor(
    private readonly env: StateEnv,
    // Bound at call time: workerd refuses a detached `fetch` ("Illegal invocation").
    private readonly fetcher: typeof fetch = (input, init) => fetch(input, init)
  ) {}

  private async post<T>(path: string, body: unknown): Promise<T> {
    if (!this.env.url || !this.env.secret) {
      throw new Error("Experiential state service is not configured");
    }
    const response = await this.fetcher(
      `${this.env.url}/api/helicone/state/${path}`,
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${this.env.secret}`,
        },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(STATE_TIMEOUT_MS),
      }
    );
    if (!response.ok) {
      throw new Error(`Experiential state ${path} answered ${response.status}`);
    }
    return (await response.json()) as T;
  }

  async bucketConsume(
    name: string,
    req: BucketRequest,
    nowMs: number
  ): Promise<StateBucketAnswer> {
    const answer = await this.post<{
      allowed: boolean;
      limit: number;
      remaining: number;
      reset_seconds: number;
      state: { tokens: number; last_refill_ms: number; policy_hash: string };
      created: boolean;
    }>("bucket/consume", {
      name,
      capacity: req.capacity,
      window_seconds: req.windowSeconds,
      unit: req.unit,
      cost: req.cost,
      policy_string: req.policyString,
      check_only: req.checkOnly ?? false,
      now_ms: nowMs,
    });
    return {
      allowed: answer.allowed,
      limit: answer.limit,
      remaining: answer.remaining,
      resetSeconds: answer.reset_seconds,
      policy: req.policyString,
      state: {
        tokens: answer.state.tokens,
        lastRefillMs: answer.state.last_refill_ms,
        policyHash: answer.state.policy_hash,
      },
      created: answer.created,
    };
  }

  async bucketSet(
    name: string,
    state: { tokens: number; lastRefillMs: number; policyHash: string }
  ): Promise<void> {
    await this.post("bucket/set", {
      name,
      state: {
        tokens: state.tokens,
        last_refill_ms: state.lastRefillMs,
        policy_hash: state.policyHash,
      },
    });
  }

  async tier(
    heliconeOrgId: string,
    windowSeconds: number,
    maxCount: number,
    nowMs: number
  ): Promise<boolean> {
    const answer = await this.post<{ is_rate_limited: boolean }>("tier", {
      helicone_org_id: heliconeOrgId,
      window_seconds: windowSeconds,
      max_count: maxCount,
      now_ms: nowMs,
    });
    return answer.is_rate_limited;
  }

  async cacheRead(
    heliconeOrgId: string,
    digests: string[]
  ): Promise<CacheSlots> {
    return await this.post<CacheSlots>("cache/read", {
      helicone_org_id: heliconeOrgId,
      digests,
    });
  }

  async cacheWrite(
    heliconeOrgId: string,
    digest: string,
    entry: HeliconeCacheEntry,
    ttlSeconds: number,
    epoch: number
  ): Promise<number> {
    const answer = await this.post<{ result: number }>("cache/write", {
      helicone_org_id: heliconeOrgId,
      digest,
      ttl_seconds: ttlSeconds,
      epoch,
      entry,
    });
    return answer.result;
  }
}

/** The fields a shadow compares: what the caller sees. */
export function sameDecision(a: BucketResponse, b: BucketResponse): boolean {
  return (
    a.allowed === b.allowed &&
    a.remaining === b.remaining &&
    a.resetSeconds === b.resetSeconds &&
    a.limit === b.limit
  );
}

export function doState(
  req: BucketRequest,
  state: { tokens: number; lastRefillMs: number; policyHash: string }
): BucketState {
  return {
    tokens: state.tokens,
    lastRefillMs: state.lastRefillMs,
    capacity: req.capacity,
    windowSeconds: req.windowSeconds,
    unit: req.unit,
    policyHash: state.policyHash,
  };
}
