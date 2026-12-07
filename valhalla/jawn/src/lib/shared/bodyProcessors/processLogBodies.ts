/**
 * jawn's request and response body processing for one log, as pure functions.
 *
 * The same steps RequestBodyHandler.processRequestBody and
 * ResponseBodyHandler.processBody / handleOmitResponseBody run, with no
 * handler context, so the Cloudflare worker can produce the exact processed
 * bodies (and from them jawn's size_bytes, which Helicone's bytes_sum Stripe
 * meter bills) once jawn's log consumers are retired. ResponseBodyHandler
 * delegates its processor choice here, so the two cannot drift.
 *
 * No Node-only import: the worker bundles this file.
 */
import { PromiseGenericResult, err, ok } from "../../../packages/common/result";
import {
  getModelFromRequest,
  getModelFromResponse,
} from "../../../utils/modelMapper";
import { IBodyProcessor, ParseOutput } from "./IBodyProcessor";
import { AnthropicBodyProcessor } from "./anthropicBodyProcessor";
import { AnthropicStreamBodyProcessor } from "./anthropicStreamBodyProcessor";
import { BedrockStreamProcessor } from "./bedrockStreamProcessor";
import { GenericBodyProcessor } from "./genericBodyProcessor";
import { GoogleBodyProcessor } from "./googleBodyProcessor";
import { GoogleStreamBodyProcessor } from "./googleStreamBodyProcessor";
import { GroqStreamProcessor } from "./groqStreamProcessor";
import { LlamaBodyProcessor } from "./llamaBodyProcessor";
import { LlamaStreamBodyProcessor } from "./llamaStreamBodyProcessor";
import { OpenAIStreamProcessor } from "./openAIStreamProcessor";
import { TogetherAIStreamProcessor } from "./togetherAIStreamProcessor";
import { VercelBodyProcessor } from "./vercelBodyProcessor";
import { VercelStreamProcessor } from "./vercelStreamProcessor";

// jawn's INTERNAL_ERRORS.Cancelled
const CANCELLED = -3;

function isJson(body: string): boolean {
  try {
    JSON.parse(body);
    return true;
  } catch {
    return false;
  }
}

export function isHTML(body: string): boolean {
  if (isJson(body)) {
    return false;
  }
  return [
    "<html",
    "<HTML",
    "<!DOCTYPE html>",
    "<!DOCTYPE HTML>",
    "<body",
    "<BODY",
    "<head",
    "<HEAD",
    "<?xml",
  ].some((indicator) => body.startsWith(indicator));
}

/** jawn's utils/helpers tryParse (inlined: that module imports Node's zlib). */
function tryParse(text: string, errorMsg?: string): any {
  try {
    return JSON.parse(text);
  } catch (e) {
    return { error: `Error parsing ${errorMsg}, ${e}, ${text}` };
  }
}

export function preprocessResponse(
  isStream: boolean,
  status: number,
  body: string,
): string {
  if (isStream && status === CANCELLED) {
    return body.split("\n").slice(0, -1).join("\n");
  }
  return body;
}

export function selectBodyProcessor(
  isStream: boolean,
  provider: string,
  responseBody: any,
  isAIGateway: boolean,
  model?: string,
): IBodyProcessor {
  if (!isStream) {
    if (isAIGateway) {
      return new GenericBodyProcessor();
    }
    if (provider === "ANTHROPIC" && responseBody) {
      return new AnthropicBodyProcessor();
    }
    if (provider === "LLAMA") {
      return new LlamaBodyProcessor();
    }
    if (provider === "GOOGLE") {
      return new GoogleBodyProcessor();
    }
    if (provider === "VERCEL") {
      if (
        typeof responseBody === "string" &&
        responseBody.includes("data: {") &&
        responseBody.includes('"type":')
      ) {
        return new VercelStreamProcessor();
      }
      return new VercelBodyProcessor();
    }
  }
  if (isStream) {
    if (isAIGateway) {
      return new OpenAIStreamProcessor();
    }
    if (provider === "ANTHROPIC" || model?.includes("claude")) {
      return new AnthropicStreamBodyProcessor();
    }
    if (provider === "LLAMA") {
      return new LlamaStreamBodyProcessor();
    }
    if (provider === "GOOGLE") {
      return new GoogleStreamBodyProcessor();
    }
    if (provider === "TOGETHER") {
      return new TogetherAIStreamProcessor();
    }
    if (provider === "GROQ") {
      return new GroqStreamProcessor();
    }
    if (provider === "VERCEL") {
      return new VercelStreamProcessor();
    }
    if (provider === "AWS" || provider === "BEDROCK") {
      return new BedrockStreamProcessor();
    }
    return new OpenAIStreamProcessor();
  }
  return new GenericBodyProcessor();
}

