/**
 * jawn's rmt numbers, derived in the worker: model, usage, cost.
 */
import { describe, expect, it } from "vitest";
import {
  calculateModel,
  computeLogMetrics,
  modelFromPath,
  requestModel,
} from "../../../packages/cost/experiential/logMetrics";

describe("model", () => {
  it("prefers override, then response, then request, then path", () => {
    expect(calculateModel("req", "resp", "over", "path")).toBe("over");
    expect(calculateModel("req", "resp", undefined, "path")).toBe("resp");
    expect(calculateModel("req", undefined, undefined, "path")).toBe("req");
    expect(calculateModel(undefined, undefined, undefined, "path")).toBe(
      "path"
    );
  });

  it("names non-LLM async logs as jawn did", () => {
    expect(requestModel({ _type: "tool", toolName: "search" }, "")).toBe(
      "tool:search"
    );
    expect(requestModel({ _type: "data", name: "rows" }, "")).toBe("data:rows");
    expect(requestModel({ _type: "vector_db" }, "")).toBe("vector_db");
    expect(requestModel({ assistant_id: "a" }, "")).toBe("assistant-call");
    expect(requestModel({}, "https://api.firecrawl.dev/v1/scrape")).toBe(
      "firecrawl/scrape"
    );
  });

  it("reads the model from an engines or models path", () => {
    expect(modelFromPath("/v1/engines/davinci/completions")).toBe("davinci");
    expect(modelFromPath("/v1beta/models/gemini-pro:generateContent")).toBe(
      "gemini-pro"
    );
  });
});

describe("computeLogMetrics", () => {
  it("prices an OpenAI chat completion through the registry", async () => {
    const response = {
      id: "c",
      model: "gpt-4o-mini",
      choices: [{ message: { role: "assistant", content: "hi" } }],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 500,
        prompt_tokens_details: { cached_tokens: 200 },
      },
    };
    const metrics = await computeLogMetrics({
      requestText: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      responseText: JSON.stringify(response),
      isStream: false,
      provider: "OPENAI",
      path: "/v1/chat/completions",
      targetUrl: "https://api.openai.com/v1/chat/completions",
      legacy: {
        model: "gpt-4o-mini",
        prompt_tokens: 1000,
        completion_tokens: 500,
      },
    });
    expect(metrics.model).toBe("gpt-4o-mini");
    expect(metrics.usage.completion_tokens).toBe(500);
    expect(metrics.usage.prompt_cache_read_tokens).toBe(200);
    expect(metrics.costNanoUsd).toBeGreaterThan(0);
    expect(Number.isInteger(metrics.costNanoUsd)).toBe(true);
  });

  it("falls back to the legacy usage when the registry has nothing", async () => {
    const metrics = await computeLogMetrics({
      requestText: "{}",
      responseText: "not json",
      isStream: false,
      provider: "CUSTOM",
      path: "/custom/v1/log",
      targetUrl: "",
      legacy: { model: "my-model", prompt_tokens: 7, completion_tokens: 3 },
    });
    expect(metrics.model).toBe("my-model");
    expect(metrics.usage.prompt_tokens).toBe(7);
    expect(metrics.usage.completion_tokens).toBe(3);
    expect(metrics.costNanoUsd).toBe(0);
  });

  it("prices an AI Gateway request only from the registry (zero otherwise)", async () => {
    const metrics = await computeLogMetrics({
      requestText: "{}",
      responseText: "garbage",
      isStream: false,
      provider: "OPENAI",
      path: "/v1/chat/completions",
      targetUrl: "",
      gatewayModel: "gpt-4o-mini",
      gatewayProvider: "openai",
      providerModelId: "gpt-4o-mini",
      requestReferrer: "ai-gateway",
      legacy: { prompt_tokens: 10, completion_tokens: 10 },
    });
    expect(metrics.model).toBe("gpt-4o-mini");
    expect(metrics.costNanoUsd).toBe(0);
  });
});
