import { BaseProvider } from "./base";
import type { Endpoint, RequestParams } from "../types";

export class SafeSliceProvider extends BaseProvider {
  readonly displayName = "SafeSlice";
  readonly baseUrl = "https://api.vitalfew.dev";
  readonly auth = "api-key" as const;
  readonly pricingPages = ["https://api.vitalfew.dev/llms.txt"];
  readonly modelPages = ["https://api.vitalfew.dev/v1/models"];

  buildUrl(_endpoint: Endpoint, _requestParams: RequestParams): string {
    return `${this.baseUrl}/v1/rerank`;
  }
}
