// Prices from GET https://api.wowrouter.org/v1/models (public, no key),
// USD per token. Free models are listed at 0.
import { ModelRow } from "../../interfaces/Cost";

export const costs: ModelRow[] = [
  {
    model: {
      operator: "equals",
      value: "deepseek/deepseek-v4.1-flash-free",
    },
    cost: {
      prompt_token: 0,
      completion_token: 0,
    },
  },
  {
    model: {
      operator: "equals",
      value: "moonshotai/kimi-k3.1-pro:free",
    },
    cost: {
      prompt_token: 0,
      completion_token: 0,
    },
  },
  {
    model: {
      operator: "equals",
      value: "mistralai/mistral-large-4-0:free",
    },
    cost: {
      prompt_token: 0,
      completion_token: 0,
    },
  },
  {
    model: {
      operator: "equals",
      value: "nvidia/nemotron-3-ultra-550b-a55b:free",
    },
    cost: {
      prompt_token: 0,
      completion_token: 0,
    },
  },
  {
    model: {
      operator: "equals",
      value: "nvidia/nemotron-3.5-lightning:free",
    },
    cost: {
      prompt_token: 0,
      completion_token: 0,
    },
  },
  {
    model: {
      operator: "equals",
      value: "meta/muse-ember-1.1:free",
    },
    cost: {
      prompt_token: 0,
      completion_token: 0,
    },
  },
  {
    model: {
      operator: "equals",
      value: "anthropic/claude-sonnet-5.5",
    },
    cost: {
      prompt_token: 0.000002,
      completion_token: 0.00001,
      prompt_cache_read_token: 0.0000001,
      prompt_cache_write_token: 0.0000025,
    },
  },
  {
    model: {
      operator: "equals",
      value: "anthropic/claude-opus-5.5",
    },
    cost: {
      prompt_token: 0.000004,
      completion_token: 0.00002,
      prompt_cache_read_token: 0.0000002,
      prompt_cache_write_token: 0.000005,
    },
  },
  {
    model: {
      operator: "equals",
      value: "google/gemini-4-carbon",
    },
    cost: {
      prompt_token: 0.000004,
      completion_token: 0.00002,
      prompt_cache_read_token: 0.0000002,
      prompt_cache_write_token: 0.000000375,
    },
  },
  {
    model: {
      operator: "equals",
      value: "z-ai/glm-5.4",
    },
    cost: {
      prompt_token: 0.00000154,
      completion_token: 0.00000484,
      prompt_cache_read_token: 0.000000286,
      prompt_cache_write_token: 0.00000154,
    },
  },
  {
    model: {
      operator: "equals",
      value: "x-ai/grok-4.7",
    },
    cost: {
      prompt_token: 0.000002,
      completion_token: 0.000006,
      prompt_cache_read_token: 0.0000005,
      prompt_cache_write_token: 0.000002,
    },
  },
  {
    model: {
      operator: "equals",
      value: "moonshotai/kimi-k3.1-pro",
    },
    cost: {
      prompt_token: 0.0000002783,
      completion_token: 0.00000891,
      prompt_cache_read_token: 0.00000044,
      prompt_cache_write_token: 0.0000002783,
    },
  },
  {
    model: {
      operator: "equals",
      value: "deepseek/deepseek-v4-pro-0813",
    },
    cost: {
      prompt_token: 0.000000605,
      completion_token: 0.0000022,
      prompt_cache_read_token: 0.0000000484,
      prompt_cache_write_token: 0.000000605,
    },
  },
  {
    model: {
      operator: "equals",
      value: "minimax/minimax-m4",
    },
    cost: {
      prompt_token: 0.0000008,
      completion_token: 0.0000031,
      prompt_cache_read_token: 0.00000005,
      prompt_cache_write_token: 0.0000008,
    },
  },
];
