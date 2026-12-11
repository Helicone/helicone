import { describe, expect, it, jest } from "@jest/globals";

// The organization's Segment rows: an error, none, or a write key.
const db: { integration: "error" | "none" | "active" } = { integration: "active" };
jest.mock("../../shared/db/dbExecute", () => ({
  dbExecute: async (sql: string) => {
    if (sql.includes("FROM integrations")) {
      if (db.integration === "error") return { data: null, error: "connection reset" };
      if (db.integration === "none") return { data: [], error: null };
      return { data: [{ id: "i", integration_name: "segment" }], error: null };
    }
    return { data: [{ decrypted_provider_key: "wk" }], error: null };
  },
  dbQueryClickhouse: async () => ({ data: [], error: null }),
}));

// eslint-disable-next-line import/first
import { SegmentLogHandler } from "../../handlers/SegmentLogHandler";

let org = 0;
function context(id: string) {
  // A fresh organization per case: the config lookup caches a found write key.
  org += 1;
  return {
    timingMetrics: [],
    authParams: { organizationId: `org-${org}` },
    message: {
      heliconeMeta: {},
      log: {
        request: { id, userId: "u", properties: {}, requestCreatedAt: new Date("2026-12-11T00:00:00Z") },
        response: { status: 200 },
      },
    },
    processedLog: { model: "m", request: { properties: {} } },
    legacyUsage: {},
  } as never;
}

describe("Segment outcomes on Experiential's consumer", () => {
  it("a failed integration lookup is ours to retry; no integration is nothing to send", async () => {
    db.integration = "error";
    const failed = new SegmentLogHandler({ stableMessageIds: true });
    await failed.handle(context("r1"));
    expect(failed.reports.map((r) => r.outcome.status)).toEqual(["retry"]);

    db.integration = "none";
    const none = new SegmentLogHandler({ stableMessageIds: true });
    await none.handle(context("r2"));
    await none.handleResults();
    expect(none.reports).toEqual([]);
  });

  it("sent: delivered on 2xx, answered on a refusal, retried on no answer", async () => {
    db.integration = "active";
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockResolvedValueOnce(new Response("{}", { status: 200 }))
      .mockResolvedValueOnce(new Response("bad", { status: 400 }))
      .mockRejectedValueOnce(new TypeError("fetch failed"));
    const handler = new SegmentLogHandler({ stableMessageIds: true });
    await handler.handle(context("a"));
    await handler.handle(context("b"));
    await handler.handle(context("c"));
    await handler.handleResults();
    fetchMock.mockRestore();
    expect(handler.reports.map((r) => [r.requestId, r.outcome.status])).toEqual([
      ["a", "delivered"],
      ["b", "answered"],
      ["c", "retry"],
    ]);
  });
});
