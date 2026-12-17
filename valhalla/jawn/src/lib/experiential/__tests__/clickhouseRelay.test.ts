import { createServer, Server } from "http";
import { AddressInfo } from "net";
import {
  COMPAT_DATABASE,
  ORG_HEADER,
  isReadQuery,
  namesSettings,
  relayConfig,
  relayHandler,
  relayPassword,
  relaySignature,
  upstreamParams,
  verifiedOrg,
} from "../clickhouseRelay";
import { OrgCutoverSetting, parseOrgCutovers } from "../orgCutovers";

const KEY = "r".repeat(32);
const ORG = "6f1c1f9e-1f2a-4b6e-9d0c-2b8f0f3a7e11";
const OTHER = "0b7a2c55-9a43-4c1e-8f7e-3d2e1c0b9a88";
const NOW = 1_767_225_600_000;
const basic = (user: string, pass: string) =>
  `Basic ${Buffer.from(`${user}:${pass}`).toString("base64")}`;

describe("ClickHouse relay credentials", () => {
  it("signs a stable vector", () => {
    expect(relaySignature(KEY, ORG, 1767225720)).toMatch(/^[0-9a-f]{64}$/);
    expect(relaySignature(KEY, ORG, 1767225720)).not.toBe(relaySignature(KEY, OTHER, 1767225720));
  });

  it("accepts web's credentials and binds the org from the signature only", () => {
    expect(verifiedOrg(basic(ORG, relayPassword(KEY, ORG, NOW)), KEY, NOW)).toBe(ORG);
    expect(verifiedOrg(basic(ORG.toUpperCase(), relayPassword(KEY, ORG, NOW)), KEY, NOW)).toBe(ORG);
    // A signature for one org never opens another.
    expect(verifiedOrg(basic(OTHER, relayPassword(KEY, ORG, NOW)), KEY, NOW)).toBeNull();
    expect(verifiedOrg(basic(ORG, relayPassword("x".repeat(32), ORG, NOW)), KEY, NOW)).toBeNull();
  });

  it("refuses expired, too-far, malformed and missing credentials", () => {
    expect(verifiedOrg(basic(ORG, relayPassword(KEY, ORG, NOW, -1)), KEY, NOW)).toBeNull();
    expect(verifiedOrg(basic(ORG, relayPassword(KEY, ORG, NOW, 301)), KEY, NOW)).toBeNull();
    expect(verifiedOrg(basic(ORG, relayPassword(KEY, ORG, NOW, 300)), KEY, NOW)).toBe(ORG);
    expect(verifiedOrg(basic("not-a-uuid", "1.2"), KEY, NOW)).toBeNull();
    expect(verifiedOrg(basic(ORG, "abc"), KEY, NOW)).toBeNull();
    expect(verifiedOrg(undefined, KEY, NOW)).toBeNull();
    expect(verifiedOrg("Bearer x", KEY, NOW)).toBeNull();
  });
});

