import { describe, expect, it, jest } from "@jest/globals";

const mockAnnotations: unknown[] = [];
jest.mock("../../db/ClickhouseWrapper", () => ({
  ...(jest.requireActual("../../db/ClickhouseWrapper") as object),
  clickhouseDb: {
    insertRequestAnnotations: async (rows: unknown[]) => {
      mockAnnotations.push(...rows);
      return { data: "ok", error: null };
    },
  },
}));

// eslint-disable-next-line import/first
import { LoggingHandler } from "../LoggingHandler";
// eslint-disable-next-line import/first
import { HandlerContext } from "../HandlerContext";

function context(): HandlerContext {
  const now = new Date();
  const ctx = new HandlerContext({
    authorization: "",
    heliconeMeta: { omitRequestLog: false, omitResponseLog: false, webhookEnabled: false },
    log: {
      request: {
        id: "req-scored",
        userId: "u",
        properties: {},
        targetUrl: "https://api.openai.com/v1/chat/completions",
        provider: "OPENAI",
        bodySize: 2,
        path: "/v1/chat/completions",
        requestCreatedAt: now,
        isStream: false,
      },
      response: { id: "r", status: 200, bodySize: 2, responseCreatedAt: now, delayMs: 1 },
    },
  } as never);
  ctx.orgParams = {
    id: "66666666-6666-4666-8666-666666666666",
    tier: "pro-20250202",
    percentLog: 100000,
    has_onboarded: true,
    has_integrated: true,
    freeLimitExceeded: null,
  };
  ctx.processedLog.request.body = { model: "m" };
  ctx.processedLog.response.body = { ok: true };
  ctx.processedLog.request.scores = { quality: true, relevance: 3 };
  return ctx;
}

describe("LoggingHandler on Experiential's log consumer", () => {
  it("stores online evaluators' scores as score annotations (the row's map is not written)", async () => {
    const handler = new LoggingHandler({} as never, {} as never, {} as never, {
      postgresOnly: true,
    });
    const result = await handler.handle(context());
    expect(result.error).toBeNull();
    expect(mockAnnotations).toEqual([
      { request_id: "req-scored", kind: "score", key: "quality", value: "1" },
      { request_id: "req-scored", kind: "score", key: "relevance", value: "3" },
    ]);
  });

  it("writes no annotation in Helicone's own mode (the row carries the scores)", async () => {
    mockAnnotations.length = 0;
    const handler = new LoggingHandler({} as never, {} as never, {} as never);
    await handler.handle(context());
    expect(mockAnnotations).toEqual([]);
  });
});
