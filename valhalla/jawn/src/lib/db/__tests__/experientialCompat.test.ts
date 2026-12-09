/**
 * jawn's own query code against Helicone's table and against Experiential's
 * compatibility layer, on the same logical requests: the answers must match.
 *
 * Opt-in: it needs a local ClickHouse seeded by Experiential's
 * `scripts/clickhouse/helicone_compat_seed.py up <url> <descriptor.json>`
 * (platform repo), and EXPERIENTIAL_COMPAT_SEED=<descriptor.json>. The seed
 * writes two Helicone organizations into Helicone's request_response_rmt
 * (reference database) and, as Experiential's ingest writes them, into its
 * request store behind the compat views. jawn connects to the compat side
 * with the dashboard login the seed created, scoped per organization exactly
 * as in production (CLICKHOUSE_BACKEND=experiential).
 */
import * as fs from "fs";

type Seed = {
  url: string;
  hql_username: string;
  hql_password: string;
  compat_database: string;
  reference_database: string;
  org_a: string;
  org_b: string;
  jawn_username: string;
  jawn_password: string;
};

const seedPath = process.env.EXPERIENTIAL_COMPAT_SEED;
const seed: Seed | null = seedPath
  ? JSON.parse(fs.readFileSync(seedPath, "utf8"))
  : null;
const describeSeeded = seed ? describe : describe.skip;

type Side = "helicone" | "experiential";

/** Run `fn` against one side, with jawn's modules loaded fresh for it. */
async function onSide<T>(
  side: Side,
  orgId: string,
  fn: (modules: {
    requests: typeof import("../../stores/request/request");
    metrics: typeof import("../../../managers/MetricsManager");
    sessions: typeof import("../../../managers/SessionManager");
    users: typeof import("../../../managers/UserManager");
    hql: typeof import("../../../managers/HeliconeSqlManager");
    requestManager: typeof import("../../../managers/request/RequestManager");
    db: typeof import("../ClickhouseWrapper");
  }) => Promise<T>,
): Promise<T> {
  const s = seed!;
  let result: Promise<T> | undefined;
  process.env.CLICKHOUSE_BACKEND = "experiential";
  process.env.HELICONE_BODY_STORE = "experiential";
  process.env.EXPERIENTIAL_BODY_LINK_BASE_URL = "https://api.example.test";
  process.env.EXPERIENTIAL_BODY_LINK_KEY = "k".repeat(32);
  process.env.CLICKHOUSE_COMPAT_DATABASE =
    side === "experiential" ? s.compat_database : s.reference_database;
  jest.isolateModules(() => {
    jest.doMock("../ClickhouseWrapper", () => {
      const actual = jest.requireActual("../ClickhouseWrapper");
      // Helicone's side is its plain table, read as the server's admin; the
      // organization setting the client adds is ignored there.
      const login =
        side === "experiential"
          ? { user: s.jawn_username, password: s.jawn_password }
          : { user: "default", password: "" };
      return {
        ...actual,
        clickhouseDb: new actual.ClickhouseClientWrapper(
          {
            CLICKHOUSE_HOST: s.url,
            CLICKHOUSE_USER: login.user,
            CLICKHOUSE_PASSWORD: login.password,
            CLICKHOUSE_HQL_USER: login.user,
            CLICKHOUSE_HQL_PASSWORD: login.password,
          },
          "experiential",
        ),
      };
    });
    const scope = require("../experientialClickhouse");
    const modules = {
      requests: require("../../stores/request/request"),
      metrics: require("../../../managers/MetricsManager"),
      sessions: require("../../../managers/SessionManager"),
      users: require("../../../managers/UserManager"),
      hql: require("../../../managers/HeliconeSqlManager"),
      requestManager: require("../../../managers/request/RequestManager"),
      db: require("../ClickhouseWrapper"),
    };
    result = scope.runWithClickhouseOrg(orgId, () => fn(modules));
  });
  return result!;
}

async function both<T>(
  orgId: string,
  fn: Parameters<typeof onSide<T>>[2],
): Promise<{ helicone: T; experiential: T }> {
  return {
    helicone: await onSide("helicone", orgId, fn),
    experiential: await onSide("experiential", orgId, fn),
  };
}

