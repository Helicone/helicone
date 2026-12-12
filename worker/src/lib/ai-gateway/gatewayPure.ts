/**
 * The AI Gateway's pure steps, extracted verbatim from SimpleAIGateway so the
 * worker and Experiential's AI-gateway sidecar run the same code
 * (helicone-exports/migration/ai-gateway-design.md, sections 1.3 to 1.8).
 * Behaviour is unchanged: SimpleAIGateway calls these in the order it always
 * ran them.
 */
import { isErr, Result, ok, err } from "../util/results";
import {
  RequestParams,
  BodyMappingType,
} from "@helicone-package/cost/models/types";
import { ModelProviderName } from "@helicone-package/cost/models/providers";
import {
  ResponsesAPIEnabledProviders,
  ContextEditingEnabledProviders,
  nativelySupportsResponsesAPI,
} from "@helicone-package/cost/models/providers";
import { validateProvider } from "@helicone-package/cost/models/provider-helpers";
import { Plugin } from "@helicone-package/cost/models/types";
import {
  toOpenAIResponse,
  toOpenAIStreamResponse,
} from "@helicone-package/llm-mapper/transform/providers/normalizeResponse";
import { ant2oaiResponse } from "../clients/llmmapper/router/oai2ant/nonStream";
import { ant2oaiStreamResponse } from "../clients/llmmapper/router/oai2ant/stream";
import { goog2oaiResponse } from "../clients/llmmapper/router/oai2google/nonStream";
import { goog2oaiStreamResponse } from "../clients/llmmapper/router/oai2google/stream";
import { oaiChat2responsesResponse } from "../clients/llmmapper/router/oaiChat2responses/nonStream";
import { oaiChat2responsesStreamResponse } from "../clients/llmmapper/router/oaiChat2responses/stream";
import {
  validateOpenAIChatPayload,
  validateOpenAIResponsePayload,
} from "./validators/openaiRequestValidator";
import { Attempt, AttemptError, DisallowListEntry } from "./types";

export interface PreparedGatewayBody {
  modelStrings: string[];
  body: any;
  plugins?: Plugin[];
  globalIgnoreProviders?: Set<ModelProviderName>;
}

/** The parse steps after a prompt supplied any missing model (section 1.3). */
export function prepareGatewayBody(
  parsedBody: any,
  bodyMapping: BodyMappingType
): Result<PreparedGatewayBody, Response> {
  if (!parsedBody || !parsedBody.model) {
    return err(
      new Response(
        "Invalid body or missing model. See supported models at https://helicone.ai/models",
        { status: 400 }
      )
    );
  }

  // Forces usage data for streaming requests
  if (parsedBody.stream === true && bodyMapping === "OPENAI") {
    parsedBody.stream_options = {
      ...(parsedBody.stream_options || {}),
      include_usage: true,
    };
  }

  // Parse comma-separated models for fallback
  // Validate that model is a string before splitting
  if (typeof parsedBody.model !== "string") {
    return err(
      new Response(
        "Invalid model type. Model must be a string. See supported models at https://helicone.ai/models",
        { status: 400 }
      )
    );
  }

  const plugins = parsedBody.plugins || [];

  const rawModelStrings = parsedBody.model
    .split(",")
    .map((m: string) => m.trim());

  const globalIgnoreProvidersSet = new Set<ModelProviderName>();
  const modelStrings: string[] = [];

  for (const modelString of rawModelStrings) {
    if (modelString.startsWith("!")) {
      // Global ignore provider
      const provider = modelString.slice(1);
      if (!provider) {
        return err(
          new Response(
            "Invalid global ignore syntax. Use !provider (e.g., !openai)",
            { status: 400 }
          )
        );
      }
      // Validate provider name
      if (!validateProvider(provider)) {
        return err(
          new Response(
            `Invalid provider in global ignore list: ${provider}. See supported providers at https://helicone.ai/models`,
            { status: 400 }
          )
        );
      }
      globalIgnoreProvidersSet.add(provider);
    } else {
      modelStrings.push(modelString);
    }
  }

  delete parsedBody.plugins;

  return ok({
    modelStrings,
    body: parsedBody,
    plugins,
    globalIgnoreProviders:
      globalIgnoreProvidersSet.size > 0 ? globalIgnoreProvidersSet : undefined,
  });
}

