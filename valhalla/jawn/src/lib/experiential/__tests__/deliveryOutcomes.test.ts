import { describe, expect, it, jest } from "@jest/globals";

// The SSRF guard's verdict per host, set by each test.
const guard: Map<string, string | null> = new Map();
jest.mock("../../../utils/ssrfGuard", () => ({
  HOST_UNRESOLVED: "Host could not be resolved",
  validateExternalUrl: async (url: string) => {
    const verdict = guard.get(new URL(url).host) ?? null;
    return verdict === null ? { data: new URL(url), error: null } : { data: null, error: verdict };
  },
}));
// PostHog: what flush() does, set by each test.
const posthog: { failWith: unknown } = { failWith: undefined };
jest.mock("../../clients/PosthogUserClient", () => ({
  PosthogUserClient: class {
    captureEvent() {}
    async deliver() {
      if (posthog.failWith !== undefined) {
        throw posthog.failWith;
      }
    }
  },
}));

// eslint-disable-next-line import/first
import {
  DESTINATION_UNRESOLVED,
  deliverPreparedWebhook,
  prepareWebhook,
  sendToWebhook,
  sendToWebhookWithOutcome,
  webhookDeliveryOutcome,
} from "../../clients/webhookSender";
// eslint-disable-next-line import/first
import { PostHogHandler, posthogDeliveryOutcome } from "../../handlers/PostHogHandler";
// eslint-disable-next-line import/first
import { LytixHandler } from "../../handlers/LytixHandler";
// eslint-disable-next-line import/first
import { logUndelivered, needsRedelivery } from "../sideEffects";

const REQUEST = "88888888-8888-4888-8888-888888888888";

describe("webhook outcomes: only an HTTP status is the endpoint's answer", () => {
  it("maps each delivery failure", () => {
    expect(webhookDeliveryOutcome({ delivered: false, reason: "http_error", status: 500, detail: "500" }).status).toBe("answered");
    expect(webhookDeliveryOutcome({ delivered: false, reason: "redirect", status: 302, detail: "302" }).status).toBe("answered");
    expect(webhookDeliveryOutcome({ delivered: false, reason: "network_error", detail: "ECONNREFUSED" }).status).toBe("retry");
    expect(webhookDeliveryOutcome({ delivered: false, reason: "timeout", detail: "2 min" }).status).toBe("retry");
    expect(
      webhookDeliveryOutcome({ delivered: false, reason: "invalid_destination", detail: DESTINATION_UNRESOLVED }).status
    ).toBe("retry");
    expect(
      webhookDeliveryOutcome({
        delivered: false,
        reason: "invalid_destination",
        detail: "Destination cannot point to private or internal networks",
      }).status
    ).toBe("skipped");
  });

  const payload = {
    request: { id: REQUEST, body: "{}", user_id: "" },
    response: { body: "{}" },
    properties: {},
  } as never;
  const webhook = { destination: "https://hooks.example.com/x", hmac_key: "k", config: {} } as never;

  it("sends with the outcome, and Helicone's wrapper keeps its message", async () => {
    const delivered = await sendToWebhookWithOutcome(payload, webhook, {
      waitForLogging: false,
      deliver: async () => ({ delivered: true, status: 200 }),
    });
    expect(delivered.outcome).toEqual({ status: "delivered" });
    const reset = await sendToWebhookWithOutcome(payload, webhook, {
      waitForLogging: false,
      deliver: async () => ({ delivered: false, reason: "network_error", detail: "ECONNRESET" }),
    });
    expect(reset.outcome.status).toBe("retry");
    const helicone = await sendToWebhook(payload, webhook, {
      waitForLogging: false,
      deliver: async () => ({ delivered: false, reason: "http_error", status: 500, detail: "Webhook request failed with status 500" }),
    });
    expect(helicone.data).toBe("Failed to send webhook: Webhook request failed with status 500");
  });

  it("a sample-rate skip is finished", async () => {
    const skipped = await sendToWebhookWithOutcome(
      payload,
      { destination: "https://hooks.example.com/x", hmac_key: "k", config: { sampleRate: 0 } } as never,
      { waitForLogging: false, deliver: async () => ({ delivered: true, status: 200 }) }
    );
    expect(skipped.outcome.status).toBe("skipped");
  });
});

function posthogContext(host: string) {
  return {
    timingMetrics: [],
    message: {
      heliconeMeta: { posthogApiKey: "phc_x", posthogHost: host },
      log: {
        request: { id: REQUEST, userId: "", properties: {}, requestCreatedAt: new Date() },
        response: {},
      },
    },
    processedLog: { model: "m", request: { body: {} }, response: { body: {} } },
    legacyUsage: {},
  } as never;
}

describe("PostHog outcomes", () => {
  it("an HTTP refusal is PostHog's answer; a network error is retried", () => {
    const http = Object.assign(new Error("HTTP error"), { name: "PostHogFetchHttpError", status: 401 });
    expect(posthogDeliveryOutcome(http).status).toBe("answered");
    const network = Object.assign(new Error("Network error"), { name: "PostHogFetchNetworkError" });
    expect(posthogDeliveryOutcome(network).status).toBe("retry");
  });

  it("an unresolved host is retried, a refused one skipped, a sent one delivered", async () => {
    guard.set("ph.cold.example", "Host could not be resolved");
    guard.set("ph.inside.example", "Host is not allowed");
    const handler = new PostHogHandler({ awaitDelivery: true });
    await handler.handle(posthogContext("https://ph.cold.example"));
    await handler.handle(posthogContext("https://ph.inside.example"));
    await handler.handle(posthogContext("https://ph.ok.example"));
    await handler.handleResults();
    expect(handler.reports.map((r) => [r.destination, r.outcome.status])).toEqual([
      ["ph.cold.example", "retry"],
      ["ph.inside.example", "skipped"],
      ["ph.ok.example", "delivered"],
    ]);
    expect(needsRedelivery(handler.reports)).toBe(true);
  });
});

