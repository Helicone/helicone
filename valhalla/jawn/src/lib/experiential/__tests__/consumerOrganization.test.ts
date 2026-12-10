import { describe, expect, it, jest } from "@jest/globals";

const mockQueries: { sql: string; params: unknown[] }[] = [];
jest.mock("../../shared/db/dbExecute", () => ({
  dbExecute: async (sql: string, params: unknown[]) => {
    mockQueries.push({ sql, params });
    return {
      data: [
        {
          id: "55555555-5555-4555-8555-555555555555",
          tier: "free",
          percent_to_log: 100000,
          has_onboarded: true,
          has_integrated: true,
          free_limit_exceeded: "2026-11",
        },
      ],
      error: null,
    };
  },
}));

// eslint-disable-next-line import/first
import { ExperientialOrgHandler } from "../consumerHandlers";
// eslint-disable-next-line import/first
import { AbstractLogHandler } from "../../handlers/AbstractLogHandler";
// eslint-disable-next-line import/first
import { HandlerContext } from "../../handlers/HandlerContext";
// eslint-disable-next-line import/first
import { ok, PromiseGenericResult } from "../../../packages/common/result";

process.env.REQUEST_CACHE_KEY = process.env.REQUEST_CACHE_KEY ?? "ab".repeat(32);

class Next extends AbstractLogHandler {
  public context: HandlerContext | undefined;
  async handle(context: HandlerContext): PromiseGenericResult<string> {
    this.context = context;
    return ok("done");
  }
}

describe("the consumer's organization (preview proof, 2026-12-10)", () => {
  it("is read by id, with no member join (the consumer has no user)", async () => {
    const handler = new ExperientialOrgHandler(() => "55555555-5555-4555-8555-555555555555");
    const next = new Next();
    handler.setNext(next);
    const context = new HandlerContext({
      authorization: "",
      heliconeMeta: { omitRequestLog: false, omitResponseLog: false, webhookEnabled: false },
      log: { request: { id: "r" }, response: { id: "r" } },
    } as never);
    const result = await handler.handle(context);
    expect(result.error).toBeNull();
    expect(mockQueries[0].sql).not.toMatch(/organization_member/);
    expect(mockQueries[0].params).toEqual(["55555555-5555-4555-8555-555555555555"]);
    expect(next.context?.orgParams).toEqual({
      tier: "free",
      id: "55555555-5555-4555-8555-555555555555",
      percentLog: 100000,
      has_onboarded: true,
      has_integrated: true,
      freeLimitExceeded: "2026-11",
    });
  });
});
