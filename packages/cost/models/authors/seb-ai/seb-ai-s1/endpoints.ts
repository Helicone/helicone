import { ModelProviderName } from "../../../providers";
import type { ModelProviderConfig } from "../../../types";
import { SebAIS1ModelName } from "./models";

export const endpoints = {
  "seb-ai-s1:seb-ai": {
    providerModelId: "seb-ai-s1",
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
  "seb-ai-s1-pro:seb-ai": {
    providerModelId: "seb-ai-s1-pro",
    provider: "seb-ai",
    author: "seb-ai",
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
    `${SebAIS1ModelName}:${ModelProviderName}` | SebAIS1ModelName,
    ModelProviderConfig
  >
>;
