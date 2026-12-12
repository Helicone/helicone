/**
 * The Experiential log builder (the Helicone proxy service's sidecar) produces
 * the worker's own HeliconeLog for a request it did not serve itself.
 */
import { describe, expect, it } from "vitest";
import { buildHeliconeLog, LogBuildInput } from "../../src/lib/experiential/logBuilder";

const KEY = "Bearer sk-helicone-aaaaaaa-aaaaaaa-aaaaaaa-aaaaaaa";

function input(overrides: Partial<LogBuildInput> = {}): LogBuildInput {
  return {
    auth: { organizationId: "75b7aa3c-1a41-43e3-b770-c21ce045de46", heliconeApiKeyId: 42 },
    org: { tier: "pro", percentLog: 100_000, freeLimitExceeded: null },
    request: {
      url: "https://oai.helicone.ai/v1/chat/completions",
      method: "POST",
      headers: [
        ["content-type", "application/json"],
        ["helicone-auth", KEY],
        ["helicone-property-team", "alpha"],
        ["helicone-user-id", "u1"],
        ["helicone-request-id", "0b2c6d6e-2a7c-4b38-9e0b-6f1f6f0a1b2c"],
        ["helicone-session-id", "s1"],
      ],
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
      startTime: "2026-12-12T00:00:00.000Z",
      apiBase: "https://api.openai.com",
      provider: "OPENAI",
      countryCode: "US",
      requestReferrer: null,
      threat: null,
      extraProperties: {},
    },
    response: {
      status: 200,
      headers: [["content-type", "application/json"]],
      chunks: [
        JSON.stringify({
          id: "chatcmpl-1",
          model: "gpt-4o-mini-2024-07-18",
          choices: [{ index: 0, message: { role: "assistant", content: "hello" } }],
          usage: { prompt_tokens: 16, completion_tokens: 29, total_tokens: 45 },
        }),
      ],
      endTime: "2026-12-12T00:00:00.420Z",
      timeToFirstTokenMs: null,
      endReason: "done",
    },
    cachedHeaders: null,
    storeBodies: true,
    fallback: null,
    ...overrides,
  };
}

describe("buildHeliconeLog", () => {
  it("prices and attributes a request exactly as the worker logs it", async () => {
    const log = await buildHeliconeLog(input());
    expect(log).not.toBeNull();
    expect(log!.request_id).toBe("0b2c6d6e-2a7c-4b38-9e0b-6f1f6f0a1b2c");
    expect(log!.helicone_api_key_id).toBe("42");
    expect(log!.model).toBe("gpt-4o-mini-2024-07-18");
    expect(log!.properties).toMatchObject({ team: "alpha", "Helicone-Session-Id": "s1" });
    expect(log!.user_id).toBe("u1");
    expect(log!.country_code).toBe("US");
    // gpt-4o-mini: 16 x $0.15/M + 29 x $0.60/M = $0.0000198 = 19,800 nano-USD.
    expect(log!.cost_nano_usd).toBe(19_800);
    expect(log!.consumer_message).toBeDefined();
  });

  it("follows the worker's free-tier storage rule", async () => {
    const month = new Date().toISOString().slice(0, 7);
    const log = await buildHeliconeLog(
      input({ org: { tier: "free", percentLog: 100_000, freeLimitExceeded: month } })
    );
    expect(log!.storage_note).toBe("not_stored_exceeded_free");
    expect(log!.bodies).toBeUndefined();
  });

  it("logs nothing without a Helicone key, as the worker", async () => {
    const base = input();
    const headers = base.request.headers.filter(([name]) => name !== "helicone-auth");
    expect(await buildHeliconeLog({ ...base, request: { ...base.request, headers } })).toBeNull();
  });

  it("maps a cancelled stream to Helicone's -3", async () => {
    const log = await buildHeliconeLog(
      input({ response: { ...input().response, endReason: "cancel" } })
    );
    expect(log!.status).toBe(-3);
  });
});

