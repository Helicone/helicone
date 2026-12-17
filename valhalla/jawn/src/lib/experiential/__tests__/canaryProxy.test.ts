import { Request, Response } from "express";
import {
  CANARY_ORG_HEADER,
  CANARY_SECRET_HEADER,
  canaryProxyConfig,
  canaryReceiverConfigErrors,
  canaryReceiverGate,
  canaryReceiverOrgOk,
  forwardHeaders,
  maybeForwardToCanary,
  pathStaysLocal,
  secretMatches,
} from "../canaryProxy";
import { OrgCutoverSetting, parseOrgCutovers } from "../orgCutovers";

const ORG = "6f1c1f9e-1f2a-4b6e-9d0c-2b8f0f3a7e11";
const OTHER = "0b7a2c55-9a43-4c1e-8f7e-3d2e1c0b9a88";
const SECRET = "s".repeat(32);
const CONFIG = { url: "https://canary.example.test", secret: SECRET };

async function cutovers(map: Record<string, string>): Promise<OrgCutoverSetting> {
  const s = new OrgCutoverSetting(async () => parseOrgCutovers({ orgs: map }));
  await s.refresh();
  return s;
}

function fakeRes() {
  const res: any = { statusCode: 200, headers: {} as Record<string, string>, headersSent: false };
  res.status = (c: number) => ((res.statusCode = c), res);
  res.json = (b: unknown) => ((res.body = b), (res.headersSent = true), res);
  res.setHeader = (n: string, v: string) => (res.headers[n] = v);
  res.end = () => ((res.ended = true), res);
  return res as Response & { statusCode: number; body?: unknown; headers: Record<string, string> };
}

function fakeReq(over: Partial<Request> = {}): Request {
  return {
    method: "POST",
    path: "/v1/request/query",
    originalUrl: "/v1/request/query?x=1",
    headers: { authorization: "Bearer jwt", host: "api.helicone.ai", "content-length": "9" },
    body: { a: 1 },
    ...over,
  } as unknown as Request;
}

const ENV_OK = {
  HELICONE_CANARY_RECEIVER: "true",
  HELICONE_CANARY_PROXY_SECRET: SECRET,
  HELICONE_CANARY_MIRROR_URL: "https://helicone-jawn.example.test",
  EXPERIENTIAL_BILLING_BASE_URL: "https://api.example.test",
  EXPERIENTIAL_BILLING_KEY: "b".repeat(32),
  CLICKHOUSE_BACKEND: "experiential",
  SUPABASE_DATABASE_URL: "postgres://u:p@db.helicone.test:5432/postgres",
  HELICONE_CANARY_EXPECT_POSTGRES_HOST: "db.helicone.test",
  S3_BUCKET_NAME: "req",
  HELICONE_CANARY_EXPECT_S3_BUCKET_NAME: "req",
  S3_PROMPT_BUCKET_NAME: "prompts",
  HELICONE_CANARY_EXPECT_S3_PROMPT_BUCKET_NAME: "prompts",
  HQL_STORE_BUCKET: "hql",
  HELICONE_CANARY_EXPECT_HQL_STORE_BUCKET: "hql",
} as NodeJS.ProcessEnv;

