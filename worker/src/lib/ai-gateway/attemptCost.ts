/**
 * An AI Gateway attempt's actual cost in USD, from the provider's raw answer:
 * Helicone's usage processor for the provider, priced by the registry
 * (modelCostBreakdownFromRegistry). Extracted verbatim from ProxyForwarder,
 * which settles PTB escrows with it, so Experiential's AI-gateway sidecar
 * prices an attempt exactly as the worker does. Undefined when the provider
 * has no usage processor or the answer carries no usage (the worker logs and
 * settles nothing then).
 */
import { ModelProviderName } from "@helicone-package/cost/models/providers";
import { getUsageProcessor } from "@helicone-package/cost/usage/getUsageProcessor";
import { modelCostBreakdownFromRegistry } from "@helicone-package/cost/costCalc";

export async function gatewayAttemptCostUsd(
  attemptProvider: ModelProviderName,
  attemptModel: string,
  rawResponse: string,
  isStream: boolean
): Promise<number | undefined> {
  let cost: number | undefined = undefined;
  const usageProcessor = getUsageProcessor(attemptProvider);

  if (usageProcessor) {
    const usage = await usageProcessor.parse({
      responseBody: rawResponse,
      isStream: isStream,
      model: attemptModel,
    });

    if (usage.data) {
      const breakdown = modelCostBreakdownFromRegistry({
        modelUsage: usage.data,
        providerModelId: attemptModel,
        provider: attemptProvider,
      });

      if (breakdown) {
        cost = breakdown.totalCost;
      }
    } else {
      console.error(
        `No usage data found for AI Gateway model ${attemptModel} with provider ${attemptProvider}`
      );
    }
  } else {
    console.error(
      `No usage processor available for provider ${attemptProvider}`
    );
  }
  return cost;
}
