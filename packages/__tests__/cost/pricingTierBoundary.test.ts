import { describe, expect, it } from "@jest/globals";
import type { ModelProviderName } from "../../cost/models/providers";
import { modelCostBreakdownFromRegistry } from "../../cost/costCalc";

const inputCostAt = (
  input: number,
  provider: ModelProviderName,
  providerModelId: string,
) =>
  modelCostBreakdownFromRegistry({
    modelUsage: { input, output: 0 },
    provider,
    providerModelId,
  })?.inputCost;

describe("long-context pricing tier boundaries", () => {
  it("bills Google's higher tier strictly above 200k tokens", () => {
    // Google documents $1.25/M up to and including 200k, $2.50/M above it.
    expect(
      inputCostAt(
        199_999,
        "google-ai-studio" as ModelProviderName,
        "gemini-2.5-pro",
      ),
    ).toBeCloseTo(199_999 * 0.00000125, 10);
    expect(
      inputCostAt(
        200_000,
        "google-ai-studio" as ModelProviderName,
        "gemini-2.5-pro",
      ),
    ).toBeCloseTo(0.25, 10);
    expect(
      inputCostAt(
        200_001,
        "google-ai-studio" as ModelProviderName,
        "gemini-2.5-pro",
      ),
    ).toBeCloseTo(200_001 * 0.0000025, 10);
  });

  it("bills OpenAI's higher tier strictly above 272k tokens", () => {
    expect(
      inputCostAt(272_000, "openai" as ModelProviderName, "gpt-5.4"),
    ).toBeCloseTo(272_000 * 0.0000025, 10);
    expect(
      inputCostAt(272_001, "openai" as ModelProviderName, "gpt-5.4"),
    ).toBeCloseTo(272_001 * 0.000005, 10);
  });

  it("counts cached prompt tokens toward OpenAI's long-context threshold", () => {
    const at = (input: number, cachedInput: number) =>
      modelCostBreakdownFromRegistry({
        modelUsage: {
          input,
          output: 0,
          cacheDetails: { cachedInput, write5m: 0, write1h: 0 },
        },
        provider: "openai" as ModelProviderName,
        providerModelId: "gpt-5.4",
      })?.inputCost;

    // The threshold is on the full prompt, not just the uncached part.
    expect(at(172_000, 100_000)).toBeCloseTo(172_000 * 0.0000025, 10);
    expect(at(172_001, 100_000)).toBeCloseTo(172_001 * 0.000005, 10);
  });

  it("keeps inclusive thresholds for tiers without the flag", () => {
    // Anthropic rows do not carry thresholdExclusive, so 200k is still
    // billed at the higher tier.
    expect(
      inputCostAt(
        199_999,
        "anthropic" as ModelProviderName,
        "claude-sonnet-4-20250514",
      ),
    ).toBeCloseTo(199_999 * 0.000003, 10);
    expect(
      inputCostAt(
        200_000,
        "anthropic" as ModelProviderName,
        "claude-sonnet-4-20250514",
      ),
    ).toBeCloseTo(200_000 * 0.000006, 10);
  });
});
