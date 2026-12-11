import { describe, it, expect, vi, beforeEach } from "vitest";

// A fake @clickhouse/client-web: records every client's config and every query.
const created: { config: any; queries: any[] }[] = [];
vi.mock("@clickhouse/client-web", () => ({
  createClient: (config: any) => {
    const entry = { config, queries: [] as any[] };
    created.push(entry);
    return {
      query: async (params: any) => {
        entry.queries.push(params);
        return { json: async () => [{ value: 1, requestCount: 1 }] };
      },
      insert: async () => ({ query_id: "q" }),
      command: async () => ({ query_id: "q" }),
    };
  },
}));

import { ClickhouseClientWrapper } from "../../src/lib/db/ClickhouseWrapper";
import { CLICKHOUSE_ORG_HEADER } from "../../src/lib/db/experientialClickhouse";
import { AlertStore } from "../../src/lib/db/AlertStore";
import { ReportStore } from "../../src/lib/db/ReportStore";
import {
  ALERT_CRON,
  HOURLY_CRON,
  KEYS_CRON,
  REPORT_CRON,
  alertReportCronsMode,
  cronJobs,
  usCronClickhouseEnv,
} from "../../src/lib/experiential/alertReportCrons";

const ORG = "6f1c3a1e-2b5d-4c8e-9f00-0123456789ab";
const OTHER = "11111111-2222-4333-8444-555555555555";
const BASE_ENV = {
  CLICKHOUSE_HOST: "https://ch.example:8443",
  CLICKHOUSE_USER: "u",
  CLICKHOUSE_PASSWORD: "p",
};

beforeEach(() => {
  created.length = 0;
});

describe("ClickhouseClientWrapper, experiential backend", () => {
  const env = { ...BASE_ENV, CLICKHOUSE_BACKEND: "experiential" };

  it("reads the compat database with the org header, setting and quota key", async () => {
    const wrapper = new ClickhouseClientWrapper(env);
    const res = await wrapper.dbQueryForOrg<any>(
      ORG.toUpperCase(),
      "SELECT 1 FROM request_response_rmt WHERE organization_id = {val_0: UUID}",
      [ORG]
    );
    expect(res.error).toBeNull();
    const scoped = created.find((c) => c.queries.length > 0)!;
    expect(scoped.config.database).toBe("helicone_compat");
    expect(scoped.config.additional_headers).toEqual({
      [CLICKHOUSE_ORG_HEADER]: ORG,
    });
    expect(scoped.queries[0].clickhouse_settings).toEqual({
      wait_end_of_query: 1,
      SQL_helicone_organization_id: ORG,
      quota_key: ORG,
    });
    expect(scoped.queries[0].query_params).toEqual({ val_0: ORG });
    // Every client this wrapper made reads the compat database.
    for (const c of created) expect(c.config.database).toBe("helicone_compat");
  });

  it("honours CLICKHOUSE_COMPAT_DATABASE", async () => {
    const wrapper = new ClickhouseClientWrapper({
      ...env,
      CLICKHOUSE_COMPAT_DATABASE: "compat_x",
    });
    await wrapper.dbQueryForOrg(ORG, "SELECT 1", []);
    for (const c of created) expect(c.config.database).toBe("compat_x");
  });

  it("keeps one client per organization, each with its own header", async () => {
    const wrapper = new ClickhouseClientWrapper(env);
    await wrapper.dbQueryForOrg(ORG, "SELECT 1", []);
    await wrapper.dbQueryForOrg(OTHER, "SELECT 1", []);
    await wrapper.dbQueryForOrg(ORG, "SELECT 1", []);
    const scoped = created.filter((c) => c.queries.length > 0);
    expect(scoped.map((c) => c.config.additional_headers)).toEqual([
      { [CLICKHOUSE_ORG_HEADER]: ORG },
      { [CLICKHOUSE_ORG_HEADER]: OTHER },
    ]);
    expect(
      scoped[1].queries[0].clickhouse_settings.SQL_helicone_organization_id
    ).toBe(OTHER);
  });

  it("refuses a query without an organization, before sending it", async () => {
    const wrapper = new ClickhouseClientWrapper(env);
    const unscoped = await wrapper.dbQuery("SELECT 1", []);
    expect(unscoped.data).toBeNull();
    expect(unscoped.error).toMatch(/organization-scoped reads only/);
    const empty = await wrapper.dbQueryForOrg("", "SELECT 1", []);
    expect(empty.data).toBeNull();
    expect(empty.error).toMatch(/no organization scope/);
    const notUuid = await wrapper.dbQueryForOrg("org", "SELECT 1", []);
    expect(notUuid.error).toMatch(/must be a UUID/);
    expect((await wrapper.dbInsertClickhouse("cache_hits", [])).error).toMatch(
      /organization-scoped/
    );
    expect((await wrapper.dbUpdateClickhouse("ALTER ...")).error).toMatch(
      /organization-scoped/
    );
    expect(created.every((c) => c.queries.length === 0)).toBe(true);
  });

  it("rejects an unknown backend", () => {
    expect(
      () =>
        new ClickhouseClientWrapper({ ...BASE_ENV, CLICKHOUSE_BACKEND: "x" })
    ).toThrow(/Unknown CLICKHOUSE_BACKEND/);
  });
});

