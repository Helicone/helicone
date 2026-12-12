/**
 * AttemptExecutor's pure steps (escrow worst case, provider request building,
 * provider error), extracted verbatim so the worker and Experiential's
 * AI-gateway sidecar run the same code. No worker-runtime imports here: the
 * sidecar runs on Node.
 */
import {
  authenticateRequest,
  buildEndpointUrl,
  buildErrorMessage,
  buildRequestBody,
} from "@helicone-package/cost/models/provider-helpers";
import {
  AuthContext,
  BodyMappingType,
  Endpoint,
  Plugin,
  RequestParams,
} from "@helicone-package/cost/models/types";
import { toAnthropic } from "@helicone-package/llm-mapper/transform/providers/openai/request/toAnthropic";
import { toChatCompletions } from "@helicone-package/llm-mapper/transform/providers/responses/request/toChatCompletions";
import { CacheProvider } from "../../../../packages/common/cache/provider";
import { ProviderKey } from "../db/ProviderKeysStore";
import { err, isErr, ok, Result } from "../util/results";
import { AttemptError } from "./types";

/**
 * A PTB attempt's escrow: the worst case at the endpoint's first pricing tier,
 * in USD (section 1.9 of ai-gateway-design.md). Shared with Experiential's
 * AI-gateway sidecar so both hold the same amount.
 */
export function worstCaseCostUsd(
  endpoint: Endpoint
): Result<number, { statusCode?: number; message: string }> {
  // Calculate max cost using first pricing tier
  const firstTierPricing = endpoint.pricing?.[0];
  if (
    !firstTierPricing ||
    !endpoint.contextLength ||
    !endpoint.maxCompletionTokens ||
    firstTierPricing.input === 0 ||
    firstTierPricing.output === 0
  ) {
    return err({
      message: `Cost not supported for ${endpoint.provider}/${endpoint.providerModelId}`,
    });
  }

  const maxPromptCost = endpoint.contextLength * firstTierPricing.input;
  const maxCompletionCost =
    endpoint.maxCompletionTokens * firstTierPricing.output;
  const worstCaseCost = maxPromptCost + maxCompletionCost;

  if (worstCaseCost <= 0) {
    return err({
      message: `Invalid cost calculation for ${endpoint.provider}/${endpoint.providerModelId}`,
    });
  }

  return ok(worstCaseCost);
}

export interface ProviderRequest {
  url: string;
  body: string;
  authHeaders: Record<string, string>;
}

/**
 * One attempt's provider request: body, URL and credential headers, built
 * exactly as AttemptExecutor sends them (section 1.6, step 5). Shared with
 * Experiential's AI-gateway sidecar.
 */
export async function buildProviderRequest(
  endpoint: Endpoint,
  providerKey: ProviderKey,
  parsedBody: any,
  bodyMapping: BodyMappingType,
  requestParams: RequestParams,
  requestMethod: string,
  orgId: string,
  plugins: Plugin[] | undefined,
  cacheProvider: CacheProvider
): Promise<Result<ProviderRequest, AttemptError>> {
  const bodyResult = await buildRequestBody(endpoint, {
    parsedBody,
    bodyMapping: bodyMapping,
    toAnthropic: (body, modelId, options) =>
      toAnthropic(body, modelId, plugins, options),
    toChatCompletions: (body) => toChatCompletions(body),
  });

  if (isErr(bodyResult) || !bodyResult.data) {
    return err({
      type: "request_failed",
      message: bodyResult.error || "Failed to build request body",
      statusCode: 400,
    });
  }

  requestParams.apiKey = providerKey.decrypted_provider_key;
  const urlResult = buildEndpointUrl(endpoint, requestParams);

  if (isErr(urlResult)) {
    return err({
      type: "request_failed",
      message: urlResult.error,
      statusCode: 400,
    });
  }

  const authContext: AuthContext = {
    apiKey: providerKey.decrypted_provider_key,
    secretKey: providerKey.decrypted_provider_secret_key || undefined,
    orgId: orgId,
    bodyMapping: bodyMapping,
    requestMethod: requestMethod,
    requestUrl: urlResult.data,
    requestBody: bodyResult.data,
  };

  const authResult = await authenticateRequest(
    endpoint,
    authContext,
    cacheProvider
  );

  if (authResult.error) {
    return err({
      type: "request_failed",
      message: `Authentication failed: ${authResult.error}`,
      statusCode: 401,
    });
  }

  return ok({
    url: urlResult.data,
    body: bodyResult.data,
    authHeaders: authResult.data?.headers || {},
  });
}

/**
 * A provider's non-2xx answer as the attempt error the loop records (section
 * 1.6, step 5). Shared with Experiential's AI-gateway sidecar.
 */
export async function providerErrorToAttemptError(
  endpoint: Endpoint,
  response: Response
): Promise<AttemptError> {
  // Detect Helicone-generated rate limit responses
  const heliconeError = response.headers.get("X-Helicone-Error");
  const errorMessageResult = await buildErrorMessage(endpoint, response);
  if (isErr(errorMessageResult)) {
    return {
      type:
        response.status === 429 && heliconeError === "rate_limited"
          ? "rate_limited"
          : "request_failed",
      message: errorMessageResult.error,
      statusCode: response.status,
    };
  }

  return {
    type:
      response.status === 429 && heliconeError === "rate_limited"
        ? "rate_limited"
        : "request_failed",
    message: errorMessageResult.data.message,
    statusCode: response.status,
    details: errorMessageResult.data.details,
  };
}
