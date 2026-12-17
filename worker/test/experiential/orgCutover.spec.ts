/**
 * Per-organization canary stages (src/lib/experiential/orgCutover.ts).
 */
import { beforeEach, describe, expect, it } from "vitest";
import {
  ORG_CUTOVER_KEY,
  orgCutoverSignature,
  orgStage,
  parseStage,
  parseWorkerOrgs,
  resetOrgStageCache,
  sinkModeForStage,
  stateEnvForOrg,
  stateEnvForStage,
  syncOrgCutovers,
} from "../../src/lib/experiential/orgCutover";
import {
  experientialLogEnv,
  sinkModeForOrg,
} from "../../src/lib/experiential/ExperientialLogSink";
import type { StateEnv } from "../../src/lib/experiential/stateClient";

const ORG = "11111111-1111-4111-8111-111111111111";
const OTHER = "22222222-2222-4222-8222-222222222222";

class FakeKV {
  data = new Map<string, string>();
  gets = 0;
  failGet = false;
  async get(key: string): Promise<string | null> {
    this.gets += 1;
    if (this.failGet) throw new Error("kv down");
    return this.data.get(key) ?? null;
  }
  async put(key: string, value: string) {
    this.data.set(key, value);
  }
  async delete(key: string) {
    this.data.delete(key);
  }
  async list({ prefix }: { prefix: string }) {
    return {
      keys: [...this.data.keys()].filter((k) => k.startsWith(prefix)).map((name) => ({ name })),
      list_complete: true,
      cursor: undefined,
    };
  }
}
const kv = () => new FakeKV() as unknown as KVNamespace & FakeKV;

const STATE: StateEnv = {
  url: "https://experiential.example",
  secret: "s".repeat(40),
  rateLimitMode: "off",
  cacheMode: "off",
  tierMode: "off",
  shadowHeader: false,
};

beforeEach(() => resetOrgStageCache());

describe("stages", () => {
  it("only dual, ours_reads and ours are stages; anything else is helicone", () => {
    expect(parseStage("dual")).toBe("dual");
    expect(parseStage("ours_reads")).toBe("ours_reads");
    expect(parseStage("ours")).toBe("ours");
    for (const v of [null, undefined, "", "helicone", "OURS", "both", 1]) {
      expect(parseStage(v)).toBeNull();
    }
  });

  it("the log sink: unchanged without a stage; dual and ours_reads add Experiential; ours is Experiential only", () => {
    for (const base of ["sqs", "both", "experiential"] as const) {
      expect(sinkModeForStage(base, null)).toBe(base);
      expect(sinkModeForStage(base, "ours")).toBe("experiential");
    }
    expect(sinkModeForStage("sqs", "dual")).toBe("both");
    expect(sinkModeForStage("sqs", "ours_reads")).toBe("both");
    expect(sinkModeForStage("experiential", "dual")).toBe("experiential");
  });

  it("state: only ours moves every piece to Experiential, and only when the service is configured", () => {
    expect(stateEnvForStage(STATE, null)).toBe(STATE);
    expect(stateEnvForStage(STATE, "dual")).toBe(STATE);
    expect(stateEnvForStage(STATE, "ours_reads")).toBe(STATE);
    expect(stateEnvForStage(STATE, "ours")).toMatchObject({
      rateLimitMode: "experiential",
      cacheMode: "experiential",
      tierMode: "experiential",
    });
    const unconfigured = { ...STATE, url: null };
    expect(stateEnvForStage(unconfigured, "ours")).toBe(unconfigured);
  });
});

describe("orgStage (WALLET_KV)", () => {
  it("reads org_cutover:<org> once per isolate TTL; an absent key is helicone", async () => {
    const store = kv();
    store.data.set(ORG_CUTOVER_KEY(ORG), "ours");
    expect(await orgStage(store, ORG.toUpperCase(), 0)).toBe("ours");
    expect(await orgStage(store, ORG, 1_000)).toBe("ours");
    expect(store.gets).toBe(1);
    expect(await orgStage(store, OTHER, 0)).toBeNull();
    store.data.set(ORG_CUTOVER_KEY(ORG), "dual");
    expect(await orgStage(store, ORG, 31_000)).toBe("dual");
  });

  it("a KV failure keeps today's behaviour", async () => {
    const store = kv();
    store.failGet = true;
    expect(await orgStage(store, ORG, 0)).toBeNull();
  });
});

// The cutover as configured on a worker (the URL and key the cron syncs with).
const CONFIGURED = {
  EXPERIENTIAL_ORG_CUTOVER_URL: "https://x.example",
  EXPERIENTIAL_ORG_CUTOVER_KEY: "k".repeat(32),
};

