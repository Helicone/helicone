import { BaseProvider } from "./base";
import type { Endpoint, RequestParams } from "../types";

export class UncensoredLabsProvider extends BaseProvider {
  readonly displayName = "UncensoredLabs";
  readonly baseUrl = "https://uncensoredlabs.dev/v1";
  readonly auth = "api-key" as const;
  readonly pricingPages = ["https://uncensoredlabs.dev/pricing"];
  readonly modelPages = ["https://uncensoredlabs.dev/models"];

  buildUrl(endpoint: Endpoint, requestParams: RequestParams): string {
    return `${this.baseUrl}/chat/completions`;
  }
}
