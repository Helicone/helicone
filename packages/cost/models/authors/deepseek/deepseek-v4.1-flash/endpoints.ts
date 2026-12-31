import type { ModelProviderName } from "../../../providers";
import type { ModelProviderConfig } from "../../../types";
import type { DeepSeekV41FlashModelName } from "./models";

export const endpoints = {
  "deepseek-v4.1-flash-1214:protoface": {
    providerModelId: "deepseek/deepseek-v4.1-flash-1214",
    provider: "protoface",
    author: "deepseek",
    pricing: [
      {
        threshold: 0,
        input: 4.4e-8,
        output: 2.2e-7,
        cacheMultipliers: {
          cachedInput: 0.0012 / 0.044,
        },
      },
    ],
    contextLength: 1048576,
    maxCompletionTokens: 1048576,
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
  Record<
    `${DeepSeekV41FlashModelName}:${ModelProviderName}`,
    ModelProviderConfig
  >
>;
