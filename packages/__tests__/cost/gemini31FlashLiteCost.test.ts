import { modelCostBreakdownFromRegistry } from "../../cost/costCalc";
import { costOfPrompt } from "../../cost";

describe("Gemini 3.1 Flash-Lite GA pricing", () => {
  it.each([
    ["google-ai-studio", "gemini-3.1-flash-lite", 1],
    ["vertex", "gemini-3.1-flash-lite", 1],
    ["openrouter", "google/gemini-3.1-flash-lite", 1.055],
  ] as const)(
    "prices text, audio, and cache usage on %s",
    (provider, providerModelId, multiplier) => {
      const cost = modelCostBreakdownFromRegistry({
        provider,
        providerModelId,
        modelUsage: {
          input: 1_000_000,
          output: 1_000_000,
          cacheDetails: { cachedInput: 1_000_000 },
          audio: { input: 1_000_000, cachedInput: 1_000_000 },
        },
      });

      expect(cost?.inputCost).toBeCloseTo(0.25 * multiplier, 10);
      expect(cost?.outputCost).toBeCloseTo(1.5 * multiplier, 10);
      expect(cost?.cachedInputCost).toBeCloseTo(0.025 * multiplier, 10);
      expect(cost?.audio?.inputCost).toBeCloseTo(0.5 * multiplier, 10);
      expect(cost?.audio?.cachedInputCost).toBeCloseTo(0.05 * multiplier, 10);
    },
  );

  it.each([
    ["GOOGLE", "gemini-3.1-flash-lite"],
    ["OPENROUTER", "google/gemini-3.1-flash-lite"],
  ])("prices requests through legacy %s lookup", (provider, model) => {
    const cost = costOfPrompt({
      provider,
      model,
      promptTokens: 1_000_000,
      completionTokens: 1_000_000,
      promptCacheReadTokens: 1_000_000,
      promptAudioTokens: 1_000_000,
      promptCacheWriteTokens: 0,
      completionAudioTokens: 0,
    });

    expect(cost).toBeCloseTo(2.275, 10);
  });
});
