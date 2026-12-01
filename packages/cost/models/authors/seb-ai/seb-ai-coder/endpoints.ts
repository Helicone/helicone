import { ModelProviderName } from "../../../providers";
import type { ModelProviderConfig } from "../../../types";
import { SebAICoderModelName } from "./models";

export const endpoints = {
  "seb-ai-coder:seb-ai": {
    providerModelId: "seb-ai-coder",
    provider: "seb-ai",
    author: "seb-ai",
    // Seb AI does not publish per-token pricing, context lengths, or
    // maximum output tokens, so these are recorded as 0 (unknown)
    // rather than invented values.
    pricing: [
      {
        threshold: 0,
        input: 0,
        output: 0,
      },
    ],
    contextLength: 0,
    maxCompletionTokens: 0,
    supportedParameters: ["tools", "reasoning"],
    ptbEnabled: false,
    endpointConfigs: {
      "*": {},
    },
  },
} satisfies Partial<
  Record<
    `${SebAICoderModelName}:${ModelProviderName}` | SebAICoderModelName,
    ModelProviderConfig
  >
>;
