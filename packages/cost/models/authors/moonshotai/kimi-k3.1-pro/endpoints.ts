import type { ModelProviderName } from "../../../providers";
import type { ModelProviderConfig } from "../../../types";
import type { KimiK31ProModelName } from "./models";

export const endpoints = {
  "kimi-k3.1-pro:protoface": {
    providerModelId: "moonshotai/kimi-k3.1-pro",
    provider: "protoface",
    author: "moonshotai",
    pricing: [
      {
        threshold: 0,
        input: 2e-6,
        output: 1e-5,
        cacheMultipliers: {
          cachedInput: 0.1,
        },
      },
    ],
    contextLength: 1048576,
    maxCompletionTokens: 131072,
    supportedParameters: [
      "max_tokens",
      "temperature",
      "top_p",
      "stop",
      "tools",
      "tool_choice",
      "reasoning",
      "include_reasoning",
      "response_format",
      "structured_outputs",
    ],
    ptbEnabled: false,
    endpointConfigs: {
      "*": {},
    },
  },
} satisfies Partial<
  Record<`${KimiK31ProModelName}:${ModelProviderName}`, ModelProviderConfig>
>;
