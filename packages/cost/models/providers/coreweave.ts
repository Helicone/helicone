import type { StandardParameter } from "../types";
import { BaseProvider } from "./base";

export const coreweaveChatParameters: StandardParameter[] = [
  "frequency_penalty",
  "logit_bias",
  "logprobs",
  "max_completion_tokens",
  "max_tokens",
  "n",
  "presence_penalty",
  "response_format",
  "seed",
  "stop",
  "stream",
  "temperature",
  "tool_choice",
  "tools",
  "top_logprobs",
  "top_p",
];

export class CoreWeaveProvider extends BaseProvider {
  readonly displayName = "CoreWeave";
  readonly baseUrl = "https://api.inference.wandb.ai/v1/";
  readonly auth = "api-key" as const;
  readonly pricingPages = [
    "https://forge.coreweave.com/wandb/inference/coreweave/",
  ];
  readonly modelPages = [
    "https://docs.coreweave.com/products/inference/serverless/models",
  ];

  buildUrl(): string {
    return `${this.baseUrl}chat/completions`;
  }
}
