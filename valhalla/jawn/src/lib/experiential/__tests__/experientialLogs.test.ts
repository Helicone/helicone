import { afterEach, describe, expect, it, jest } from "@jest/globals";
import { buildExperientialLog, sendExperientialLog } from "../experientialLogs";
import { KafkaMessageContents } from "../../handlers/HandlerContext";

const ORG = "22222222-2222-4222-8222-222222222222";

function message(
  overrides: Partial<KafkaMessageContents["heliconeMeta"]> = {},
): KafkaMessageContents {
  const start = new Date("2026-12-07T12:00:00Z");
  return {
    authorization: "Bearer sk-helicone-secret",
    heliconeMeta: {
      omitRequestLog: false,
      omitResponseLog: false,
      webhookEnabled: false,
      posthogApiKey: "phc_secret",
      ...overrides,
    },
    log: {
      request: {
        id: "req-1",
        userId: "user-1",
        properties: { "Helicone-Session-Id": "s1" },
        heliconeApiKeyId: 42,
        targetUrl: "",
        provider: "OPENAI",
        bodySize: 2,
        path: "async-unknown-path",
        requestCreatedAt: start,
        isStream: false,
      },
      response: {
        id: "req-1",
        status: 200,
        bodySize: 2,
        responseCreatedAt: new Date(start.getTime() + 500),
        delayMs: 500,
        promptTokens: 9,
        completionTokens: 4,
      },
    },
  };
}

describe("buildExperientialLog", () => {
  it("maps the async log and never carries a caller secret", async () => {
    const log = await buildExperientialLog(message(), ORG, {
      request: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      response: JSON.stringify({
        model: "gpt-4o-mini",
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      }),
    });
    expect(log.helicone_org_id).toBe(ORG);
    expect(log.helicone_api_key_id).toBe("42");
    expect(log.model).toBe("gpt-4o-mini");
    expect(log.usage?.prompt_tokens).toBe(9);
    expect(log.delay_ms).toBe(500);
    expect(log.properties).toEqual({ "Helicone-Session-Id": "s1" });
    const wire = JSON.stringify(log);
    expect(wire).not.toContain("sk-helicone-secret");
    expect(wire).not.toContain("phc_secret");
  });

  it("drops omitted bodies", async () => {
    const log = await buildExperientialLog(
      message({ omitRequestLog: true, omitResponseLog: true }),
      ORG,
      { request: "{}", response: "{}" },
    );
    expect(log.bodies).toBeUndefined();
    expect(log.storage_note).toBe("omitted");
  });
});

describe("sendExperientialLog", () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it("throws when the ingest stays down (the SDK sees a failure, not a silent drop)", async () => {
    process.env.EXPERIENTIAL_INGEST_URL = "https://ingest.example";
    process.env.EXPERIENTIAL_INGEST_SECRET = "s".repeat(40);
    global.fetch = jest.fn(
      async () => new Response("", { status: 503 }),
    ) as unknown as typeof fetch;
    jest.useFakeTimers({ advanceTimers: true });
    await expect(
      sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }),
    ).rejects.toThrow("did not take request req-1");
    jest.useRealTimers();
  }, 20_000);
});