describe("the worker env", () => {
  it("unconfigured (production today): no request reads a stage, even with keys present", async () => {
    const store = kv();
    store.data.set(ORG_CUTOVER_KEY(ORG), "ours");
    const env = { WALLET_KV: store } as unknown as Env;
    expect(await sinkModeForOrg(experientialLogEnv(env), ORG)).toBe("sqs");
    expect(await stateEnvForOrg(env, STATE, ORG)).toBe(STATE);
    const shortKey = { ...env, ...CONFIGURED, EXPERIENTIAL_ORG_CUTOVER_KEY: "short" } as unknown as Env;
    expect(await sinkModeForOrg(experientialLogEnv(shortKey), ORG)).toBe("sqs");
    expect(store.gets).toBe(0);
  });

  it("an organization not in the map keeps the env's LOG_SINK (default path unchanged)", async () => {
    const store = kv();
    store.data.set(ORG_CUTOVER_KEY(ORG), "ours");
    const env = { LOG_SINK: "sqs", WALLET_KV: store, ...CONFIGURED } as unknown as Env;
    const logEnv = experientialLogEnv(env);
    expect(await sinkModeForOrg(logEnv, OTHER)).toBe("sqs");
    expect(await sinkModeForOrg(logEnv, ORG)).toBe("experiential");
    expect(await sinkModeForOrg(undefined, ORG)).toBe("sqs");
  });

  it("EU (ORG_CUTOVER=off) never reads a stage: forced sqs stays sqs", async () => {
    const store = kv();
    store.data.set(ORG_CUTOVER_KEY(ORG), "ours");
    const env = { LOG_SINK: "sqs", WALLET_KV: store, ORG_CUTOVER: "off", ...CONFIGURED } as unknown as Env;
    expect(await sinkModeForOrg(experientialLogEnv(env), ORG)).toBe("sqs");
    expect(await stateEnvForOrg(env, STATE, ORG)).toBe(STATE);
    expect(store.gets).toBe(0);
  });

  it("state per org: ours raises the modes, others keep the env's", async () => {
    const store = kv();
    store.data.set(ORG_CUTOVER_KEY(ORG), "ours");
    const env = { WALLET_KV: store, ...CONFIGURED };
    expect((await stateEnvForOrg(env, STATE, ORG)).cacheMode).toBe("experiential");
    expect(await stateEnvForOrg(env, STATE, OTHER)).toBe(STATE);
  });
});

describe("syncOrgCutovers (minute cron)", () => {
  const KEY = "k".repeat(32);
  it("signs exactly as Experiential (golden vector)", () => {
    expect(orgCutoverSignature(KEY, 1767225600)).toBe(
      "058d8a104aba8f9c1ed2000724ef89ad66faff5c68757e57af21e366e85d883f"
    );
  });

  it("is a no-op without a URL and key", async () => {
    expect(await syncOrgCutovers({ WALLET_KV: kv() })).toBeNull();
  });

  it("puts worker_orgs, deletes keys of orgs no longer listed, ignores bad rows, never reads orgs", async () => {
    const store = kv();
    store.data.set(ORG_CUTOVER_KEY(OTHER), "dual");
    store.data.set("wallet_home:x", "experiential");
    let url = "";
    const fetcher = (async (input: RequestInfo | URL) => {
      url = String(input);
      return new Response(
        JSON.stringify({
          orgs: { [ORG]: "dual" },
          worker_orgs: { [ORG.toUpperCase()]: "ours", bad: "ours", [OTHER.replace("2", "3")]: "nope" },
          read_at: "2026-12-17T00:00:00Z",
        })
      );
    }) as typeof fetch;
    const result = await syncOrgCutovers(
      { WALLET_KV: store, EXPERIENTIAL_ORG_CUTOVER_URL: "https://x.example/", EXPERIENTIAL_ORG_CUTOVER_KEY: KEY },
      fetcher,
      () => 1767225480_000
    );
    expect(url).toBe(
      `https://x.example/api/helicone/org-cutovers?expires=1767225600&signature=058d8a104aba8f9c1ed2000724ef89ad66faff5c68757e57af21e366e85d883f`
    );
    expect(result).toEqual({ put: 1, deleted: 1 });
    expect(store.data.get(ORG_CUTOVER_KEY(ORG))).toBe("ours");
    expect(store.data.has(ORG_CUTOVER_KEY(OTHER))).toBe(false);
    expect(store.data.get("wallet_home:x")).toBe("experiential");
  });

  it("a failed or malformed read changes no key", async () => {
    for (const answer of [new Response("no", { status: 503 }), new Response(JSON.stringify({ orgs: {} }))]) {
      const store = kv();
      store.data.set(ORG_CUTOVER_KEY(ORG), "ours");
      await expect(
        syncOrgCutovers(
          { WALLET_KV: store, EXPERIENTIAL_ORG_CUTOVER_URL: "https://x.example", EXPERIENTIAL_ORG_CUTOVER_KEY: KEY },
          (async () => answer) as typeof fetch
        )
      ).rejects.toThrow();
      expect(store.data.get(ORG_CUTOVER_KEY(ORG))).toBe("ours");
    }
  });

  it("parseWorkerOrgs reads worker_orgs, not orgs", () => {
    expect(() => parseWorkerOrgs({ orgs: { [ORG]: "ours" } })).toThrow();
    expect([...parseWorkerOrgs({ worker_orgs: { [ORG]: "dual" } })]).toEqual([[ORG, "dual"]]);
  });
});