/** reasoning_options reserved for providers with custom reasoning logic. */
export function requiresReasoningOptions(providerModelId: string): boolean {
  return (
    providerModelId.includes("claude") || providerModelId.includes("gemini")
  );
}

export function isDisallowedAttempt(
  attempt: Attempt,
  disallowList: DisallowListEntry[]
): boolean {
  return disallowList.some(
    (entry) =>
      (entry.provider === attempt.endpoint.provider &&
        entry.model === attempt.endpoint.providerModelId) ||
      (entry.provider === attempt.endpoint.provider && entry.model === "*")
  );
}

function lastError(errors: AttemptError[]): AttemptError {
  return errors[errors.length - 1];
}

/**
 * One attempt's gates (Responses API, PTB payload validation, the disallow
 * list) and the context_editing strip, in the loop's order. A refused attempt
 * answers its error; an admitted one answers the body to send from now on.
 */
export function gateGatewayAttempt(
  attempt: Attempt,
  body: any,
  bodyMapping: BodyMappingType,
  disallowList: DisallowListEntry[]
): { error: AttemptError | null; body: any } {
  const errors: AttemptError[] = [];
  let finalBody = body;
  if (
    bodyMapping === "RESPONSES" &&
    !ResponsesAPIEnabledProviders.includes(attempt.endpoint.provider)
  ) {
    errors.push({
      source: attempt.source,
      message: `The Responses API is only supported for the providers: ${ResponsesAPIEnabledProviders.join(", ")}`,
      type: "invalid_format",
      statusCode: 400,
    });
    return { error: lastError(errors), body: finalBody };
  }
  if (
    attempt.authType === "ptb" &&
    (bodyMapping === "OPENAI" || bodyMapping === "RESPONSES")
  ) {
    let validationResult: Result<void, string>;
    if (bodyMapping === "RESPONSES") {
      validationResult = validateOpenAIResponsePayload(finalBody);
    } else {
      validationResult = validateOpenAIChatPayload(finalBody);
    }
    if (isErr(validationResult)) {
      errors.push({
        type: "invalid_format",
        statusCode: 400,
        message: validationResult.error,
      });
      return { error: lastError(errors), body: finalBody };
    }
  }

  // Check disallow list (only for PTB attempts)
  if (
    attempt.authType === "ptb" &&
    isDisallowedAttempt(attempt, disallowList)
  ) {
    errors.push({
      source: attempt.source,
      message:
        "Cloud billing is disabled for this model and provider. Please contact support@helicone.ai for help",
      type: "disallowed",
      statusCode: 400,
    });
    return { error: lastError(errors), body: finalBody };
  }
  // Strip context_editing for providers that don't support it
  if (
    finalBody.context_editing &&
    !ContextEditingEnabledProviders.includes(attempt.endpoint.provider)
  ) {
    const { context_editing, ...bodyWithoutContextEditing } = finalBody;
    finalBody = bodyWithoutContextEditing;
  }
  return { error: null, body: finalBody };
}

