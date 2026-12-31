import type { ModelProviderName } from "../../../providers";
import type { ModelProviderConfig } from "../../../types";
import type { Glm53ModelName } from "./models";

export const endpoints = {
  "glm-5.3:protoface": {
    providerModelId: "z-ai/glm-5.3",
    provider: "protoface",
    author: "zai",
    pricing: [
      {
        threshold: 0,
        input: 9e-7,
        output: 4e-6,
        cacheMultipliers: {
          cachedInput: 0.2 / 0.9,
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
  "glm-5.3-flash:protoface": {
    providerModelId: "z-ai/glm-5.3-flash",
    provider: "protoface",
    author: "zai",
    pricing: [
      {
        threshold: 0,
        input: 1.5e-7,
        output: 5e-7,
        cacheMultipliers: {
          cachedInput: 0.2,
        },
      },
    ],
    contextLength: 1048576,
    maxCompletionTokens: 196608,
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
  Record<`${Glm53ModelName}:${ModelProviderName}`, ModelProviderConfig>
>;
