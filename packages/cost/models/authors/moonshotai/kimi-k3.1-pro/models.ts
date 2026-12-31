import type { ModelConfig } from "../../../types";

export const models = {
  "kimi-k3.1-pro": {
    name: "Kimi K3.1 Pro",
    author: "moonshotai",
    description:
      "Kimi K3.1 Pro supports reasoning, tool calling and structured outputs.",
    contextLength: 1048576,
    maxOutputTokens: 131072,
    created: "2026-11-04T17:15:30Z",
    modality: {
      inputs: ["text", "image"],
      outputs: ["text"],
    },
    tokenizer: "MoonshotAI",
  },
} satisfies Record<string, ModelConfig>;

export type KimiK31ProModelName = keyof typeof models;
