import { BaseProvider } from "./base";
import type {
  AuthContext,
  AuthResult,
  Endpoint,
  RequestParams,
} from "../types";

export class SebAIProvider extends BaseProvider {
  readonly displayName = "Seb AI";
  readonly baseUrl = "https://sebaioffical.lovable.app/api/sebaiapi";
  readonly auth = "api-key" as const;
  readonly pricingPages = ["https://sebaioffical.lovable.app"];
  readonly modelPages = ["https://sebaioffical.lovable.app"];

  // Seb AI authenticates with an `X-API-Key` header instead of the
  // standard `Authorization: Bearer <key>` header, so the default
  // Bearer auth provided by BaseProvider is overridden here.
  authenticate(authContext: AuthContext, endpoint: Endpoint): AuthResult {
    return {
      headers: {
        "X-API-Key": authContext.apiKey || "",
      },
    };
  }

  buildUrl(endpoint: Endpoint, requestParams: RequestParams): string {
    return `${this.baseUrl}/chat/completions`;
  }
}