export interface LogBodiesInput {
  // What jawn read from S3: the OpenAI-format request/response on an AI
  // Gateway request (raw body version 2), the raw ones otherwise.
  rawRequest?: string;
  rawResponse?: string;
  isStream: boolean;
  provider: string;
  status: number;
  path: string;
  targetUrl: string;
  requestReferrer?: string;
  omitRequest: boolean;
  omitResponse: boolean;
  modelOverride?: string;
}

export interface ProcessedLogBodies {
  requestBody: any;
  requestModel?: string;
  responseBody: any;
  responseModel?: string;
  // The body processor's legacy usage (promptTokens, completionTokens, ...).
  usage: any;
  statusOverride?: number;
}

/** RequestBodyHandler.processRequestBody. */
export function processRequestBody(input: LogBodiesInput): {
  body: any;
  model: string | undefined;
} {
  if (!input.rawRequest) {
    return {
      body: {},
      model: getModelFromRequest("{}", input.path, input.targetUrl),
    };
  }
  const parsed = tryParse(input.rawRequest, "request body");
  const model = getModelFromRequest(parsed, input.path, input.targetUrl);
  return { body: input.omitRequest ? { model } : parsed, model };
}

/** ResponseBodyHandler.processBody. */
export async function processResponseBody(
  input: LogBodiesInput,
  requestBody: any,
  requestModel: string | undefined,
): PromiseGenericResult<ParseOutput> {
  const isStream = input.isStream || requestBody?.stream;
  const isAIGateway = input.requestReferrer === "ai-gateway";
  let responseBody = input.rawResponse;
  if (!responseBody) {
    return ok({ processedBody: {}, usage: {} });
  }
  try {
    if (isHTML(responseBody)) {
      return ok({
        processedBody: {
          error: `HTML response detected:`,
          html_response: `${responseBody}`,
        },
        usage: {},
      });
    }
    responseBody = preprocessResponse(isStream, input.status, responseBody);
    const parser = selectBodyProcessor(
      isStream,
      input.provider,
      responseBody,
      isAIGateway,
      requestModel,
    );
    return await parser.parse({
      responseBody,
      requestBody: input.rawRequest ?? "{}",
      requestModel,
      modelOverride: input.modelOverride,
    });
  } catch (error: any) {
    return err(`Error parsing body: ${error}, ${responseBody}`);
  }
}

/** ResponseBodyHandler.handleOmitResponseBody. */
export function finalResponseBody(
  processed: Awaited<ReturnType<typeof processResponseBody>>,
  omitResponse: boolean,
  responseModel: any,
): any {
  if (processed.error || !processed?.data?.processedBody) {
    return {
      helicone_error: "error parsing response",
      parse_response_error: processed.error,
      body: omitResponse
        ? { model: responseModel }
        : (processed.data?.processedBody ?? undefined),
    };
  }
  return omitResponse
    ? { model: responseModel }
    : (processed.data.processedBody ?? undefined);
}

/** The processed request and response bodies of one log, as jawn logged them. */
export async function processLogBodies(
  input: LogBodiesInput,
): Promise<ProcessedLogBodies> {
  const request = processRequestBody(input);
  const processed = await processResponseBody(
    input,
    request.body,
    request.model,
  );
  const responseModel =
    getModelFromResponse(processed.data?.processedBody) || undefined;
  return {
    requestBody: request.body,
    requestModel: request.model,
    responseBody: finalResponseBody(
      processed,
      input.omitResponse,
      typeof responseModel === "string" ? responseModel : "unknown",
    ),
    responseModel:
      typeof responseModel === "string" ? responseModel : undefined,
    usage: processed.data?.usage ?? processed.data?.processedBody?.usage ?? {},
    statusOverride: processed.data?.statusOverride,
  };
}

/**
 * jawn's LoggingHandler size: tryToGetSize({b1: request body, b2: response body}),
 * the UTF-8 bytes of JSON.stringify. Helicone's bytes_sum meter bills it.
 */
export function logSizeBytes(requestBody: any, responseBody: any): number {
  try {
    return new TextEncoder().encode(
      JSON.stringify({ b1: requestBody, b2: responseBody }),
    ).length;
  } catch {
    return 0;
  }
}
