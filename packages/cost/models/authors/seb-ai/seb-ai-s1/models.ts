import type { ModelConfig } from "../../../types";

// Seb AI does not publish context lengths or maximum output tokens,
// so these are recorded as 0 (unknown) rather than invented values.
export const models = {
  "seb-ai-s1": {
    name: "Seb AI S1",
    author: "seb-ai",
    description: "Seb AI S1, available through the Seb AI API.",
    contextLength: 0,
    maxOutputTokens: 0,
    created: "2025-01-01T00:00:00.000Z",
    modality: { inputs: ["text"], outputs: ["text"] },
    tokenizer: "SebAI",
  },
  "seb-ai-s1-pro": {
    name: "Seb AI S1 Pro",
    author: "seb-ai",
    description: "Seb AI S1 Pro, available through the Seb AI API.",
    contextLength: 0,
    maxOutputTokens: 0,
    created: "2025-01-01T00:00:00.000Z",
    modality: { inputs: ["text"], outputs: ["text"] },
    tokenizer: "SebAI",
  },
} satisfies Record<string, ModelConfig>;

export type SebAIS1ModelName = keyof typeof models;
