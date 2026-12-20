import { describe, it, expect } from "@jest/globals";
import { costOf, costOfPrompt } from "../../cost";
import { modelCostBreakdownFromRegistry } from "../../cost/costCalc";

describe("OpenAI GPT-4o cached input pricing", () => {
  const gpt4oModels = ["gpt-4o", "gpt-4o-2024-08-06", "gpt-4o-2024-11-20"];

  it("defines $1.25/1M cached input rate for gpt-4o-2024-11-20", () => {
    const cost = costOf({
      model: "gpt-4o-2024-11-20",
      provider: "OPENAI",
    });

    expect(cost).not.toBeNull();
    expect(cost?.prompt_token).toBe(0.0000025);
    expect(cost?.completion_token).toBe(0.00001);
    expect(cost?.prompt_cache_read_token).toBe(0.00000125);
  });

  it("calculates exact cached input cost for gpt-4o-2024-11-20 on OpenAI and Azure", () => {
    for (const provider of ["OPENAI", "AZURE"]) {
      const cachedOnlyCost = costOfPrompt({
        provider,
        model: "gpt-4o-2024-11-20",
        promptTokens: 0,
        promptCacheWriteTokens: 0,
        promptCacheReadTokens: 1_000_000,
        promptAudioTokens: 0,
        completionTokens: 0,
        completionAudioTokens: 0,
      });

      expect(cachedOnlyCost).toBeCloseTo(1.25, 10);

      const mixedCost = costOfPrompt({
        provider,
        model: "gpt-4o-2024-11-20",
        promptTokens: 800,
        promptCacheWriteTokens: 0,
        promptCacheReadTokens: 200,
        promptAudioTokens: 0,
        completionTokens: 500,
        completionAudioTokens: 0,
      });

      // 800 * $2.50/1M + 200 * $1.25/1M + 500 * $10.00/1M
      // = 0.002 + 0.00025 + 0.005 = 0.00725
      expect(mixedCost).toBeCloseTo(0.00725, 10);
    }
  });

  it("keeps cached input pricing consistent across gpt-4o, gpt-4o-2024-08-06, and gpt-4o-2024-11-20", () => {
    const baseCost = costOf({ model: "gpt-4o", provider: "OPENAI" });
    expect(baseCost).not.toBeNull();

    for (const model of gpt4oModels) {
      const modelCost = costOf({ model, provider: "OPENAI" });
      expect(modelCost).toEqual(baseCost);
    }

    // Verify consistency with v2 registry gpt-4o pricing (0.5x cachedInput multiplier)
    const registryBreakdown = modelCostBreakdownFromRegistry({
      modelUsage: {
        input: 800,
        output: 500,
        cacheDetails: {
          cachedInput: 200,
        },
      },
      providerModelId: "gpt-4o",
      provider: "openai",
    });

    const legacyCost = costOfPrompt({
      provider: "OPENAI",
      model: "gpt-4o-2024-11-20",
      promptTokens: 800,
      promptCacheWriteTokens: 0,
      promptCacheReadTokens: 200,
      promptAudioTokens: 0,
      completionTokens: 500,
      completionAudioTokens: 0,
    });

    expect(registryBreakdown).not.toBeNull();
    expect(legacyCost).toBeCloseTo(registryBreakdown!.totalCost, 10);
  });
});
