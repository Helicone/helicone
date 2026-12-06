import { describe, it, expect } from "@jest/globals";
import { costOf } from "../../../cost";
import { ResponsesAPIEnabledProviders } from "../../../cost/models/providers";
import { InferenceNetProvider } from "../../../cost/models/providers/inference-net";
import { registry } from "../../../cost/models/registry";
import { isFirstPartyTargetForProvider } from "../../../cost/providers/firstPartyOrigins";
import { isApprovedApiBase } from "../../../cost/providers/mappings";

describe("Inference.net provider", () => {
  const provider = new InferenceNetProvider();

  it("constructs the OpenAI-compatible chat completions URL", () => {
    expect(provider.displayName).toBe("Inference.net");
    expect(provider.baseUrl).toBe("https://api.inference.net/");
    expect(provider.buildUrl({} as any, {} as any)).toBe(
      "https://api.inference.net/v1/chat/completions"
    );
  });

  it("approves api.inference.net and us.api.inference.net as API bases and first-party vault origins", () => {
    expect(isApprovedApiBase("https://api.inference.net/v1")).toBe(true);
    expect(isApprovedApiBase("https://us.api.inference.net/v1")).toBe(true);
    expect(isApprovedApiBase("https://evil.api.inference.net/v1")).toBe(false);
    expect(
      isFirstPartyTargetForProvider(
        "inference-net",
        null,
        "https://api.inference.net/v1/chat/completions"
      )
    ).toBe(true);
    expect(
      isFirstPartyTargetForProvider(
        "inference-net",
        null,
        "https://us.api.inference.net/v1/chat/completions"
      )
    ).toBe(true);
    expect(
      isFirstPartyTargetForProvider(
        "INFERENCE_NET",
        null,
        "https://api.inference.net/v1/chat/completions"
      )
    ).toBe(true);
    expect(
      isFirstPartyTargetForProvider(
        "INFERENCE_NET",
        null,
        "https://us.api.inference.net/v1/chat/completions"
      )
    ).toBe(true);
    expect(
      isFirstPartyTargetForProvider(
        "inference-net",
        null,
        "https://evil.api.inference.net/v1"
      )
    ).toBe(false);
    expect(
      isFirstPartyTargetForProvider(
        "inference-net",
        null,
        "https://evil.example.com/v1"
      )
    ).toBe(false);
  });

  it("resolves live pricing rows in costOf for INFERENCE_NET", () => {
    const deepseek = costOf({
      model: "deepseek-v4.1-flash",
      provider: "INFERENCE_NET",
    });
    expect(deepseek).toEqual({
      prompt_token: 0.000000103,
      completion_token: 0.0000006,
      prompt_cache_read_token: 0.000000007,
    });

    const glm = costOf({
      model: "glm-5.3",
      provider: "INFERENCE_NET",
    });
    expect(glm).toEqual({
      prompt_token: 0.000000084,
      completion_token: 0.000003,
      prompt_cache_read_token: 0.000000079,
    });
  });

  it("registers BYOK model endpoints in the v2 registry", () => {
    const config = registry.getModelProviderConfig(
      "deepseek-v3.2",
      "inference-net"
    );
    expect(config.error).toBeNull();
    expect(config.data?.providerModelId).toBe("deepseek-v3.2");
    expect(config.data?.ptbEnabled).toBe(false);
    expect(config.data?.maxCompletionTokens).toBe(65_536);
    expect(config.data?.supportedParameters).not.toContain("tools");
    expect(config.data?.supportedParameters).not.toContain("tool_choice");
    expect(config.data?.pricing[0]?.input).toBe(0.0000007);
    expect(config.data?.pricing[0]?.output).toBe(0.000002);

    const llamaConfig = registry.getModelProviderConfig(
      "llama-3.3-70b-instruct",
      "inference-net"
    );
    expect(llamaConfig.error).toBeNull();
    expect(llamaConfig.data?.maxCompletionTokens).toBe(128_000);
    expect(llamaConfig.data?.supportedParameters).not.toContain("tools");

    const kimiConfig = registry.getModelProviderConfig(
      "kimi-k2.5",
      "inference-net"
    );
    expect(kimiConfig.error).toBeNull();
    expect(kimiConfig.data?.maxCompletionTokens).toBe(262_144);
    expect(kimiConfig.data?.supportedParameters).not.toContain("tools");

    expect(ResponsesAPIEnabledProviders).toContain("inference-net");
  });
});