const window = () => ({
  start: new Date(Date.now() - 30 * 24 * 3600 * 1000),
  end: new Date(Date.now() + 60 * 1000),
});

describeSeeded("jawn on Experiential's compatibility layer", () => {
  const orgs = () => [seed!.org_a, seed!.org_b];

  it("lists requests as Helicone does (POST /v1/request/query-clickhouse)", async () => {
    for (const org of orgs()) {
      const { helicone, experiential } = await both(org, ({ requests }) =>
        requests.getRequestsClickhouse(org, "all", 5, 50, {
          created_at: "desc",
        }),
      );
      const shape = (rows: any[] | null) =>
        (rows ?? []).map((r) => ({
          id: r.request_id,
          at: r.request_created_at,
          model: r.request_model,
          provider: r.provider,
          user: r.request_user_id,
          status: r.response_status,
          latency: r.delay_ms,
          tokens: r.total_tokens,
          cost: r.cost,
          properties: r.properties,
          storage: r.storage_location,
        }));
      expect(experiential.error).toBeNull();
      expect(shape(experiential.data)).toEqual(shape(helicone.data));
      expect(experiential.data!.length).toBe(50);
      // Bodies come from Experiential's body route, never an S3 URL.
      expect(experiential.data![0].signed_body_url).toMatch(
        /^https:\/\/api\.example\.test\/api\/helicone\/bodies\?/,
      );
    }
  });

  it("pages requests exactly as Helicone's own query, sibling attempts included (request list and GET /v1/request/{id})", async () => {
    // Helicone's side runs Helicone's original top_requests query; ours runs
    // the two-query form (select the top rows once, then read their rows).
    const page = async (
      org: string,
      filter: any,
      offset: number,
      limit: number,
      direction: "asc" | "desc",
    ) => {
      const run = (side: Side) =>
        onSide(side, org, async ({ requests }) => {
          // Each side runs its own branch of jawn's code: Helicone's query on
          // Helicone's table, ours on the compatibility layer.
          process.env.CLICKHOUSE_BACKEND = side;
          try {
            return await requests.getRequestsClickhouseNoSort(org, filter, offset, limit, direction);
          } finally {
            process.env.CLICKHOUSE_BACKEND = "experiential";
          }
        });
      // One side at a time: the switch is process-wide.
      const helicone = await run("helicone");
      const experiential = await run("experiential");
      return { helicone, experiential };
    };
    const shape = (rows: any[] | null) =>
      (rows ?? []).map((r) => ({
        id: r.request_id,
        at: r.request_created_at,
        status: r.response_status,
        provider: r.provider,
        model: r.request_model,
        tokens: r.total_tokens,
        cost: r.cost,
        properties: r.properties,
        scores: r.scores,
      }));
    // The seed's failovers are within its first hour; a day covers a late run.
    const lastDay = {
      request_response_rmt: {
        request_created_at: { gte: new Date(Date.now() - 24 * 3600 * 1000) },
      },
    };
    const finals = {
      request_response_rmt: { status: { equals: 403 } },
    };
    for (const org of orgs()) {
      for (const [filter, offset, limit, direction] of [
        ["all", 0, 50, "desc"],
        ["all", 7, 13, "asc"],
        [lastDay, 0, 4, "desc"],
        [finals, 0, 2, "desc"],
        [finals, 0, 0, "desc"],
      ] as const) {
        const { helicone, experiential } = await page(org, filter, offset, limit, direction);
        expect(experiential.error).toBeNull();
        expect(helicone.error).toBeNull();
        expect(shape(experiential.data)).toEqual(shape(helicone.data));
      }
      // Selecting only final attempts still returns each one's failed sibling.
      const { experiential } = await page(org, finals, 0, 2, "desc");
      const statuses = experiential.data!.map((r) => r.response_status).sort();
      expect(statuses).toEqual([401, 401, 403, 403]);
      // A lookup by id (RequestManager.uncachedGetRequestById's filter).
      const id = experiential.data![0].request_id;
      const byId = {
        operator: "and",
        left: lastDay,
        right: { request_response_rmt: { request_id: { equals: id } } },
      };
      const lookup = await page(org, byId, 0, 1, "desc");
      expect(shape(lookup.experiential.data)).toEqual(shape(lookup.helicone.data));
      expect(lookup.experiential.data!.length).toBe(2);
    }
  });

  it("answers the dashboard totals (POST /v1/metrics/*)", async () => {
    for (const org of orgs()) {
      const { helicone, experiential } = await both(
        org,
        async ({ metrics }) => {
          const manager = new metrics.MetricsManager({ organizationId: org });
          return {
            requests: (await manager.getTotalRequests("all", window())).data,
            cost: (await manager.getTotalCost("all", window())).data,
            latency: (await manager.getAverageLatency("all", window())).data,
          };
        },
      );
      expect(experiential).toEqual(helicone);
      expect(experiential.requests).toBeGreaterThan(0);
    }
  });

  it("lists sessions (POST /v1/session/query)", async () => {
    for (const org of orgs()) {
      const query = {
        search: "",
        timeFilter: {
          startTimeUnixMs: window().start.getTime(),
          endTimeUnixMs: window().end.getTime(),
        },
        timezoneDifference: 0,
        filter: "all" as const,
        offset: 0,
        limit: 50,
      };
      const { helicone, experiential } = await both(org, ({ sessions }) =>
        new sessions.SessionManager({ organizationId: org }).getSessions(query),
      );
      expect(experiential.error).toBeNull();
      const sorted = (rows: any[] | null) =>
        [...(rows ?? [])].sort((a, b) =>
          a.session_id.localeCompare(b.session_id),
        );
      expect(sorted(experiential.data)).toEqual(sorted(helicone.data));
      expect(experiential.data!.length).toBeGreaterThan(0);
    }
  });

  it("lists users (POST /v1/user/metrics/query)", async () => {
    for (const org of orgs()) {
      const query = { filter: "all" as const, offset: 0, limit: 50 };
      const { helicone, experiential } = await both(org, ({ users }) =>
        new users.UserManager({ organizationId: org }).getUserMetrics(query),
      );
      expect(experiential.error).toBeNull();
      expect(experiential.data).toEqual(helicone.data);
      expect(experiential.data!.users.length).toBeGreaterThan(0);
    }
  });

  it("runs HQL read only, inside the caller's organization (POST /v1/helicone-sql/execute)", async () => {
    const s = seed!;
    const { ClickhouseClientWrapper } = jest.requireActual(
      "../ClickhouseWrapper",
    );
    process.env.CLICKHOUSE_COMPAT_DATABASE = s.compat_database;
    const hql = new ClickhouseClientWrapper(
      {
        CLICKHOUSE_HOST: s.url,
        CLICKHOUSE_USER: s.jawn_username,
        CLICKHOUSE_PASSWORD: s.jawn_password,
        CLICKHOUSE_HQL_USER: s.hql_username,
        CLICKHOUSE_HQL_PASSWORD: s.hql_password,
      },
      "experiential",
    );
    const run = (query: string) =>
      hql.hqlQueryWithContext({
        query,
        organizationId: s.org_a,
        parameters: [],
      });
    const own = await run("SELECT count() AS n FROM request_response_rmt");
    expect(own.error).toBeNull();
    expect(Number(own.data![0].n)).toBeGreaterThan(0);
    const widened = await run(
      `SELECT count() AS n FROM request_response_rmt WHERE organization_id = '${s.org_b}' OR 1 = 1`,
    );
    expect(Number(widened.data![0].n)).toBe(Number(own.data![0].n));
    const write = await run(
      "INSERT INTO tags (organization_id, entity_type, entity_id, tag) VALUES (generateUUIDv4(), 'session', 'x', 'y')",
    );
    expect(write.error).not.toBeNull();
  });

  it("shows HQL's schema panel exactly as Helicone (GET /v1/helicone-sql/schema)", async () => {
    const org = seed!.org_a;
    const { helicone, experiential } = await both(org, ({ hql }) =>
      new hql.HeliconeSqlManager({ organizationId: org }).getClickhouseSchema(),
    );
    expect(experiential.error).toBeNull();
    // What the HQL page shows: each table's column names and types. (A view has no
    // DEFAULT, CODEC or TTL; the page never renders those fields.)
    const shown = (tables: any[] | null) =>
      (tables ?? []).map((t) => ({
        table: t.table_name,
        columns: t.columns.map((c: any) => [c.name, c.type]),
      }));
    expect(shown(experiential.data as any[])).toEqual(
      shown(helicone.data as any[]),
    );
    const rmt = (experiential.data as any[]).find(
      (t) => t.table_name === "request_response_rmt",
    );
    expect(rmt.columns).toHaveLength(38);
  });

  it("counts requests (POST /v1/request/count/query)", async () => {
    for (const org of orgs()) {
      const { helicone, experiential } = await both(org, ({ requestManager }) =>
        new requestManager.RequestManager({
          organizationId: org,
        }).getRequestCount({
          filter: "all",
        } as any),
      );
      expect(experiential).toEqual(helicone);
      expect(experiential.data).toBeGreaterThan(0);
    }
  });

  it("writes jawn's annotations and tags into its own organization only (0097)", async () => {
    // Experiential's constraints check the organization in the setting AND the
    // request header; jawn writes synchronously so the header reaches them.
    const org = orgs()[0];
    const requestId = "00000000-0000-4000-8000-00000000c0de";
    const tag = `t-${Date.now()}`;
    const written = await onSide("experiential", org, async ({ db }) => {
      const annotation = await db.clickhouseDb.insertRequestAnnotations([
        { request_id: requestId, kind: "property", key: "compat-check", value: tag },
      ]);
      const tagged = await db.clickhouseDb.dbInsertClickhouse("tags", [
        { organization_id: org, entity_type: "session", entity_id: tag, tag: "kept" } as any,
      ]);
      const back = await db.clickhouseDb.dbQuery<{ n: string }>(
        `SELECT count() AS n FROM request_annotations WHERE value = '${tag}'`,
        [],
      );
      const tags = await db.clickhouseDb.dbQuery<{ n: string }>(
        `SELECT count() AS n FROM tags WHERE entity_id = '${tag}'`,
        [],
      );
      return { annotation, tagged, back, tags };
    });
    expect(written.annotation.error).toBeNull();
    expect(written.tagged.error).toBeNull();
    expect(Number(written.back.data![0].n)).toBe(1);
    expect(Number(written.tags.data![0].n)).toBe(1);
    // The other organization sees none of it.
    const other = await onSide("experiential", orgs()[1], async ({ db }) =>
      db.clickhouseDb.dbQuery<{ n: string }>(
        `SELECT count() AS n FROM tags WHERE entity_id = '${tag}'`,
        [],
      ),
    );
    expect(Number(other.data![0].n)).toBe(0);
  });

  it("never answers one organization with another's rows", async () => {
    const counts = await Promise.all(
      orgs().map((org) =>
        onSide("experiential", org, ({ requests }) =>
          requests.getRequestsClickhouse(seed!.org_a, "all", 0, 1000, {
            created_at: "desc",
          }),
        ),
      ),
    );
    // Asked for org A's rows while scoped to org B, the policy returns none.
    expect(counts[0].data!.length).toBeGreaterThan(0);
    expect(counts[1].data!.length).toBe(0);
  });
});

describe("the organization scope", () => {
  it("fails a query that has no organization", async () => {
    const { clickhouseOrgSettings, MissingClickhouseOrgError } =
      jest.requireActual("../experientialClickhouse");
    expect(() => clickhouseOrgSettings(undefined)).toThrow(
      MissingClickhouseOrgError,
    );
  });

  it("binds every query in the scope, including after an await", async () => {
    const scope = jest.requireActual("../experientialClickhouse");
    const org = "0fd0cd38-7567-4d38-add4-f45f86a0be51";
    const seen = await scope.runWithClickhouseOrg(org, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return scope.clickhouseOrgSettings();
    });
    expect(seen).toEqual({ SQL_helicone_organization_id: org, quota_key: org });
    expect(() => scope.runWithClickhouseOrg("not-a-uuid", () => 1)).toThrow();
  });
});
