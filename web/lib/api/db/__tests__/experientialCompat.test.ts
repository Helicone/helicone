// Run with: EXPERIENTIAL_COMPAT_SEED=<descriptor.json> npx tsx --test lib/api/db/__tests__/*.test.ts
//
// The dashboard's own ClickHouse reads (web/ server code, not jawn) against
// Helicone's tables and against Experiential's compatibility layer, on the same
// logical requests: every page query must answer the same, and only for the
// signed-in organization. Opt-in: the descriptor is written by Experiential's
// `scripts/clickhouse/helicone_compat_seed.py up <url> <descriptor.json>`
// (platform repo) against a local ClickHouse. Without it the suite skips.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import * as fs from "fs";
import {
  clickhouseOrgSettings,
  MissingClickhouseOrgError,
  runWithClickhouseOrg,
} from "../experientialClickhouse";
import { dbQueryClickhouse } from "../dbExecute";
import {
  getCacheCountClickhouse,
  getTimeSavedClickhouse,
  getTopCachedRequestsClickhouse,
  getTotalSavingsClickhouse,
} from "../../cache/stats";
import { getXOverTimeCacheHits } from "../../metrics/getXOverTime";
import { getRateLimitOverTime } from "../../metrics/getRateLimitOverTime";
import { getTotalRateLimit } from "../../metrics/totalRateLimits";
import { getErrorCodes } from "../../metrics/errorCodes";
import { getTotalFeedback } from "../../metrics/feedback";
import { getTotalRequests } from "../../metrics/totalRequests";
import { getTotalCost } from "../../metrics/totalCosts";
import { getAverageLatency } from "../../metrics/averageLatency";
import { getAverageTimeToFirstToken } from "../../metrics/averageTimeToFirstToken";
import { getTokensPerRequest } from "../../metrics/averageTokensPerRequest";
import { getActiveUsers } from "../../metrics/activeUsers";
import { getTotalThreats } from "../../metrics/totalThreats";
import { getTotalCost as getPropertyTotalCost } from "../../property/totalCosts";
import { getAverageLatency as getPropertyAverageLatency } from "../../property/averageLatency";
import { getTotalRequests as getPropertyTotalRequests } from "../../property/totalRequests";
import { getAggregatedKeyMetrics } from "../../property/aggregatedKeyMetrics";
import { getPropertyParamsV2 } from "../../properties/propertyParamsV2";
import { getDailyActiveUsers } from "../../users/dau";

