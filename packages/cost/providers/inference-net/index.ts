import { ModelRow } from "../../interfaces/Cost";

export const costs: ModelRow[] = [
  {
    model: {
      operator: "equals",
      value: "deepseek-v3.2",
    },
    cost: {
      prompt_token: 0.0000007,
      completion_token: 0.000002,
      prompt_cache_read_token: 0.00000035,
    },
  },
  {
    model: {
      operator: "equals",
      value: "deepseek-v4-flash",
    },
    cost: {
      prompt_token: 0.00000023,
      completion_token: 0.00000062,
      prompt_cache_read_token: 0.0000000028,
    },
  },
  {
    model: {
      operator: "equals",
      value: "deepseek-v4-pro",
    },
    cost: {
      prompt_token: 0.0000021,
      completion_token: 0.0000042,
      prompt_cache_read_token: 0.000000003625,
    },
  },
  {
    model: {
      operator: "equals",
      value: "deepseek-v4.1-flash",
    },
    cost: {
      prompt_token: 0.000000103,
      completion_token: 0.0000006,
      prompt_cache_read_token: 0.000000007,
    },
  },
  {
    model: {
      operator: "equals",
      value: "gemma-3-4b-it",
    },
    cost: {
      prompt_token: 0.00000005,
      completion_token: 0.0000001,
    },
  },
  {
    model: {
      operator: "equals",
      value: "gemma-3-27b-it",
    },
    cost: {
      prompt_token: 0.00000009,
      completion_token: 0.00000025,
    },
  },
  {
    model: {
      operator: "equals",
      value: "glm-5",
    },
    cost: {
      prompt_token: 0.00000095,
      completion_token: 0.00000255,
      prompt_cache_read_token: 0.0000002,
    },
  },
  {
    model: {
      operator: "equals",
      value: "glm-5.2",
    },
    cost: {
      prompt_token: 0.0000013,
      completion_token: 0.0000044,
      prompt_cache_read_token: 0.0000002,
    },
  },
  {
    model: {
      operator: "equals",
      value: "glm-5.3",
    },
    cost: {
      prompt_token: 0.000000084,
      completion_token: 0.000003,
      prompt_cache_read_token: 0.000000079,
    },
  },
  {
    model: {
      operator: "equals",
      value: "glm-5.3-flash",
    },
    cost: {
      prompt_token: 0.0000001,
      completion_token: 0.00000035,
      prompt_cache_read_token: 0.00000003,
    },
  },
  {
    model: {
      operator: "equals",
      value: "inference-net/schematron-v2-small",
    },
    cost: {
      prompt_token: 0.00000005,
      completion_token: 0.00000023,
      prompt_cache_read_token: 0.00000005,
    },
  },
  {
    model: {
      operator: "equals",
      value: "inference-net/schematron-v2-turbo",
    },
    cost: {
      prompt_token: 0.00000003,
      completion_token: 0.00000015,
      prompt_cache_read_token: 0.00000003,
    },
  },
  {
    model: {
      operator: "equals",
      value: "kimi-k2.5",
    },
    cost: {
      prompt_token: 0.0000008,
      completion_token: 0.00000395,
      prompt_cache_read_token: 0.00000013,
    },
  },
  {
    model: {
      operator: "equals",
      value: "kimi-k2.6",
    },
    cost: {
      prompt_token: 0.00000125,
      completion_token: 0.0000053,
      prompt_cache_read_token: 0.00000021,
    },
  },
  {
    model: {
      operator: "equals",
      value: "llama-3.2-1b-instruct",
    },
    cost: {
      prompt_token: 0.000000027,
      completion_token: 0.000000201,
    },
  },
  {
    model: {
      operator: "equals",
      value: "llama-3.2-3b-instruct",
    },
    cost: {
      prompt_token: 0.00000005,
      completion_token: 0.00000033,
    },
  },
  {
    model: {
      operator: "equals",
      value: "llama-3.3-70b-instruct",
    },
    cost: {
      prompt_token: 0.00000013,
      completion_token: 0.0000004,
    },
  },
  {
    model: {
      operator: "equals",
      value: "minimax-m3.1-flash",
    },
    cost: {
      prompt_token: 0.0000001,
      completion_token: 0.0000005,
      prompt_cache_read_token: 0.000000005,
    },
  },
  {
    model: {
      operator: "equals",
      value: "moonshotai/kimi-k3",
    },
    cost: {
      prompt_token: 0.000000245,
      completion_token: 0.000015,
      prompt_cache_read_token: 0.000000224,
    },
  },
  {
    model: {
      operator: "equals",
      value: "moonshotai/kimi-k3.1-pro",
    },
    cost: {
      prompt_token: 0.0000018,
      completion_token: 0.000009,
      prompt_cache_read_token: 0.000000198,
    },
  },
  {
    model: {
      operator: "equals",
      value: "nemotron-3-super",
    },
    cost: {
      prompt_token: 0.000000102,
      completion_token: 0.00000048,
    },
  },
  {
    model: {
      operator: "equals",
      value: "qwen3-14b",
    },
    cost: {
      prompt_token: 0.0000002275,
      completion_token: 0.00000091,
    },
  },
  {
    model: {
      operator: "equals",
      value: "qwen3-30b-a3b",
    },
    cost: {
      prompt_token: 0.00000012,
      completion_token: 0.0000005,
    },
  },
  {
    model: {
      operator: "equals",
      value: "qwen3.7-plus",
    },
    cost: {
      prompt_token: 0.0000004,
      completion_token: 0.0000016,
      prompt_cache_read_token: 0.00000008,
    },
  },
];