describe("buildHeliconeLog for an AI Gateway attempt", () => {
  const gateway = {
    source: "gpt-4o-mini/openai/ptb",
    provider: "openai",
    providerModelId: "gpt-4o-mini",
    authType: "ptb" as const,
    bodyMapping: "OPENAI",
    responseFormat: "OPENAI",
    attemptIndex: 1,
    final: false,
    costUsd: 0.0000198,
    originalOpenAIRequest: null,
  };

  it("carries the gateway facts the worker logs", async () => {
    const base = input();
    const log = await buildHeliconeLog({
      ...base,
      request: { ...base.request, url: "https://ai-gateway.helicone.ai/v1/chat/completions", requestReferrer: "ai-gateway" },
      gateway,
    });
    expect(log!.passthrough_billing).toBe(true);
    expect(log!.gateway_provider).toBe("openai");
    expect(log!.gateway_model).toBe("gpt-4o-mini");
    expect(log!.provider_model_id).toBe("gpt-4o-mini");
    expect(log!.body_mapping).toBe("OPENAI");
    expect(log!.attempt_index).toBe(1);
    expect(log!.attempt_final).toBe(false);
    expect(log!.request_referrer).toBe("ai-gateway");
  });

  it("logs the error record with the last attempt's facts and no attempt index", async () => {
    const base = input();
    const envelope = JSON.stringify({ success: false, error: { code: "request_failed", message: "Insufficient credits" } });
    const log = await buildHeliconeLog({
      ...base,
      request: { ...base.request, provider: "CUSTOM", requestReferrer: "ai-gateway" },
      response: { ...base.response, status: 429, chunks: [envelope] },
      gateway: { ...gateway, authType: "byok", attemptIndex: null, final: true, costUsd: null },
    });
    expect(log!.status).toBe(429);
    expect(log!.provider).toBe("openai");
    expect(log!.passthrough_billing).toBe(false);
    expect(log!.attempt_index).toBeUndefined();
  });
});

import { price } from "../../src/lib/experiential/pricing";

describe("price", () => {
  it("holds the worker's worst case and prices usage from the registry", () => {
    const answer = price({
      provider: "openai",
      providerModelId: "gpt-4o-mini",
      usage: { input: 16, output: 29 },
    });
    expect(answer.holdError).toBeNull();
    expect(answer.holdUsd).toBeGreaterThan(0);
    expect(answer.costUsd).toBeCloseTo(0.0000198, 10);
  });

  it("refuses a hold the worker could not price", () => {
    const answer = price({ provider: "openai", providerModelId: "no-such-model" });
    expect(answer.holdUsd).toBeNull();
    expect(answer.holdError).toBe("Cost not supported for openai/no-such-model");
  });
});

describe("the manual logger (logAsync)", () => {
  const envelope = {
    providerRequest: {
      url: "custom-model-nopath",
      json: { model: "my-model", messages: [{ role: "user", content: "hi" }] },
      meta: {
        "Helicone-Request-Id": "5f0c0f6c-0c4b-4a43-9d8c-2f0d3e8f1a11",
        "Helicone-Property-Source": "manual",
      },
    },
    providerResponse: {
      json: { id: "r1", choices: [{ message: { role: "assistant", content: "yo" } }] },
      status: 200,
      headers: { "content-type": "application/json" },
    },
    timing: {
      startTime: { seconds: 1_765_500_000, milliseconds: 100 },
      endTime: { seconds: 1_765_500_001, milliseconds: 600 },
    },
  };
  const request = (body: unknown, headers: [string, string][] = [["authorization", KEY]]) => ({
    url: "https://api.worker.helicone.ai/custom/v1/log",
    method: "POST",
    headers: [["content-type", "application/json"], ...headers] as [string, string][],
    body: JSON.stringify(body),
  });

  it("answers the worker's refusals and the meta's request id", async () => {
    const { checkAsyncLog } = await import("../../src/lib/experiential/logBuilder");
    expect(await checkAsyncLog(request(envelope, []))).toEqual({
      refusal: { status: 401, body: "Unauthorized" },
    });
    expect(await checkAsyncLog(request({ providerRequest: envelope.providerRequest }))).toEqual({
      refusal: {
        status: 400,
        body: JSON.stringify({
          error:
            "One of the required fields is missing, providerRequest, providerResponse, or timing",
        }),
      },
    });
    expect(await checkAsyncLog(request(envelope))).toEqual({
      requestId: "5f0c0f6c-0c4b-4a43-9d8c-2f0d3e8f1a11",
      authError: null,
    });
  });

  it("builds the log logAsync writes: the envelope as the request body, the given times", async () => {
    const { buildAsyncHeliconeLog } = await import("../../src/lib/experiential/logBuilder");
    const log = await buildAsyncHeliconeLog({
      auth: { organizationId: "75b7aa3c-1a41-43e3-b770-c21ce045de46", heliconeApiKeyId: 42 },
      org: { tier: "pro", percentLog: 100_000, freeLimitExceeded: null },
      provider: "CUSTOM",
      request: { ...request(envelope), receivedAt: "2026-12-12T00:00:00.000Z", countryCode: "DE" },
    });
    expect(log).not.toBeNull();
    expect(log!.request_id).toBe("5f0c0f6c-0c4b-4a43-9d8c-2f0d3e8f1a11");
    expect(log!.properties).toMatchObject({ source: "manual" });
    expect(log!.country_code).toBe("DE");
    expect(log!.provider).toBe("CUSTOM");
  });
});