describe("canary proxy, sender", () => {
  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it("forwards nothing for an unmapped org or a dual org (default path unchanged)", async () => {
    const fetchImpl = jest.fn();
    const s = await cutovers({ [OTHER]: "dual" });
    for (const org of [ORG, OTHER]) {
      const res = fakeRes();
      expect(
        await maybeForwardToCanary(fakeReq(), res, org, "/v1/request/query", s, CONFIG, fetchImpl as any)
      ).toBe(false);
    }
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("forwards nothing where the map is not configured", async () => {
    const fetchImpl = jest.fn();
    expect(
      await maybeForwardToCanary(fakeReq(), fakeRes(), ORG, "/v1/request/query", new OrgCutoverSetting(null), CONFIG, fetchImpl as any)
    ).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("keeps async-log and admin routes local", async () => {
    expect(pathStaysLocal("/v1/trace/log")).toBe(true);
    expect(pathStaysLocal("/v1/trace/custom/v1/log")).toBe(true);
    expect(pathStaysLocal("/v1/admin/orgs")).toBe(true);
    expect(pathStaysLocal("/v1/request/query")).toBe(false);
    const fetchImpl = jest.fn();
    const s = await cutovers({ [ORG]: "ours" });
    expect(
      await maybeForwardToCanary(fakeReq({ path: "/v1/trace/log" } as any), fakeRes(), ORG, "/v1/trace/log", s, CONFIG, fetchImpl as any)
    ).toBe(false);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("serves locally (and logs) when a reads-stage org has no forward target", async () => {
    const s = await cutovers({ [ORG]: "ours_reads" });
    expect(await maybeForwardToCanary(fakeReq(), fakeRes(), ORG, "/v1/request/query", s, null)).toBe(false);
  });

  it("forwards ours_reads and ours with the caller's credentials and the canary pair", async () => {
    for (const stage of ["ours_reads", "ours"]) {
      const s = await cutovers({ [ORG]: stage });
      const calls: [string, RequestInit][] = [];
      const fetchImpl = (async (url: string, init: RequestInit) => {
        calls.push([url, init]);
        return new Response(JSON.stringify({ data: [1] }), {
          status: 201,
          headers: { "content-type": "application/json", "content-length": "12" },
        });
      }) as unknown as typeof fetch;
      const res = fakeRes();
      const chunks: Buffer[] = [];
      const { PassThrough } = await import("stream");
      const sink = new PassThrough();
      sink.on("data", (c) => chunks.push(c));
      Object.assign(sink, {
        status: res.status,
        setHeader: res.setHeader,
        headersSent: false,
      });
      (sink as any).status = (c: number) => ((res.statusCode = c), sink);
      expect(
        await maybeForwardToCanary(fakeReq(), sink as any, ORG, "/v1/request/query", s, CONFIG, fetchImpl)
      ).toBe(true);
      const [url, init] = calls[0];
      expect(url).toBe("https://canary.example.test/v1/request/query?x=1");
      const h = init.headers as Headers;
      expect(h.get("authorization")).toBe("Bearer jwt");
      expect(h.get("host")).toBeNull();
      expect(h.get("content-length")).toBeNull();
      expect(h.get(CANARY_SECRET_HEADER)).toBe(SECRET);
      expect(h.get(CANARY_ORG_HEADER)).toBe(ORG);
      expect(init.body).toBe(JSON.stringify({ a: 1 }));
      expect(res.statusCode).toBe(201);
      expect(res.headers["content-type"]).toBe("application/json");
      expect(res.headers["content-length"]).toBeUndefined();
      expect(Buffer.concat(chunks).toString()).toBe(JSON.stringify({ data: [1] }));
    }
  });

  it("answers 502 when the forward fails, never a local answer", async () => {
    const s = await cutovers({ [ORG]: "ours" });
    const res = fakeRes();
    const fetchImpl = (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch;
    expect(await maybeForwardToCanary(fakeReq(), res, ORG, "/v1/request/query", s, CONFIG, fetchImpl)).toBe(true);
    expect(res.statusCode).toBe(502);
  });

  it("never lets a caller supply the canary pair", () => {
    const h = forwardHeaders(
      { [CANARY_SECRET_HEADER]: "forged", [CANARY_ORG_HEADER]: OTHER, connection: "x" },
      ORG,
      SECRET
    );
    expect(h.get(CANARY_SECRET_HEADER)).toBe(SECRET);
    expect(h.get(CANARY_ORG_HEADER)).toBe(ORG);
    expect(h.get("connection")).toBeNull();
  });

  it("reads its target only with https and a 32-byte secret", () => {
    expect(canaryProxyConfig({} as NodeJS.ProcessEnv)).toBeNull();
    expect(() =>
      canaryProxyConfig({ HELICONE_CANARY_PROXY_URL: "http://x", HELICONE_CANARY_PROXY_SECRET: SECRET } as any)
    ).toThrow();
    expect(() =>
      canaryProxyConfig({ HELICONE_CANARY_PROXY_URL: "https://x", HELICONE_CANARY_PROXY_SECRET: "short" } as any)
    ).toThrow();
    expect(
      canaryProxyConfig({ HELICONE_CANARY_PROXY_URL: "https://x/", HELICONE_CANARY_PROXY_SECRET: SECRET } as any)
    ).toEqual({ url: "https://x", secret: SECRET });
  });
});

describe("canary proxy, receiver", () => {
  it("checks nothing when not a receiver", () => {
    expect(canaryReceiverConfigErrors({} as NodeJS.ProcessEnv)).toEqual([]);
    expect(canaryReceiverOrgOk(fakeReq(), ORG, {} as NodeJS.ProcessEnv)).toBe(true);
    const next = jest.fn();
    canaryReceiverGate({} as NodeJS.ProcessEnv)(fakeReq(), fakeRes(), next);
    expect(next).toHaveBeenCalled();
  });

  it("boots only on Experiential's ClickHouse with Helicone's Postgres and buckets, named explicitly", () => {
    expect(canaryReceiverConfigErrors(ENV_OK)).toEqual([]);
    const cases: [Partial<NodeJS.ProcessEnv>, string][] = [
      [{ HELICONE_CANARY_PROXY_SECRET: "short" }, "32-byte"],
      [{ HELICONE_CANARY_MIRROR_URL: undefined }, "HELICONE_CANARY_MIRROR_URL"],
      [{ HELICONE_CANARY_MIRROR_URL: "http://x" }, "HELICONE_CANARY_MIRROR_URL"],
      [{ EXPERIENTIAL_BILLING_BASE_URL: undefined }, "canary map"],
      [{ EXPERIENTIAL_BILLING_KEY: "short" }, "canary map"],
      [{ CLICKHOUSE_BACKEND: "helicone" }, "CLICKHOUSE_BACKEND"],
      [{ POSTGRES_BACKEND: "experiential" }, "POSTGRES_BACKEND"],
      [{ SQS_ENABLED: "true" }, "SQS_ENABLED"],
      [{ HELICONE_CANARY_EXPECT_POSTGRES_HOST: undefined }, "EXPECT_POSTGRES_HOST"],
      [{ SUPABASE_DATABASE_URL: "postgres://u:p@db.experiential.test/x" }, "expected db.helicone.test"],
      [{ S3_PROMPT_BUCKET_NAME: "ours" }, "S3_PROMPT_BUCKET_NAME is ours"],
      [{ HQL_STORE_BUCKET: undefined }, "HQL_STORE_BUCKET is unset"],
      [{ HELICONE_CANARY_EXPECT_S3_BUCKET_NAME: undefined }, "EXPECT_S3_BUCKET_NAME"],
    ];
    for (const [over, fragment] of cases) {
      const errors = canaryReceiverConfigErrors({ ...ENV_OK, ...over } as NodeJS.ProcessEnv);
      expect(errors.join("; ")).toContain(fragment);
    }
  });

  it("refuses any request without the secret, except liveness and readiness", () => {
    const gate = canaryReceiverGate(ENV_OK);
    for (const [headers, path, passes] of [
      [{}, "/v1/request/query", false],
      [{ [CANARY_SECRET_HEADER]: "x".repeat(32) }, "/v1/request/query", false],
      [{ [CANARY_SECRET_HEADER]: SECRET }, "/v1/request/query", true],
      [{}, "/healthcheck", true],
      [{}, "/readyz", true],
      [{}, "/v1/internal/proxy-keys/verify", false],
    ] as const) {
      const next = jest.fn();
      const res = fakeRes();
      gate(fakeReq({ headers, path } as any), res, next);
      expect(next.mock.calls.length > 0).toBe(passes);
      if (!passes) expect(res.statusCode).toBe(403);
    }
  });

  it("compares secrets in constant time and refuses other lengths and types", () => {
    expect(secretMatches(SECRET, SECRET)).toBe(true);
    expect(secretMatches(SECRET + "x", SECRET)).toBe(false);
    expect(secretMatches(["a"], SECRET)).toBe(false);
  });

  it("refuses a forwarded org that is not the one the receiver authenticated", async () => {
    const map = await cutovers({ [ORG]: "ours_reads" });
    const req = (org?: string) => fakeReq({ headers: org ? { [CANARY_ORG_HEADER]: org } : {} } as any);
    expect(canaryReceiverOrgOk(req(ORG), ORG, ENV_OK, () => map)).toBe(true);
    expect(canaryReceiverOrgOk(req(ORG.toUpperCase()), ORG, ENV_OK, () => map)).toBe(true);
    expect(canaryReceiverOrgOk(req(OTHER), ORG, ENV_OK, () => map)).toBe(false);
    expect(canaryReceiverOrgOk(req(), ORG, ENV_OK, () => map)).toBe(false);
  });

  it("serves only an org at ours_reads or ours on the canary map (fail closed before the first read)", async () => {
    const req = (org: string) => fakeReq({ headers: { [CANARY_ORG_HEADER]: org } } as any);
    for (const [stage, served] of [["ours_reads", true], ["ours", true], ["dual", false]] as const) {
      const map = await cutovers({ [ORG]: stage });
      expect(canaryReceiverOrgOk(req(ORG), ORG, ENV_OK, () => map)).toBe(served);
    }
    // Not on the map at all, even with the right secret and org header.
    const map = await cutovers({ [OTHER]: "ours" });
    expect(canaryReceiverOrgOk(req(ORG), ORG, ENV_OK, () => map)).toBe(false);
    // Before the first read the map is empty.
    const unread = new OrgCutoverSetting(async () => parseOrgCutovers({ orgs: { [ORG]: "ours" } }));
    expect(canaryReceiverOrgOk(req(ORG), ORG, ENV_OK, () => unread)).toBe(false);
    // Not a receiver: the check does not apply (Helicone's own jawn).
    expect(canaryReceiverOrgOk(req(OTHER), ORG, {} as NodeJS.ProcessEnv, () => unread)).toBe(true);
  });
});
