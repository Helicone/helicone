import type { ModelConfig } from "../../../types";

export const models = {
  "deepseek-v4.1-flash-1214": {
    name: "DeepSeek V4.1 Flash 1214",
    author: "deepseek",
    description:
      "DeepSeek V4.1 Flash 1214 supports reasoning, tool calling and structured outputs.",
    contextLength: 1048576,
    maxOutputTokens: 1048576,
    created: "2026-12-14T21:59:54Z",
    modality: {
      inputs: ["text", "image"],
      outputs: ["text"],
    },
    tokenizer: "DeepSeek",
  },
} satisfies Record<string, ModelConfig>;

export type DeepSeekV41FlashModelName = keyof typeof models;
