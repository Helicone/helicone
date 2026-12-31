import { BaseProvider } from "./base";
import type { Endpoint, RequestParams } from "../types";

export class ProtofaceProvider extends BaseProvider {
  readonly displayName = "Protoface";
  readonly baseUrl = "https://llm.protoface.com/v1/";
  readonly auth = "api-key" as const;
  readonly pricingPages = ["https://llm.protoface.com/v1/models"];
  readonly modelPages = ["https://llm.protoface.com/v1/models"];

  buildUrl(endpoint: Endpoint, requestParams: RequestParams): string {
    return `${this.baseUrl}chat/completions`;
  }
}
