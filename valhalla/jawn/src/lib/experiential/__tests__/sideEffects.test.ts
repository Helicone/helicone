import { describe, expect, it, jest } from "@jest/globals";

// The PostHog client: what each event carried, and whether it was flushed.
const posthog: {
  captured: { distinctId: string; uuid?: string }[];
  delivered: number;
  failDelivery: boolean;
} = { captured: [], delivered: 0, failDelivery: false };

jest.mock("../../clients/PosthogUserClient", () => ({
  PosthogUserClient: class {
    captureEvent(
      _event: string,
      _properties: unknown,
      _timestamp: Date,
      distinctId: string,
      uuid?: string
    ) {
      posthog.captured.push({ distinctId, uuid });
    }
    async deliver() {
      if (posthog.failDelivery) {
        throw new Error("PostHog said 401");
      }
      posthog.delivered += 1;
    }
  },
}));
jest.mock("../../../utils/ssrfGuard", () => ({
  validateExternalUrl: async () => ({ data: true, error: null }),
}));

// eslint-disable-next-line import/first
import { PostHogHandler } from "../../handlers/PostHogHandler";
// eslint-disable-next-line import/first
import {
  awaitSideEffects,
  segmentMessageId,
  sideEffectsTimeoutMs,
  stableEventUuid,
} from "../sideEffects";

const REQUEST = "77777777-7777-4777-8777-777777777777";

function posthogContext(userId: string) {
  return {
    timingMetrics: [],
    message: {
      heliconeMeta: { posthogApiKey: "phc_x" },
      log: {
        request: {
          id: REQUEST,
          userId,
          properties: {},
          requestCreatedAt: new Date("2026-12-10T10:00:00Z"),
        },
        response: {},
      },
    },
    processedLog: { model: "m", request: { body: {} }, response: { body: {} } },
    legacyUsage: {},
  } as never;
}

describe("stable ids", () => {
  it("one uuid per (kind, request), in RFC 9562 form", () => {
    const a = stableEventUuid("helicone_request_response", REQUEST);
    expect(a).toBe(stableEventUuid("helicone_request_response", REQUEST));
    expect(a).not.toBe(stableEventUuid("other", REQUEST));
    expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-8[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(segmentMessageId(REQUEST)).toBe(`helicone-request-${REQUEST}`);
  });

  it("the bound is an integer of seconds from 1 to 600", () => {
    expect(sideEffectsTimeoutMs({} as NodeJS.ProcessEnv)).toBe(150_000);
    expect(
      sideEffectsTimeoutMs({ EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS: "20" } as NodeJS.ProcessEnv)
    ).toBe(20_000);
    expect(() =>
      sideEffectsTimeoutMs({ EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS: "0" } as NodeJS.ProcessEnv)
    ).toThrow();
  });

  it("awaitSideEffects: done, timeout or error", async () => {
    expect(await awaitSideEffects([async () => 1], 1_000)).toEqual({ done: true });
    expect(await awaitSideEffects([() => new Promise(() => undefined)], 10)).toEqual({
      done: false,
      reason: "timeout",
    });
    const failed = await awaitSideEffects([async () => { throw new Error("x"); }], 1_000);
    expect(failed).toEqual({ done: false, reason: "error", detail: "x" });
  });
});

describe("PostHogHandler", () => {
  it("on Experiential's consumer: stable uuid and distinct_id, delivered before it resolves", async () => {
    posthog.captured = [];
    posthog.delivered = 0;
    const handler = new PostHogHandler({ awaitDelivery: true });
    await handler.handle(posthogContext(""));
    await handler.handleResults();
    expect(posthog.captured).toEqual([
      { distinctId: REQUEST, uuid: stableEventUuid("helicone_request_response", REQUEST) },
    ]);
    expect(posthog.delivered).toBe(1);
  });

  it("a refused delivery is a finished attempt (no redelivery for it)", async () => {
    posthog.failDelivery = true;
    const handler = new PostHogHandler({ awaitDelivery: true });
    await handler.handle(posthogContext("user-1"));
    const result = await handler.handleResults();
    posthog.failDelivery = false;
    expect(result.error).toBeNull();
  });

  it("on Helicone's consumer: unchanged (random distinct_id, no uuid, no flush)", async () => {
    posthog.captured = [];
    posthog.delivered = 0;
    const handler = new PostHogHandler();
    await handler.handle(posthogContext(""));
    await handler.handleResults();
    expect(posthog.captured).toHaveLength(1);
    expect(posthog.captured[0].uuid).toBeUndefined();
    expect(posthog.captured[0].distinctId).not.toBe(REQUEST);
    expect(posthog.delivered).toBe(0);
  });
});