describe("ClickhouseClientWrapper, helicone backend (default)", () => {
  it("is today's client: no database, no header, only wait_end_of_query", async () => {
    const wrapper = new ClickhouseClientWrapper(BASE_ENV);
    await wrapper.dbQuery("SELECT 1", [ORG]);
    await wrapper.dbQueryForOrg(ORG, "SELECT 2", [ORG]);
    expect(created).toHaveLength(1);
    expect(created[0].config).toEqual({
      host: BASE_ENV.CLICKHOUSE_HOST,
      username: "u",
      password: "p",
    });
    expect(created[0].queries.map((q) => q.clickhouse_settings)).toEqual([
      { wait_end_of_query: 1 },
      { wait_end_of_query: 1 },
    ]);
    expect(created[0].queries.map((q) => q.query)).toEqual([
      "SELECT 1",
      "SELECT 2",
    ]);
  });
});

// A wrapper that records the organization of every read.
class RecordingClickhouse {
  calls: { org: string | null; query: string; params: any[] }[] = [];
  async dbQuery<T>(query: string, params: any[]) {
    this.calls.push({ org: null, query, params });
    return {
      data: [{ value: 2, requestCount: 3 }] as unknown as T[],
      error: null,
    };
  }
  async dbQueryForOrg<T>(org: string, query: string, params: any[]) {
    this.calls.push({ org, query, params });
    return {
      data: [
        {
          value: 2,
          requestCount: 3,
          totalCount: 3,
          errorCount: 1,
          groupValue: "m",
          aggregatedValue: 5,
          errorRate: 33,
        },
      ] as unknown as T[],
      error: null,
    };
  }
}

function expectAllScoped(ch: RecordingClickhouse, org: string, n: number) {
  expect(ch.calls).toHaveLength(n);
  for (const call of ch.calls) {
    expect(call.org).toBe(org);
    // The SQL still filters the same organization (val_0) itself.
    expect(call.query).toMatch(/organization_id = \{val_0: UUID\}/);
    expect(call.params[0]).toBe(org);
  }
}

