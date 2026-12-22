import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../../src", () => ({
  hash: vi.fn((input: string) => Promise.resolve(`h_${input.length}`)),
}));
vi.mock("../../src/lib/safePut", () => ({ safePut: vi.fn() }));

import {
  kvKeyFromRequest,
  saveToCache,
} from "../../src/lib/util/cache/cacheFunctions";
import { safePut } from "../../src/lib/safePut";

function mockRequest() {
  const headers = new Headers({ Authorization: "Bearer test-key" });
  return {
    url: "https://api.openai.com/v1/chat/completions",
    requestWrapper: {
      unsafeGetBodyText: vi.fn().mockResolvedValue('{"model":"gpt-4"}'),
      getHeaders: vi.fn(() => headers),
      heliconeHeaders: { cacheHeaders: { cacheIgnoreKeys: null } },
    },
  } as any;
}

describe("cache core outcomes", () => {
  let storage: Map<string, any>;
  let kv: any;
  let request: any;

  const save = (over: Record<string, any> = {}) =>
    saveToCache({
      request,
      response: new Response('{"answer":"4"}'),
      responseBody: ['{"answer":"4"}'],
      responseLatencyMs: 1,
      cacheControl: "public, max-age=3600",
      settings: { bucketSize: 1 },
      cacheKv: kv,
      cacheSeed: null,
      organizationId: "org",
      ...over,
    });

  beforeEach(() => {
    storage = new Map();
    kv = {
      get: vi.fn(async (k: string) => storage.get(k) ?? null),
      put: vi.fn(async () => undefined),
    };
    request = mockRequest();
    vi.mocked(safePut).mockReset();
    vi.mocked(safePut).mockImplementation(async ({ keyName, value }: any) => {
      storage.set(keyName, JSON.parse(value));
      return { success: true };
    });
    vi.spyOn(console, "error").mockImplementation(() => undefined);
  });
  afterEach(() => vi.restoreAllMocks());

  it("full bucket is terminal: no put, single scan, no retry", async () => {
    const key = await kvKeyFromRequest(request, 0, null, "org");
    storage.set(key, { headers: {}, latency: 1, body: ["x"] });
    await expect(save()).resolves.toBe("full");
    expect(safePut).not.toHaveBeenCalled();
    expect(kv.get).toHaveBeenCalledTimes(1);
  });

  it.each(["public, max-age=0", "public, max-age=59", "public"])(
    "TTL KV cannot honour (%s) is skipped without KV traffic",
    async (cacheControl) => {
      await expect(save({ cacheControl })).resolves.toBe("skipped");
      expect(kv.get).not.toHaveBeenCalled();
      expect(safePut).not.toHaveBeenCalled();
    }
  );

  it("max-age=60 (KV minimum) saves", async () => {
    await expect(save({ cacheControl: "public, max-age=60" })).resolves.toBe(
      "saved"
    );
    expect(vi.mocked(safePut).mock.calls[0][0].options).toEqual({
      expirationTtl: 60,
    });
  });

  it.each([0, -5, NaN, 21, 1.5])(
    "invalid bucketSize %s is skipped without KV traffic",
    async (bucketSize) => {
      await expect(save({ settings: { bucketSize } })).resolves.toBe(
        "skipped"
      );
      expect(kv.get).not.toHaveBeenCalled();
      expect(safePut).not.toHaveBeenCalled();
    }
  );

  it("KV failure retries 5 attempts, sleeping only between them", async () => {
    vi.useFakeTimers();
    try {
      vi.mocked(safePut).mockResolvedValue({ success: false, error: "kv" });
      let done = false;
      const pending = save().then((r) => {
        done = true;
        return r;
      });
      // 1+2+4+8s of sleep between 5 attempts; a trailing sleep after
      // the final attempt would leave this unfinished at 15s.
      await vi.advanceTimersByTimeAsync(15_000);
      expect(done).toBe(true);
      await expect(pending).resolves.toBe("failed");
      expect(safePut).toHaveBeenCalledTimes(5);
      expect(vi.mocked(safePut).mock.calls[0][0].maxRetries).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