describe("ClickHouse relay parameters", () => {
  it("relays query parameters and sets the org, quota key and database itself", () => {
    const out = upstreamParams(
      new URLSearchParams({
        param_val_0: "x",
        query_id: "q",
        wait_end_of_query: "1",
        enable_http_compression: "1",
        database: "explabs",
      }),
      ORG
    ) as URLSearchParams;
    expect(Object.fromEntries(out.entries())).toEqual({
      param_val_0: "x",
      query_id: "q",
      wait_end_of_query: "1",
      database: COMPAT_DATABASE,
      SQL_helicone_organization_id: ORG,
      quota_key: ORG,
    });
  });

  it("refuses any other setting, including the org and limit settings", () => {
    for (const name of [
      "SQL_helicone_organization_id",
      "quota_key",
      "SQL_explabs_source",
      "session_timezone",
      "async_insert",
      "max_execution_time",
      "max_memory_usage",
      "max_threads",
      "readonly",
      "session_id",
      "user",
      "password",
    ]) {
      expect(upstreamParams(new URLSearchParams({ [name]: "1" }), ORG)).toBe(
        `parameter ${name} is not relayed`
      );
    }
  });

  it("relays reads only", () => {
    expect(isReadQuery("SELECT 1")).toBe(true);
    expect(isReadQuery("  -- c\n/* x */\nwith a as (select 1) select * from a")).toBe(true);
    expect(isReadQuery("INSERT INTO tags VALUES")).toBe(false);
    expect(isReadQuery("ALTER TABLE x DELETE WHERE 1")).toBe(false);
    expect(isReadQuery("selectx")).toBe(false);
  });

  it("refuses a query that names settings", () => {
    expect(namesSettings("SELECT 1 SETTINGS max_threads = 64")).toBe(true);
    expect(namesSettings("select 1 settings max_execution_time=600")).toBe(true);
    expect(namesSettings("SELECT count() FROM request_response_rmt WHERE organization_id = {val_0: UUID}")).toBe(false);
  });

  it("boots only with a 32-byte key, the dashboard login and the compat database", () => {
    const env = {
      HELICONE_CH_RELAY_KEY: KEY,
      CLICKHOUSE_HOST: "https://ch.example.test/",
      HELICONE_JAWN_CLICKHOUSE_USERNAME: "dash",
      HELICONE_JAWN_CLICKHOUSE_PASSWORD: "pw",
      EXPERIENTIAL_BILLING_BASE_URL: "https://api.example.test",
      EXPERIENTIAL_BILLING_KEY: "b".repeat(32),
    } as NodeJS.ProcessEnv;
    const { cutovers, ...rest } = relayConfig(env);
    expect(rest).toEqual({
      key: KEY,
      clickhouseUrl: "https://ch.example.test",
      username: "dash",
      password: "pw",
      maxInFlight: 16,
    });
    expect(cutovers.enabled()).toBe(true);
    // Without the canary map it refuses to boot: it would have no org to serve.
    expect(() => relayConfig({ ...env, EXPERIENTIAL_BILLING_BASE_URL: "" })).toThrow("canary map");
    expect(() => relayConfig({ ...env, EXPERIENTIAL_BILLING_KEY: "short" })).toThrow("canary map");
    expect(() => relayConfig({ ...env, HELICONE_CH_RELAY_KEY: "short" })).toThrow("32 bytes");
    expect(() => relayConfig({ ...env, HELICONE_JAWN_CLICKHOUSE_USERNAME: "" })).toThrow("dashboard login");
    expect(() => relayConfig({ ...env, CLICKHOUSE_COMPAT_DATABASE: "explabs" })).toThrow("helicone_compat");
    expect(() => relayConfig({ ...env, HELICONE_CH_RELAY_MAX_IN_FLIGHT: "48" })).toThrow("1..40");
  });
});