describe("AlertStore and ReportStore pass the organization on every read", () => {
  const alert = (over: Record<string, unknown>) =>
    ({
      id: "a1",
      org_id: ORG,
      time_window: 60000,
      metric: "cost",
      aggregation: "sum",
      grouping: null,
      grouping_is_property: false,
      filter: null,
      threshold: 1,
      minimum_request_count: null,
      organization: { integrations: [] },
      ...over,
    }) as any;

  it("AlertStore", async () => {
    const ch = new RecordingClickhouse();
    const store = new AlertStore({} as any, ch as any);
    await store.getAggregatedMetric(alert({}));
    await store.getAggregatedMetric(alert({ grouping: "model" }));
    await store.getErrorRate(alert({ metric: "response.status" }));
    await store.getErrorRate(
      alert({ metric: "response.status", grouping: "user" })
    );
    expectAllScoped(ch, ORG, 4);
  });

  it("ReportStore", async () => {
    const ch = new RecordingClickhouse();
    const store = new ReportStore({} as any, ch as any);
    const week = 7 * 24 * 60 * 60 * 1000;
    for (const read of [
      store.getCost(ORG, week),
      store.getNumberOfRequests(ORG, week),
      store.getErrorRate(ORG, week),
      store.getNumberOfUsers(ORG, week),
      store.getNumberOfThreats(ORG, week),
      store.getNumberOfSessions(ORG, week),
      store.getAvgCostOfSessions(ORG, week),
    ]) {
      expect((await read).error).toBeNull();
    }
    // Two windows per metric; avg cost of sessions reads sessions first.
    expectAllScoped(ch, ORG, 16);
  });
});

describe("ALERT_REPORT_CRONS", () => {
  it("reads the mode, defaulting to here", () => {
    expect(alertReportCronsMode({})).toBe("here");
    expect(alertReportCronsMode({ ALERT_REPORT_CRONS: "" })).toBe("here");
    expect(alertReportCronsMode({ ALERT_REPORT_CRONS: "skip" })).toBe("skip");
    expect(alertReportCronsMode({ ALERT_REPORT_CRONS: "us_only" })).toBe(
      "us_only"
    );
    expect(() => alertReportCronsMode({ ALERT_REPORT_CRONS: "eu" })).toThrow(
      /Unknown ALERT_REPORT_CRONS/
    );
  });

  it("here runs everything, US and EU, as today", () => {
    expect(cronJobs(ALERT_CRON, "here")).toEqual([
      "loops_users",
      "us_alerts",
      "eu_alerts",
    ]);
    expect(cronJobs(REPORT_CRON, "here")).toEqual([
      "loops_users",
      "us_reports",
      "eu_reports",
    ]);
    expect(cronJobs(KEYS_CRON, "here")).toEqual(["loops_users", "keys"]);
    expect(cronJobs(HOURLY_CRON, "here")).toEqual(["loops_users"]);
    expect(cronJobs("1 2 3 4 5", "here")).toEqual([
      "loops_users",
      "unknown_cron",
    ]);
  });

  it("skip drops only the US alert and report crons", () => {
    expect(cronJobs(ALERT_CRON, "skip")).toEqual(["loops_users", "eu_alerts"]);
    expect(cronJobs(REPORT_CRON, "skip")).toEqual([
      "loops_users",
      "eu_reports",
    ]);
    expect(cronJobs(KEYS_CRON, "skip")).toEqual(["loops_users", "keys"]);
    expect(cronJobs(HOURLY_CRON, "skip")).toEqual(["loops_users"]);
  });

  it("us_only runs only the US alert and report crons", () => {
    expect(cronJobs(ALERT_CRON, "us_only")).toEqual(["us_alerts"]);
    expect(cronJobs(REPORT_CRON, "us_only")).toEqual(["us_reports"]);
    expect(cronJobs(KEYS_CRON, "us_only")).toEqual([]);
    expect(cronJobs(HOURLY_CRON, "us_only")).toEqual([]);
  });

  it("the US cron connection carries the backend switch; unset stays helicone", () => {
    expect(usCronClickhouseEnv({ ...BASE_ENV })).toEqual({
      ...BASE_ENV,
      CLICKHOUSE_BACKEND: undefined,
      CLICKHOUSE_COMPAT_DATABASE: undefined,
    });
    expect(
      usCronClickhouseEnv({
        ...BASE_ENV,
        CLICKHOUSE_BACKEND: "experiential",
        CLICKHOUSE_COMPAT_DATABASE: "helicone_compat",
      } as any)
    ).toEqual({
      ...BASE_ENV,
      CLICKHOUSE_BACKEND: "experiential",
      CLICKHOUSE_COMPAT_DATABASE: "helicone_compat",
    });
  });
});
