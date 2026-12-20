import type { ModelConfig } from "../../../types";

export const models = {
  "safeslice-v2": {
    name: "SafeSlice v2",
    author: "safeslice",
    description:
      "Hosted Cohere-compatible reranking model with per-document prompt-injection screening and EU-NL data residency, billed at $0.01 per 1M input tokens.",
    contextLength: 8_192,
    maxOutputTokens: 0,
    created: "2025-12-17T00:00:00.000Z",
    modality: { inputs: ["text"], outputs: ["text"] },
    tokenizer: "GPT",
  },
} satisfies Record<string, ModelConfig>;

export type SafeSliceModelName = keyof typeof models;