describe("ClickHouse relay server", () => {
  let server: Server;
  let base: string;
  const calls: { url: string; init: RequestInit }[] = [];
  let answer: () => Promise<Response> = async () =>
    new Response('{"n":1}\n', {
      status: 200,
      headers: { "content-type": "application/x-ndjson", "x-clickhouse-summary": "{}", "set-cookie": "x" },
    });

  // The canary map: ORG at ours_reads, OTHER at dual (not a reads stage).
  let mapAnswer: Record<string, string> = { [ORG]: "ours_reads", [OTHER]: "dual" };
  let mapFails = false;
  const cutovers = new OrgCutoverSetting(async () => {
    if (mapFails) throw new Error("map down");
    return parseOrgCutovers({ orgs: mapAnswer });
  });

  beforeAll(async () => {
    await cutovers.refresh();
    const fetchImpl = (async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer();
    }) as unknown as typeof fetch;
    const handler = relayHandler(
      { key: KEY, cutovers, clickhouseUrl: "https://ch.example.test", username: "dash", password: "pw", maxInFlight: 1 },
      fetchImpl,
      () => NOW
    );
    server = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => new Promise<void>((r) => server.close(() => r())));
  beforeEach(() => {
    calls.length = 0;
    jest.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => jest.restoreAllMocks());

  const auth = { authorization: basic(ORG, relayPassword(KEY, ORG, NOW)) };

  it("relays a read with the login, the org header and the org settings", async () => {
    const res = await fetch(`${base}/?param_val_0=x&database=default`, {
      method: "POST",
      headers: { ...auth, [ORG_HEADER]: OTHER },
      body: "SELECT 1 FORMAT JSONEachRow",
    });
    expect(res.status).toBe(200);
    expect(await res.text()).toBe('{"n":1}\n');
    expect(res.headers.get("x-clickhouse-summary")).toBe("{}");
    expect(res.headers.get("set-cookie")).toBeNull();
    expect(calls).toHaveLength(1);
    const url = new URL(calls[0].url);
    expect(url.origin).toBe("https://ch.example.test");
    expect(url.searchParams.get("database")).toBe(COMPAT_DATABASE);
    expect(url.searchParams.get("SQL_helicone_organization_id")).toBe(ORG);
    expect(url.searchParams.get("quota_key")).toBe(ORG);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers[ORG_HEADER]).toBe(ORG);
    expect(headers.authorization).toBe(basic("dash", "pw"));
    expect(calls[0].init.body).toBe("SELECT 1 FORMAT JSONEachRow");
  });

  it("refuses without credentials, writes, other paths and other settings, before ClickHouse", async () => {
    const cases: [string, RequestInit, number][] = [
      ["/", { method: "POST", body: "SELECT 1" }, 401],
      ["/", { method: "POST", headers: auth, body: "INSERT INTO tags VALUES" }, 400],
      ["/?max_threads=64", { method: "POST", headers: auth, body: "SELECT 1" }, 400],
      ["/", { method: "POST", headers: auth, body: "SELECT 1 SETTINGS max_threads=64" }, 400],
      ["/play", { method: "GET", headers: auth }, 404],
    ];
    for (const [path, init, status] of cases) {
      const res = await fetch(`${base}${path}`, init);
      expect(res.status).toBe(status);
    }
    expect(calls).toHaveLength(0);
    expect((await fetch(`${base}/ping`, { headers: auth })).status).toBe(200);
    expect((await fetch(`${base}/healthz`)).status).toBe(200);
  });

  it("caps in-flight queries and answers 502 when ClickHouse fails", async () => {
    let release!: () => void;
    answer = () =>
      new Promise((r) => {
        release = () => r(new Response("ok", { status: 200 }));
      });
    const first = fetch(`${base}/`, { method: "POST", headers: auth, body: "SELECT 1" });
    while (calls.length === 0) await new Promise((r) => setTimeout(r, 5));
    const second = await fetch(`${base}/`, { method: "POST", headers: auth, body: "SELECT 1" });
    expect(second.status).toBe(503);
    release();
    expect((await first).status).toBe(200);
    answer = async () => {
      throw new Error("down");
    };
    expect((await fetch(`${base}/`, { method: "POST", headers: auth, body: "SELECT 1" })).status).toBe(502);
  });

  it("serves only an org at ours_reads or ours on the canary map; a leaked key reads nothing else", async () => {
    const signed = (org: string) => ({ authorization: basic(org, relayPassword(KEY, org, NOW)) });
    const ask = (org: string) =>
      fetch(`${base}/`, { method: "POST", headers: signed(org), body: "SELECT 1" });
    answer = async () => new Response("ok", { status: 200 });
    // At dual, and not on the map at all: refused before ClickHouse.
    expect((await ask(OTHER)).status).toBe(403);
    const unmapped = "11111111-2222-4333-8444-555555555555";
    expect((await ask(unmapped)).status).toBe(403);
    expect((await fetch(`${base}/ping`, { headers: signed(unmapped) })).status).toBe(403);
    expect(calls).toHaveLength(0);
    // At ours_reads and at ours: served.
    expect((await ask(ORG)).status).toBe(200);
    mapAnswer = { [ORG]: "ours" };
    await cutovers.refresh();
    expect((await ask(ORG)).status).toBe(200);
    // A failed map read keeps the last good map.
    mapFails = true;
    await cutovers.refresh();
    expect((await ask(ORG)).status).toBe(200);
    mapFails = false;
    // Demoted to dual: refused from the next read.
    mapAnswer = { [ORG]: "dual" };
    await cutovers.refresh();
    expect((await ask(ORG)).status).toBe(403);
    mapAnswer = { [ORG]: "ours_reads", [OTHER]: "dual" };
    await cutovers.refresh();
  });

  it("refuses every org before the first map read", async () => {
    const empty = new OrgCutoverSetting(async () => parseOrgCutovers({ orgs: { [ORG]: "ours" } }));
    const handler = relayHandler(
      { key: KEY, cutovers: empty, clickhouseUrl: "https://ch.example.test", username: "dash", password: "pw", maxInFlight: 1 },
      (async () => new Response("ok")) as unknown as typeof fetch,
      () => NOW
    );
    const fresh = createServer((req, res) => void handler(req, res));
    await new Promise<void>((r) => fresh.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(fresh.address() as AddressInfo).port}/`;
    const res = await fetch(url, {
      method: "POST",
      headers: { authorization: basic(ORG, relayPassword(KEY, ORG, NOW)) },
      body: "SELECT 1",
    });
    expect(res.status).toBe(403);
    await new Promise<void>((r) => fresh.close(() => r()));
  });
});
