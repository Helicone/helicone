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
