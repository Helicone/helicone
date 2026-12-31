import { costOf } from "../../cost";
import { calculateModelCostBreakdown } from "../../cost/models/calculate-cost";
import { registry } from "../../cost/models/registry";
import { providers } from "../../cost/models/providers";
import { getUsageProcessor } from "../../cost/usage/getUsageProcessor";
import { isApprovedApiBase } from "../../cost/providers/mappings";
import { isFirstPartyTargetForProvider } from "../../cost/providers/firstPartyOrigins";

const models = [
  [
    "deepseek-v4.1-flash-1214",
    "deepseek/deepseek-v4.1-flash-1214",
    0.044,
    0.0012,
    0.22,
  ],
  ["kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro", 2, 0.2, 10],
  ["glm-5.3", "z-ai/glm-5.3", 0.9, 0.2, 4],
  ["glm-5.3-flash", "z-ai/glm-5.3-flash", 0.15, 0.03, 0.5],
] as const;

describe("Protoface registry and pricing", () => {
  it.each(models)(
    "resolves %s and keeps both cost registries consistent",
    (model, apiModel, input, cached, output) => {
      const config = registry.getModelProviderConfig(model, "protoface");
      expect(config.error).toBeNull();
      expect(config.data?.providerModelId).toBe(apiModel);
      expect(config.data?.ptbEnabled).toBe(false);
      expect(registry.getEndpointsByModel(model).data).toHaveLength(1);
      expect(
        registry.getPtbEndpointsByProvider(model, "protoface").data,
      ).toHaveLength(0);

      const price = config.data!.pricing[0];
      expect(price.input * 1_000_000).toBeCloseTo(input, 12);
      expect(price.output * 1_000_000).toBeCloseTo(output, 12);
      expect(
        price.input * price.cacheMultipliers!.cachedInput * 1_000_000,
      ).toBeCloseTo(cached, 12);

      const legacy = costOf({ model: apiModel, provider: "PROTOFACE" });
      expect(legacy?.prompt_token).toBe(price.input);
      expect(legacy?.completion_token).toBe(price.output);
      expect(legacy?.prompt_cache_read_token).toBeCloseTo(
        cached / 1_000_000,
        15,
      );
    },
  );

  it("charges cached input and reasoning tokens once in both response formats", async () => {
    const processor = getUsageProcessor("protoface")!;
    const response = {
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 200,
        prompt_tokens_details: { cached_tokens: 800 },
        completion_tokens_details: { reasoning_tokens: 50 },
      },
    };
    for (const isStream of [false, true]) {
      const parsed = await processor.parse({
        model: "deepseek/deepseek-v4.1-flash-1214",
        isStream,
        responseBody: isStream
          ? `data: ${JSON.stringify(response)}\n\ndata: [DONE]\n\n`
          : JSON.stringify(response),
      });
      expect(parsed.error).toBeNull();
      expect(parsed.data).toMatchObject({
        input: 200,
        output: 150,
        thinking: 50,
        cacheDetails: { cachedInput: 800 },
      });
      const cost = calculateModelCostBreakdown({
        modelUsage: parsed.data!,
        providerModelId: "deepseek/deepseek-v4.1-flash-1214",
        provider: "protoface",
      });
      expect(cost?.totalCost).toBeCloseTo(
        (200 * 0.044 + 800 * 0.0012 + 200 * 0.22) / 1_000_000,
        15,
      );
    }
  });

  it("only allows stored Protoface keys to reach the Protoface origin", () => {
    expect(isApprovedApiBase(providers.protoface.baseUrl)).toBe(true);
    expect(
      isFirstPartyTargetForProvider(
        "protoface",
        null,
        providers.protoface.baseUrl,
      ),
    ).toBe(true);
    for (const target of [
      "https://llm.protoface.com.evil.example/v1",
      "https://llm.protoface.com@evil.example/v1",
      "http://llm.protoface.com/v1",
      "https://llm.protoface.com:8443/v1",
      "https://api.openai.com/v1",
    ]) {
      expect(isFirstPartyTargetForProvider("protoface", null, target)).toBe(
        false,
      );
    }
    expect(
      isFirstPartyTargetForProvider(
        "openai",
        null,
        providers.protoface.baseUrl,
      ),
    ).toBe(false);
  });
});
