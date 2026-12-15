import type { ModelProviderName } from "../../../providers";
import type { ModelPricing, ModelProviderConfig } from "../../../types";
import type { Gemini31FlashLiteModelName } from "./model";

const googlePricing = {
  threshold: 0,
  input: 0.00000025,
  output: 0.0000015,
  cacheMultipliers: { cachedInput: 0.1 },
  cacheStoragePerHour: 0.000001,
  audio: { input: 0.0000005, cachedInputMultiplier: 0.1 },
} satisfies ModelPricing;

const googleParameters = [
  "include_reasoning",
  "max_tokens",
  "reasoning",
  "response_format",
  "seed",
  "stop",
  "structured_outputs",
  "temperature",
  "tool_choice",
  "tools",
  "top_p",
] satisfies ModelProviderConfig["supportedParameters"];

export const endpoints = {
  "gemini-3.1-flash-lite:google-ai-studio": {
    providerModelId: "gemini-3.1-flash-lite",
    provider: "google-ai-studio",
    author: "google",
    pricing: [googlePricing],
    contextLength: 1_048_576,
    maxCompletionTokens: 65_536,
    supportedParameters: googleParameters,
    ptbEnabled: true,
    responseFormat: "GOOGLE",
    endpointConfigs: {
      "*": {},
    },
  },
  "gemini-3.1-flash-lite:vertex": {
    providerModelId: "gemini-3.1-flash-lite",
    provider: "vertex",
    author: "google",
    crossRegion: true,
    pricing: [googlePricing],
    contextLength: 1_048_576,
    maxCompletionTokens: 65_536,
    supportedParameters: googleParameters,
    ptbEnabled: true,
    responseFormat: "GOOGLE",
    endpointConfigs: {
      global: {},
    },
  },
  "gemini-3.1-flash-lite:openrouter": {
    providerModelId: "google/gemini-3.1-flash-lite",
    provider: "openrouter",
    author: "google",
    pricing: [
      {
        threshold: 0,
        input: 0.00000026375, // OpenRouter rates with the 5.5% markup
        output: 0.0000015825,
        cacheMultipliers: { cachedInput: 0.1 },
        audio: { input: 0.0000005275, cachedInputMultiplier: 0.1 },
      },
    ],
    contextLength: 1_048_576,
    maxCompletionTokens: 65_536,
    supportedParameters: googleParameters,
    ptbEnabled: true,
    endpointConfigs: {
      "*": {},
    },
  },
} satisfies Partial<
  Record<
    `${Gemini31FlashLiteModelName}:${ModelProviderName}`,
    ModelProviderConfig
  >
>;
