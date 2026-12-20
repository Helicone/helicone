import { ModelProviderName } from "../../../providers";
import type { ModelProviderConfig } from "../../../types";
import { SafeSliceModelName } from "./models";

export const endpoints = {
  "safeslice-v2:safeslice": {
    provider: "safeslice",
    author: "safeslice",
    providerModelId: "safeslice/safeslice-v2",
    providerModelIdAliases: ["safeslice-v2"],
    pricing: [
      {
        threshold: 0,
        input: 0.00000001, // $0.01 per 1M input tokens
        output: 0,
      },
    ],
    contextLength: 8_192,
    maxCompletionTokens: 0,
    supportedParameters: [],
    ptbEnabled: false,
    endpointConfigs: {
      "*": {},
    },
  },
} satisfies Partial<
  Record<`${SafeSliceModelName}:${ModelProviderName}`, ModelProviderConfig>
>;
