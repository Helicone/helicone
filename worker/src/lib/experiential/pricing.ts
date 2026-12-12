/**
 * Helicone's PTB prices as a function, for Experiential's AI gateway router
 * (served by the log builder, POST /v1/price). Owner decision (2026-12-11):
 * Helicone's price list stays in force for moved orgs, so the hold and the
 * charge come from the same registry the worker used.
 *
 * - hold: AttemptExecutor's worst case, contextLength x input + maxCompletion
 *   x output on the endpoint's FIRST pricing tier, in USD. (The worker hands
 *   this USD figure to its wallet as cents, reserving 1/100 of it: a Helicone
 *   bug noted in the worker-retirement design; the router decides what to hold.)
 * - cost: modelCostBreakdownFromRegistry for a usage object, in USD.
 */
import { modelCostBreakdownFromRegistry } from "@helicone-package/cost/costCalc";
import { registry } from "@helicone-package/cost/models/registry";
import type { ModelProviderName } from "@helicone-package/cost/models/providers";
import type { ModelUsage } from "@helicone-package/cost/usage/types";

export interface PriceInput {
  provider: ModelProviderName;
  providerModelId: string;
  usage?: ModelUsage | null;
}

export interface PriceAnswer {
  holdUsd: number | null;
  holdError: string | null;
  costUsd: number | null;
}

export function price(input: PriceInput): PriceAnswer {
  const found = registry.getModelProviderConfigByProviderModelId(
    input.providerModelId,
    input.provider
  );
  let holdUsd: number | null = null;
  let holdError: string | null = null;
  const config = found.error === null ? found.data : null;
  const first = config?.pricing?.[0];
  if (
    !config ||
    !first ||
    !config.contextLength ||
    !config.maxCompletionTokens ||
    first.input === 0 ||
    first.output === 0
  ) {
    holdError = `Cost not supported for ${input.provider}/${input.providerModelId}`;
  } else {
    const worst = config.contextLength * first.input + config.maxCompletionTokens * first.output;
    if (worst <= 0) {
      holdError = `Invalid cost calculation for ${input.provider}/${input.providerModelId}`;
    } else {
      holdUsd = worst;
    }
  }
  const costUsd = input.usage
    ? (modelCostBreakdownFromRegistry({
        modelUsage: input.usage,
        providerModelId: input.providerModelId,
        provider: input.provider,
      })?.totalCost ?? null)
    : null;
  return { holdUsd, holdError, costUsd };
}