describe("Lytix outcomes", () => {
  function lytixContext(host: string, id: string) {
    return {
      timingMetrics: [],
      message: {
        heliconeMeta: { lytixKey: "lx", lytixHost: host },
        log: { request: { id, userId: "", properties: {} }, response: {} },
      },
      processedLog: { model: "m", request: { body: {}, properties: {} }, response: { body: {} } },
    } as never;
  }

  it("tries every event: a network error is retried, an answer is finished", async () => {
    const fetchMock = jest
      .spyOn(global, "fetch")
      .mockRejectedValueOnce(new TypeError("fetch failed"))
      .mockResolvedValueOnce(new Response("", { status: 401 }))
      .mockResolvedValueOnce(new Response("{}", { status: 200 }));
    const handler = new LytixHandler({ reportOutcomes: true });
    await handler.handle(lytixContext("https://lx.example", "a"));
    await handler.handle(lytixContext("https://lx.example", "b"));
    await handler.handle(lytixContext("https://lx.example", "c"));
    await handler.handleResults();
    fetchMock.mockRestore();
    expect(handler.reports.map((r) => [r.requestId, r.outcome.status])).toEqual([
      ["a", "retry"],
      ["b", "answered"],
      ["c", "delivered"],
    ]);
  });
});

describe("logUndelivered", () => {
  it("one line per side effect that was not delivered, with its retry verdict", () => {
    const lines: string[] = [];
    logUndelivered(
      [
        { effect: "webhook", requestId: "r", destination: "h", outcome: { status: "delivered" } },
        { effect: "posthog", requestId: "r", destination: "p", outcome: { status: "retry", detail: "EAI_AGAIN" } },
      ],
      (line) => lines.push(line)
    );
    expect(lines).toEqual([
      'experiential_side_effect_undelivered {"effect":"posthog","request_id":"r","destination":"p","status":"retry","reason":"EAI_AGAIN","retried":true}',
    ]);
  });
});

describe("a prepared webhook is the one Helicone sends", () => {
  const webhook = { destination: "https://hooks.example.com/x", hmac_key: "k", config: {} } as never;
  const payloadWith = (body: string) =>
    ({
      request: { id: REQUEST, body, user_id: "u1", model: "gpt-4o", provider: "OPENAI" },
      response: { body },
      properties: { a: "1" },
      metadata: { cost: 0.1 },
    }) as never;

  it("prepare then deliver sends the same destination, body and signature as sendToWebhookWithOutcome", async () => {
    const sent: unknown[][] = [];
    const deliver = async (...args: unknown[]) => {
      sent.push(args.slice(0, 3));
      return { delivered: true as const, status: 200 };
    };
    await sendToWebhookWithOutcome(payloadWith("{\"x\":1}"), webhook, { waitForLogging: false, deliver: deliver as never });
    const ready = prepareWebhook(payloadWith("{\"x\":1}"), webhook);
    expect("prepared" in ready).toBe(true);
    if (!("prepared" in ready)) return;
    const result = await deliverPreparedWebhook(ready.prepared, { deliver: deliver as never });
    expect(result.outcome).toEqual({ status: "delivered" });
    expect(sent[1]).toEqual(sent[0]);
  });

  it("holds bodies truncated as Helicone sends them (a held webhook stays small)", () => {
    const ready = prepareWebhook(payloadWith("x".repeat(2_000_000)), webhook);
    if (!("prepared" in ready)) throw new Error("not prepared");
    expect(ready.prepared.body.length).toBeLessThan(2_000);
  });

  it("a filtered or refused webhook is not prepared: its outcome is reported now", () => {
    const filtered = prepareWebhook(payloadWith("{}"), {
      destination: "https://hooks.example.com/x",
      hmac_key: "k",
      config: { propertyFilters: [{ key: "a", value: "2" }] },
    } as never);
    expect("send" in filtered && filtered.send.outcome.status).toBe("skipped");
    const internal = prepareWebhook(payloadWith("{}"), { destination: "http://10.0.0.1/x", hmac_key: "k", config: {} } as never);
    expect("send" in internal && internal.send.outcome.status).toBe("skipped");
  });
});

describe("logUndelivered logs only outcomes that matter", () => {
  it("logs a refusal and a retry, never a delivery or a configuration skip", () => {
    const lines: string[] = [];
    logUndelivered(
      [
        { effect: "webhook", requestId: "a", destination: "h", outcome: { status: "delivered" } },
        { effect: "webhook", requestId: "b", destination: "h", outcome: { status: "skipped", detail: "Skipping webhook due to sample rate" } },
        { effect: "posthog", requestId: "c", destination: "p", outcome: { status: "skipped", detail: "Invalid destination URL format" } },
        { effect: "webhook", requestId: "d", destination: "h", outcome: { status: "answered", detail: "Webhook request failed with status 500" } },
        { effect: "segment", requestId: "e", destination: "s", outcome: { status: "retry", detail: "ECONNRESET" } },
      ],
      (line) => lines.push(line)
    );
    expect(lines.map((l) => JSON.parse(l.slice(l.indexOf("{"))).request_id)).toEqual(["d", "e"]);
    expect(lines[0].startsWith("experiential_side_effect_undelivered ")).toBe(true);
  });
});
