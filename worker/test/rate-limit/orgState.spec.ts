/**
 * Per-organization state routing after authentication (src/lib/experiential/orgState.ts).
 */
import { describe, expect, it } from "vitest";
import { ORG_CUTOVER_KEY, resetOrgStageCache } from "../../src/lib/experiential/orgCutover";
import { orgStateResolver } from "../../src/lib/experiential/orgState";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";
class FakeKV {
  data = new Map<string, string>();
  gets = 0;
  async get(key: string) {
    this.gets += 1;
    return this.data.get(key) ?? null;
  }
}
const kv = () => new FakeKV() as unknown as KVNamespace & FakeKV;

describe("orgStateResolver (ProxyForwarder, after authentication)", () => {
  it("resolves the state per organization once, from its stage; an unmapped org keeps the env modes", async () => {
    resetOrgStageCache();
    const store = kv();
    store.data.set(ORG_CUTOVER_KEY(ORG), "ours");
    const env = {
      WALLET_KV: store,
      EXPERIENTIAL_ORG_CUTOVER_URL: "https://x.example",
      EXPERIENTIAL_ORG_CUTOVER_KEY: "k".repeat(32),
      CACHE_KV: kv(),
      EXPERIENTIAL_STATE_URL: "https://experiential.example",
      EXPERIENTIAL_STATE_SECRET: "s".repeat(40),
    } as unknown as Env;
    const ctx = { waitUntil: () => undefined } as unknown as ExecutionContext;
    const resolver = orgStateResolver(env, ctx, (s) => (s.rateLimitMode === "off" ? undefined : s.rateLimitMode));
    expect((await resolver.settings(ORG)).rateLimitMode).toBe("experiential");
    expect(await resolver.bucketRouting(OTHER)).toBeUndefined();
    expect((await resolver.settings(OTHER)).cacheMode).toBe("off");
    await resolver.settings(ORG);
    await resolver.cacheStore(ORG);
    expect(store.gets).toBe(2);
    expect(await resolver.cacheStore(ORG)).toBe(await resolver.cacheStore(ORG));
  });
});
