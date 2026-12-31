import type { ModelConfig } from "../../../types";

export const models = {
  "glm-5.3": {
    name: "GLM-5.3",
    author: "zai",
    description:
      "GLM-5.3 supports reasoning, tool calling and structured outputs.",
    contextLength: 1048576,
    maxOutputTokens: 1048576,
    created: "2026-08-28T14:49:55Z",
    modality: {
      inputs: ["text"],
      outputs: ["text"],
    },
    tokenizer: "Zai",
  },
  "glm-5.3-flash": {
    name: "GLM-5.3 Flash",
    author: "zai",
    description:
      "GLM-5.3 Flash supports reasoning, tool calling and structured outputs.",
    contextLength: 1048576,
    maxOutputTokens: 196608,
    created: "2026-08-26T15:23:03Z",
    modality: {
      inputs: ["text", "image"],
      outputs: ["text"],
    },
    tokenizer: "Zai",
  },
} satisfies Record<string, ModelConfig>;

export type Glm53ModelName = keyof typeof models;
