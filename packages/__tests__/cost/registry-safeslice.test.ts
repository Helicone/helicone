import { describe, it, expect } from "@jest/globals";
import {
  safesliceModels,
  safesliceEndpointConfig,
} from "../../cost/models/authors/safeslice";
import { SafeSliceProvider } from "../../cost/models/providers/safeslice";
import { getUsageProcessor } from "../../cost/usage/getUsageProcessor";
import { modelCostBreakdownFromRegistry } from "../../cost/costCalc";
import { costOfPrompt } from "../../cost";
import { isApprovedApiBase } from "../../cost/providers/mappings";
import {
  heliconeProviderToModelProviderName,
  dbProviderToProvider,
  getProvider,
} from "../../cost/models/provider-helpers";
import type { ModelProviderName } from "../../cost/models/providers";
import type { ModelUsage } from "../../cost/usage/types";

describe("SafeSlice Model Registry", () => {
  it("defines safeslice-v2 with expected metadata", () => {
    const model = safesliceModels["safeslice-v2"];
    expect(model).toBeDefined();
    expect(model.author).toBe("safeslice");
    expect(model.contextLength).toBe(8192);
    expect(model.maxOutputTokens).toBe(0);
    expect(model.modality.inputs).toContain("text");
  });

  it("configures safeslice-v2:safeslice endpoint at $0.01 / 1M input tokens", () => {
    const endpoint = safesliceEndpointConfig["safeslice-v2:safeslice"];
    expect(endpoint).toBeDefined();
    expect(endpoint.provider).toBe("safeslice");
    expect(endpoint.providerModelId).toBe("safeslice/safeslice-v2");
    expect(endpoint.providerModelIdAliases).toContain("safeslice-v2");
    expect(endpoint.pricing[0].input).toBe(0.00000001);
    expect(endpoint.pricing[0].output).toBe(0);
    expect(endpoint.contextLength).toBe(8192);
    expect(endpoint.maxCompletionTokens).toBe(0);
  });

  it("calculates token cost accurately via modelCostBreakdownFromRegistry", () => {
    const modelUsage: ModelUsage = {
      input: 1_000_000,
      output: 0,
    };

    const canonical = modelCostBreakdownFromRegistry({
      modelUsage,
      providerModelId: "safeslice/safeslice-v2",
      provider: "safeslice" as ModelProviderName,
    });
    expect(canonical).not.toBeNull();
    expect(canonical?.inputCost).toBeCloseTo(0.01, 10);
    expect(canonical?.outputCost).toBe(0);
    expect(canonical?.totalCost).toBeCloseTo(0.01, 10);

    const alias = modelCostBreakdownFromRegistry({
      modelUsage: { input: 50_000, output: 0 },
      providerModelId: "safeslice-v2",
      provider: "safeslice" as ModelProviderName,
    });
    expect(alias).not.toBeNull();
    expect(alias?.totalCost).toBeCloseTo(0.0005, 10);
  });

  it("calculates legacy provider cost via costOfPrompt", () => {
    const cost = costOfPrompt({
      model: "safeslice/safeslice-v2",
      provider: "SAFESLICE",
      promptTokens: 1_000_000,
      completionTokens: 0,
    });
    expect(cost).toBeCloseTo(0.01, 10);
  });

  it("resolves provider helpers, usage processor, and rerank URL", () => {
    expect(heliconeProviderToModelProviderName("SAFESLICE")).toBe("safeslice");
    expect(dbProviderToProvider("safeslice")).toBe("safeslice");
    expect(dbProviderToProvider("SafeSlice")).toBe("safeslice");

    const providerRes = getProvider("safeslice");
    expect(providerRes.error).toBeNull();
    expect(providerRes.data).toBeInstanceOf(SafeSliceProvider);
    expect(
      providerRes.data?.buildUrl({} as any, {})
    ).toBe("https://api.vitalfew.dev/v1/rerank");

    expect(getUsageProcessor("safeslice")).not.toBeNull();
  });

  it("approves https://api.vitalfew.dev and rejects spoofed origins", () => {
    expect(isApprovedApiBase("https://api.vitalfew.dev")).toBe(true);
    expect(isApprovedApiBase("https://api.vitalfew.dev/v1/rerank")).toBe(true);
    expect(isApprovedApiBase("https://api.vitalfew.dev.evil.com/v1/rerank")).toBe(
      false
    );
    expect(isApprovedApiBase("https://api.vitalfew.dev@evil.com/v1/rerank")).toBe(
      false
    );
    expect(isApprovedApiBase("http://api.vitalfew.dev/v1/rerank")).toBe(false);
  });
});
