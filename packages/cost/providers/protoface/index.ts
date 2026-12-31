import type { ModelRow } from "../../interfaces/Cost";

export const costs: ModelRow[] = [
  {
    model: { operator: "equals", value: "deepseek/deepseek-v4.1-flash-1214" },
    cost: {
      prompt_token: 4.4e-8,
      prompt_cache_read_token: 1.2e-9,
      completion_token: 2.2e-7,
    },
  },
  {
    model: { operator: "equals", value: "moonshotai/kimi-k3.1-pro" },
    cost: {
      prompt_token: 2e-6,
      prompt_cache_read_token: 2e-7,
      completion_token: 1e-5,
    },
  },
  {
    model: { operator: "equals", value: "z-ai/glm-5.3" },
    cost: {
      prompt_token: 9e-7,
      prompt_cache_read_token: 2e-7,
      completion_token: 4e-6,
    },
  },
  {
    model: { operator: "equals", value: "z-ai/glm-5.3-flash" },
    cost: {
      prompt_token: 1.5e-7,
      prompt_cache_read_token: 3e-8,
      completion_token: 5e-7,
    },
  },
];