type Seed = {
  url: string;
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

type Side = "helicone" | "experiential";

/** Point web's ClickHouse client at one side; both run in experiential mode. */
function useSide(side: Side) {
  const s = seed!;
  process.env.CLICKHOUSE_BACKEND = "experiential";
  process.env.CLICKHOUSE_HOST = s.url;
  if (side === "experiential") {
    // The deployment's dashboard login, under the compat layer's row policies.
    process.env.CLICKHOUSE_COMPAT_DATABASE = s.compat_database;
    process.env.CLICKHOUSE_USER = s.jawn_username;
    process.env.CLICKHOUSE_PASSWORD = s.jawn_password;
  } else {
    // Helicone's plain tables; the organization setting is ignored there.
    process.env.CLICKHOUSE_COMPAT_DATABASE = s.reference_database;
    process.env.CLICKHOUSE_USER = "default";
    process.env.CLICKHOUSE_PASSWORD = "";
  }
}

async function both<T>(
  org: string,
  fn: () => Promise<T>,
): Promise<{ helicone: T; experiential: T }> {
  useSide("helicone");
  const helicone = await runWithClickhouseOrg(org, fn);
  useSide("experiential");
  const experiential = await runWithClickhouseOrg(org, fn);
  return { helicone, experiential };
}

const timeFilter = () => ({
  start: new Date(Date.now() - 30 * 24 * 3600 * 1000),
  end: new Date(Date.now() + 60 * 1000),
});

const overTime = (orgId: string) => ({
  timeFilter: {
    start: timeFilter().start.toISOString(),
    end: timeFilter().end.toISOString(),
  },
  userFilter: "all" as const,
  orgId,
  dbIncrement: "day" as const,
  timeZoneDifference: 0,
});

// The Properties page's filter for one property key (components/templates/
// properties/useProperty.tsx).
const propertyFilter = {
  request_response_rmt: { search_properties: { team: { equals: "team" } } },
} as any;

// Each page's query, by the web route that serves it.
const PAGE_QUERIES: Record<string, (org: string) => Promise<unknown>> = {
  "POST /api/cache/total": (org) => getCacheCountClickhouse(org, timeFilter()),
  "POST /api/cache/total_savings": (org) =>
    getTotalSavingsClickhouse(org, timeFilter()),
  "POST /api/cache/time_saved": (org) =>
    getTimeSavedClickhouse(org, timeFilter()),
  "POST /api/cache/requests": (org) =>
    getTopCachedRequestsClickhouse(org, timeFilter()),
  "POST /api/cache/cacheHitsOverTime": (org) =>
    getXOverTimeCacheHits(
      overTime(org) as any,
      "sum(cache_hit_count) as count",
    ),
  "POST /api/metrics/totalRateLimits": (org) =>
    getTotalRateLimit("all", timeFilter(), org),
  "POST /api/metrics/rateLimitsOverTime": (org) =>
    getRateLimitOverTime(overTime(org) as any),
  "POST /api/metrics/errorCodes": (org) =>
    getErrorCodes("all", timeFilter(), org),
  // Helicone's own query names a column the table never had (`rating`), so it
  // fails on both sides; the two must still agree.
  "POST /api/metrics/feedback": (org) =>
    getTotalFeedback("all", timeFilter(), org),
  "POST /api/metrics/totalRequests": (org) =>
    getTotalRequests("all", timeFilter(), org),
  "POST /api/metrics/totalCost": (org) =>
    getTotalCost("all", timeFilter(), org),
  "POST /api/metrics/averageLatency": (org) =>
    getAverageLatency("all", timeFilter(), org),
  "POST /api/metrics/averageTimeToFirstToken": (org) =>
    getAverageTimeToFirstToken("all", timeFilter(), org),
  "POST /api/metrics/averageTokensPerRequest": (org) =>
    getTokensPerRequest("all", timeFilter(), org),
  "POST /api/metrics/activeUsers": (org) =>
    getActiveUsers("all", timeFilter(), org),
  "POST /api/metrics/totalThreats": (org) =>
    getTotalThreats("all", timeFilter(), org),
  "POST /api/property/totalCost": (org) =>
    getPropertyTotalCost(propertyFilter, timeFilter(), org),
  "POST /api/property/averageLatency": (org) =>
    getPropertyAverageLatency(propertyFilter, timeFilter(), org),
  "POST /api/property/totalRequests": (org) =>
    getPropertyTotalRequests(propertyFilter, timeFilter(), org),
  "POST /api/property/aggregatedKeyMetrics": (org) =>
    getAggregatedKeyMetrics(
      propertyFilter,
      timeFilter(),
      org,
      50,
      "property_value",
      "asc",
    ),
  "GET /api/propertiesV2/[property]/params": (org) =>
    getPropertyParamsV2(org, "team", ""),
  "dashboard daily active users": (org) => getDailyActiveUsers(org, "all"),
};

// Helicone's own queries that fail on its own table too (a missing `rating`
// column; toDateTime64 called without a precision, refused by ClickHouse 26):
// both sides must agree, and both error.
const BROKEN_IN_HELICONE = new Set([
  "POST /api/metrics/feedback",
  "POST /api/cache/cacheHitsOverTime",
]);

const sortRows = (value: unknown): unknown => {
  const result = value as { data?: unknown; error?: unknown };
  if (Array.isArray(result?.data)) {
    return {
      ...result,
      data: [...result.data]
        .map((row) => JSON.stringify(row))
        .sort()
        .map((row) => JSON.parse(row)),
    };
  }
  return value;
};

describe(
  "web's ClickHouse pages on Experiential's compatibility layer",
  {
    skip: !seed,
  },
  () => {
    for (const [route, query] of Object.entries(PAGE_QUERIES)) {
      it(`${route} answers as on Helicone's tables`, async () => {
        for (const org of [seed!.org_a, seed!.org_b]) {
          const { helicone, experiential } = await both(org, () => query(org));
          assert.deepEqual(sortRows(experiential), sortRows(helicone), route);
          const error = (experiential as { error?: unknown }).error;
          if (BROKEN_IN_HELICONE.has(route)) {
            assert.notEqual(
              error,
              null,
              `${route} is expected to fail on both`,
            );
          } else {
            assert.equal(error, null, route);
          }
        }
      });
    }

    it("covers the Cache and rate-limit pages with real rows", async () => {
      const org = seed!.org_a;
      const { experiential: hits } = await both(org, () =>
        getCacheCountClickhouse(org, timeFilter()),
      );
      const { experiential: limited } = await both(org, () =>
        getTotalRateLimit("all", timeFilter(), org),
      );
      assert.ok((hits.data ?? 0) > 0, "cache hits");
      assert.ok((limited.data ?? 0) > 0, "rate-limited requests");
    });

    it("answers one organization's pages with that organization's rows only", async () => {
      useSide("experiential");
      // Asked for org A's numbers while signed in as org B: the policy returns none.
      const crossed = await runWithClickhouseOrg(seed!.org_b, () =>
        getTotalRequests("all", timeFilter(), seed!.org_a),
      );
      assert.equal(crossed.data, 0);
      const own = await runWithClickhouseOrg(seed!.org_a, () =>
        getTotalRequests("all", timeFilter(), seed!.org_a),
      );
      assert.ok((own.data ?? 0) > 0);
    });

    it("refuses a query outside a signed-in organization", async () => {
      useSide("experiential");
      const result = await dbQueryClickhouse("SELECT 1", []);
      assert.equal(result.data, null);
    });
  },
);

describe("the organization scope", () => {
  it("fails without an organization and binds across awaits", async () => {
    assert.throws(
      () => clickhouseOrgSettings(undefined),
      MissingClickhouseOrgError,
    );
    const org = "0fd0cd38-7567-4d38-add4-f45f86a0be51";
    const seen = await runWithClickhouseOrg(org, async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
      return clickhouseOrgSettings();
    });
    assert.deepEqual(seen, {
      SQL_helicone_organization_id: org,
      quota_key: org,
    });
  });
});