/** The status, message and code of an all-attempts-failed answer (section 1.8). */
export function summarizeGatewayErrors(errors: Array<AttemptError>): {
  statusCode: number;
  message: string;
  code: string;
} {
  // Determine the appropriate status code based on error types
  let statusCode = 500;
  let message = "All attempts failed";
  let code = "all_attempts_failed";

  // Priority order for status codes:
  // 1. If ANY error is 403 (wallet suspended, etc), return 403 with upstream message
  // 2. If ANY error is 401 (authentication), return 401
  // 3. If ANY non-429 error exists (BYOK provider errors), return it (normalized to 500)
  // 4. If first error is 400 (invalid_format), return 400
  // 5. If ALL errors are disallowed (400), return 400
  // 6. If ALL errors are 429 (insufficient credits), return 429
  // 7. Otherwise return 500

  const first403 = errors.find((e) => e.statusCode === 403);
  const has401 = errors.some((e) => e.statusCode === 401);
  const firstInvalid = errors.find(
    (e) => e.statusCode === 400 && e.type === "invalid_format"
  );
  const allDisallowed =
    errors.length > 0 && errors.every((e) => e.type === "disallowed");

  // Find any non-429 error (BYOK errors) that should be prioritized
  const firstNon429Error = errors.find(
    (e) =>
      e.statusCode !== 429 &&
      e.statusCode !== 403 &&
      e.statusCode !== 401 &&
      e.type !== "invalid_format" &&
      e.type !== "disallowed"
  );

  const all429 = errors.length > 0 && errors.every((e) => e.statusCode === 429);

  if (first403) {
    statusCode = 403;
    message = first403.message;
    code = "request_failed";
  } else if (has401) {
    statusCode = 401;
    message = "Authentication failed";
    code = "request_failed";
  } else if (firstNon429Error) {
    // Prefer BYOK provider errors over our own validation errors
    // This ensures users see what's wrong with their configured provider keys
    // Only preserve actionable authentication/access errors:
    // - 401 (Unauthorized): User needs to fix API key
    // - 403 (Forbidden): Access denied
    // All other provider errors normalize to 500 for consistency
    const isActionableAuthError =
      firstNon429Error.statusCode === 401 ||
      firstNon429Error.statusCode === 403;
    statusCode = isActionableAuthError ? firstNon429Error.statusCode : 500;
    message = firstNon429Error.message || "Request failed";
    code = "request_failed";
  } else if (firstInvalid) {
    statusCode = 400;
    message = firstInvalid.message;
    code = "request_failed";
  } else if (allDisallowed) {
    statusCode = 400;
    message =
      "Cloud billing is disabled for all requested models. Please contact support@helicone.ai for help";
    code = "request_failed";
  } else if (all429) {
    // Only return 429 if ALL attempts failed with 429
    statusCode = 429;
    const insufficient = errors.some(
      (e) => e.type === "insufficient_credit_limit"
    );
    if (insufficient) {
      message = "Insufficient credits";
      code = "request_failed";
    } else {
      message = "Rate limited";
      code = "rate_limited";
    }
  }

  return { statusCode, message, code };
}

/** A successful provider answer in the caller's format (section 1.7). */
export async function mapGatewayResponse(
  attempt: Attempt,
  response: Response,
  bodyMapping?: BodyMappingType
): Promise<Result<Response, string>> {
  if (response.status >= 400) {
    return ok(response);
  }

  if (bodyMapping === "NO_MAPPING") {
    return ok(response); // do not map response
  }

  const mappingType = attempt.endpoint.modelConfig.responseFormat ?? "OPENAI";
  const provider = attempt.endpoint.provider;
  const providerModelId = attempt.endpoint.providerModelId;
  const contentType = response.headers.get("content-type");
  const isStream =
    contentType?.includes("text/event-stream") ||
    contentType?.includes("application/vnd.amazon.eventstream");

  let finalMappedResponse = response;
  try {
    if (mappingType === "OPENAI") {
      // Otherwise, response is already in OpenAI format; normalize usage
      if (isStream) {
        finalMappedResponse = toOpenAIStreamResponse(
          finalMappedResponse,
          provider,
          providerModelId
        );
      } else {
        finalMappedResponse = await toOpenAIResponse(
          finalMappedResponse,
          provider,
          providerModelId,
          isStream
        );
      }
    } else if (mappingType === "ANTHROPIC") {
      if (isStream) {
        finalMappedResponse = ant2oaiStreamResponse(finalMappedResponse);
      } else {
        finalMappedResponse = await ant2oaiResponse(finalMappedResponse);
      }
    } else if (mappingType === "GOOGLE") {
      if (isStream) {
        finalMappedResponse = goog2oaiStreamResponse(finalMappedResponse);
      } else {
        finalMappedResponse = await goog2oaiResponse(finalMappedResponse);
      }
    }

    // Output now is in Chat Completions format
    if (
      bodyMapping === "RESPONSES" &&
      !nativelySupportsResponsesAPI(provider, providerModelId)
    ) {
      if (isStream) {
        finalMappedResponse =
          oaiChat2responsesStreamResponse(finalMappedResponse);
      } else {
        finalMappedResponse =
          await oaiChat2responsesResponse(finalMappedResponse);
      }
    }

    return ok(finalMappedResponse);
  } catch (error) {
    console.error("Failed to map response:", error);
    return err(
      error instanceof Error ? error.message : "Failed to map response"
    );
  }
}
