import { BaseProvider } from "./base";
import type { Endpoint, RequestParams } from "../types";

export class InferenceNetProvider extends BaseProvider {
  readonly displayName = "Inference.net";
  readonly baseUrl = "https://api.inference.net/";
  readonly auth = "api-key" as const;
  readonly pricingPages = ["https://inference.net/models/"];
  readonly modelPages = ["https://inference.net/models/"];

  buildUrl(_endpoint: Endpoint, _requestParams: RequestParams): string {
    return `${this.baseUrl}v1/chat/completions`;
  }
}
