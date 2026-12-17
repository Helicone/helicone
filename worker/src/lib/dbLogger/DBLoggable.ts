/* eslint-disable @typescript-eslint/no-explicit-any */
import { SupabaseClient } from "@supabase/supabase-js";
import { Provider } from "../..";
import { Database, Json } from "../../../supabase/database.types";

import { ClickhouseClientWrapper } from "../db/ClickhouseWrapper";
import { DBWrapper } from "../db/DBWrapper";
import { RequestResponseStore } from "../db/RequestResponseStore";
import { RequestResponseManager } from "../managers/RequestResponseManager";
import { AsyncLogModel } from "../models/AsyncLog";
import { HeliconeHeaders } from "../models/HeliconeHeaders";
import { HeliconeProxyRequest } from "../models/HeliconeProxyRequest";
import {
  Prompt2025Settings,
  PromptSettings,
  RequestWrapper,
} from "../RequestWrapper";
import { INTERNAL_ERRORS } from "../util/constants";
import { withTimeout } from "../util/helpers";
import { Result, err, ok } from "../util/results";
import { CacheSettings } from "../util/cache/cacheSettings";
import { redactSecretsFromUrl } from "../security/redact";
import {
  anthropicAIStream,
  getModel,
} from "./streamParsers/anthropicStreamParser";
import { parseOpenAIStream } from "./streamParsers/openAIStreamParser";
import { parseVercelStream } from "./streamParsers/vercelStreamParser";

import { TemplateWithInputs } from "@helicone/prompts/dist/objectParser";
import { normalizeAIGatewayResponse } from "@helicone-package/llm-mapper/transform/providers/normalizeResponse";
import { HeliconeProducer } from "../clients/producers/HeliconeProducer";
import { MessageData } from "../clients/producers/types";
import { DEFAULT_UUID } from "@helicone-package/llm-mapper/types";
import {
  experientialProperties,
  experientialSkipsBodies,
} from "../experiential/consumerParity";
import { Attempt, AttemptFinality, EscrowInfo } from "../ai-gateway/types";
import {
  IRequestBodyBuffer,
  ValidRequestBody,
} from "../../RequestBodyBuffer/IRequestBodyBuffer";
import { ModelProviderName } from "@helicone-package/cost/models/providers";
import { BodyMappingType } from "@helicone-package/cost/models/types";
import {
  ExperientialLogEnv,
  HeliconeLog,
  HeliconeLogBodies,
  LogSinkMode,
  LOG_BODY_BUDGET_BYTES,
  StorageNote,
  bodiesWithinBudget,
  consumerMessage,
  deliverLog,
  utf8Bytes,
  sinkModeForOrg,
} from "../experiential/ExperientialLogSink";
import {
  LegacyParsedResponse,
  computeLogMetrics,
} from "@helicone-package/cost/experiential/logMetrics";
// jawn's own body processors (shared, Node-free) so the worker logs exactly
// what jawn's consumer did.
import {
  logSizeBytes,
  processLogBodies,
} from "../../../../valhalla/jawn/src/lib/shared/bodyProcessors/processLogBodies";

// How long an AI Gateway attempt's log waits to learn whether it was the final
// attempt (the gateway settles it as soon as it forwards a later one or returns).
const ATTEMPT_FINALITY_WAIT_MS = 60_000;

export interface DBLoggableProps {
  response: {
    responseId: string;
    getResponseBody: () => Promise<{
      body: string[];
      endTime: Date;
    }>;
    status: () => Promise<number>;
    responseHeaders: Headers;
    omitLog: boolean;
    cost?: number;
  };
  request: {
    requestId: string;
    userId?: string;
    heliconeProxyKeyId?: string;
    promptSettings: PromptSettings;
    prompt2025Settings: Prompt2025Settings;
    startTime: Date;
    body: ValidRequestBody;
    requestBodyBuffer: IRequestBodyBuffer;
    unsafeGetBodyText?: () => Promise<string | null>;
    path: string;
    targetUrl: string;
    properties: Record<string, string>;
    isStream: boolean;
    omitLog: boolean;
    provider: Provider;
    nodeId: string | null;
    modelOverride?: string;
    heliconeTemplate?: TemplateWithInputs;
    threat: boolean | null;
    flaggedForModeration: boolean | null;
    request_ip: string | null;
    country_code: string | null;
    requestReferrer: string | null;
    // set for AI Gateway PTB requests
    escrowInfo?: EscrowInfo;
    // set for all AI Gateway requests (PTB+BYOK)
    attempt?: Attempt;
    // set for each target of a Helicone-Fallbacks request (gateway router)
    fallbackFinality?: AttemptFinality;
  };
  timing: {
    startTime: Date;
    endTime?: Date;
    timeToFirstToken: () => Promise<number | null>;
  };
  tokenCalcUrl: string;
}

export interface AuthParams {
  organizationId: string;
  userId?: string;
  heliconeApiKeyId?: number;
  tier: string;
  accessDict: {
    cache: boolean;
  };
  metaData: {
    allowNegativeBalance: boolean;
    creditLimit: number;
  };
}

export interface ParsedResponseData {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  response: {
    id: string;
    created_at: string;
    request: string;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    body: any;
    status: number;
    completion_tokens?: number;
    prompt_tokens?: number;
    time_to_first_token?: number | null;
    model?: string;
    delay_ms?: number;
    prompt_cache_write_tokens?: number;
    prompt_cache_read_tokens?: number;
    prompt_audio_tokens?: number;
    completion_audio_tokens?: number;
  };
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body: any;
}

export function dbLoggableRequestFromProxyRequest(
  proxyRequest: HeliconeProxyRequest,
  requestStartTime: Date
): DBLoggableProps["request"] {
  return {
    requestId: proxyRequest.requestId,
    heliconeProxyKeyId: proxyRequest.heliconeProxyKeyId,
    promptSettings: proxyRequest.requestWrapper.promptSettings,
    prompt2025Settings: proxyRequest.requestWrapper.prompt2025Settings,
    heliconeTemplate: proxyRequest.heliconePromptTemplate ?? undefined,
    userId: proxyRequest.userId,
    startTime: requestStartTime,
    unsafeGetBodyText: proxyRequest.unsafeGetBodyText,
    body: proxyRequest.body,
    requestBodyBuffer: proxyRequest.requestWrapper.requestBodyBuffer,
    // URLs are stored and shown in the dashboard: strip ?key=, signatures
    // and Helicone keys in path segments before they leave the worker.
    path: redactSecretsFromUrl(proxyRequest.requestWrapper.url.href),
    targetUrl: redactSecretsFromUrl(proxyRequest.targetUrl.href),
    properties: proxyRequest.requestWrapper.heliconeHeaders.heliconeProperties,
    isStream: proxyRequest.isStream,
    omitLog: proxyRequest.omitOptions.omitRequest,
    provider: proxyRequest.provider,
    nodeId: proxyRequest.nodeId,
    modelOverride:
      proxyRequest.requestWrapper.heliconeHeaders.modelOverride ?? undefined,
    threat: proxyRequest.threat ?? null,
    flaggedForModeration: proxyRequest.flaggedForModeration ?? null,
    request_ip: null,
    country_code: (proxyRequest.requestWrapper.cf?.country as string) ?? null,
    requestReferrer: proxyRequest.requestWrapper.requestReferrer ?? null,
    escrowInfo: proxyRequest.escrowInfo ?? undefined,
    attempt: proxyRequest.requestWrapper.getGatewayAttempt() ?? undefined,
    fallbackFinality:
      proxyRequest.requestWrapper.getFallbackFinality() ?? undefined,
  };
}

interface DBLoggableRequestFromAsyncLogModelProps {
  requestWrapper: RequestWrapper;
  env: Env;
  asyncLogModel: AsyncLogModel;
  providerRequestHeaders: HeliconeHeaders;
  providerResponseHeaders: Headers;
  provider: Provider;
  heliconeTemplate?: TemplateWithInputs;
  // When the log is built after the request (Experiential's durable log queue):
  // the instant the request was received, and the caller's country. Absent, the
  // worker's own clock and request.cf apply, as before.
  receivedAt?: Date;
  countryCode?: string | null;
}

function getResponseBodyFromJSON(
  json: Record<string, Json>,
  now: () => Date = () => new Date()
): {
  body: string[];
  endTime: Date;
} {
  // This will mock the response as if it came from OpenAI
  if (json.streamed_data) {
    const streamedData = json.streamed_data as Json[];
    return {
      body: streamedData.map((d) => "data: " + JSON.stringify(d)),
      endTime: now(),
    };
  }
  return { body: [JSON.stringify(json)], endTime: now() };
}

export async function dbLoggableRequestFromAsyncLogModel(
  props: DBLoggableRequestFromAsyncLogModelProps
): Promise<DBLoggable> {
  const {
    requestWrapper,
    env,
    asyncLogModel,
    providerRequestHeaders,
    providerResponseHeaders,
    provider,
    heliconeTemplate,
    receivedAt,
    countryCode,
  } = props;
  const now = () => (receivedAt ? new Date(receivedAt.getTime()) : new Date());

  return new DBLoggable({
    request: {
      requestId: providerRequestHeaders.requestId ?? crypto.randomUUID(),
      promptSettings: providerRequestHeaders.promptHeaders?.promptId
        ? {
            promptId: providerRequestHeaders.promptHeaders.promptId,
            promptVersion:
              providerRequestHeaders.promptHeaders.promptVersion ?? "",
            promptMode: "production",
          }
        : {
            promptId: undefined,
            promptVersion: "",
            promptMode: "deactivated",
          },
      prompt2025Settings: requestWrapper.prompt2025Settings,
      requestBodyBuffer: requestWrapper.requestBodyBuffer,
      userId: providerRequestHeaders.userId ?? undefined,
      startTime: asyncLogModel.timing
        ? new Date(
            asyncLogModel.timing.startTime.seconds * 1000 +
              asyncLogModel.timing.startTime.milliseconds
          )
        : now(),
      body: JSON.stringify(asyncLogModel.providerRequest.json),

      unsafeGetBodyText: async () =>
        JSON.stringify(asyncLogModel.providerRequest.json),
      path: redactSecretsFromUrl(asyncLogModel.providerRequest.url),
      targetUrl: redactSecretsFromUrl(asyncLogModel.providerRequest.url),
      properties: providerRequestHeaders.heliconeProperties,
      isStream: asyncLogModel.providerRequest.json?.stream == true,
      omitLog: false,
      provider,
      nodeId: requestWrapper.getNodeId(),
      modelOverride: requestWrapper.heliconeHeaders.modelOverride ?? undefined,
      threat: null,
      flaggedForModeration: null,
      request_ip: null,
      country_code:
        countryCode !== undefined
          ? countryCode
          : ((requestWrapper.cf?.country as string) ?? null),
      heliconeTemplate: heliconeTemplate ?? undefined,
      requestReferrer: requestWrapper.requestReferrer ?? null,
    },
    response: {
      responseId: crypto.randomUUID(),
      getResponseBody: async () => {
        if (asyncLogModel.providerResponse.textBody) {
          return {
            body: [asyncLogModel.providerResponse.textBody],
            endTime: now(),
          };
        }
        return getResponseBodyFromJSON(asyncLogModel.providerResponse.json, now);
      },
      responseHeaders: providerResponseHeaders,
      status: async () => asyncLogModel.providerResponse.status,
      omitLog: false,
      cost: asyncLogModel.providerResponse.cost,
    },
    timing: {
      startTime: asyncLogModel.timing
        ? new Date(
            asyncLogModel.timing.startTime.seconds * 1000 +
              asyncLogModel.timing.startTime.milliseconds
          )
        : now(),
      endTime: asyncLogModel.timing
        ? new Date(
            asyncLogModel.timing.endTime.seconds * 1000 +
              asyncLogModel.timing.endTime.milliseconds
          )
        : new Date(now().getTime() + 1000),
      timeToFirstToken: async () =>
        asyncLogModel.timing
          ? (Number(asyncLogModel.timing.timeToFirstToken) ?? null)
          : null,
    },
    tokenCalcUrl: env.VALHALLA_URL,
  });
}

// Represents an object that can be logged to the database
/**
 * The org's logging facts, or safe defaults when Helicone's database cannot
 * answer. The org id is the authenticated one either way. A Postgres or PostgREST
 * outage used to drop every log while the proxied requests still answered 200
 * (verify 3, 2026-12-09: a 4 s Postgres restart, 787 of 1,080 logs lost over the
 * 2 min 17 s PostgREST took to reconnect). With the defaults the log is still
 * sent: tier "unknown" (never treated as an over-limit free org) and no sampling.
 */
export async function organizationOrDefault(
  dbWrapper: Pick<DBWrapper, "getOrganization">,
  organizationId: string
): Promise<{
  tier: string;
  id: string;
  percentLog: number;
  freeLimitExceeded: string | null;
}> {
  try {
    const org = await dbWrapper.getOrganization();
    if (org.error === null) {
      return org.data;
    }
    console.error(
      `Organization ${organizationId} unavailable, logging with defaults: ${org.error}`
    );
  } catch (error) {
    console.error(
      `Organization ${organizationId} unavailable, logging with defaults: ${error}`
    );
  }
  return {
    tier: "unknown",
    id: organizationId,
    percentLog: 100_000,
    freeLimitExceeded: null,
  };
}

export class DBLoggable {
  private response: DBLoggableProps["response"];
  private request: DBLoggableProps["request"];
  private timing: DBLoggableProps["timing"];
  private provider: Provider;
  private tokenCalcUrl: string;

  constructor(props: DBLoggableProps) {
    this.response = props.response;
    this.request = props.request;
    this.timing = props.timing;
    this.provider = props.request.provider;
    this.tokenCalcUrl = props.tokenCalcUrl;
  }

  async waitForResponse(): Promise<{
    body: string[];
    endTime: Date;
  }> {
    return await this.response.getResponseBody();
  }

  getTimingStart(): number {
    return this.timing.startTime.getTime();
  }

  async parseResponse(
    responseBody: string,
    status: number
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
  ): Promise<Result<any, string>> {
    let result = responseBody;
    const isStream = await this.request.requestBodyBuffer.isStream();
    const model = await this.request.requestBodyBuffer.model();
    const responseStatus = await this.response.status();
    if (isStream && status === INTERNAL_ERRORS["Cancelled"]) {
      // Remove last line of stream from result
      result = result.split("\n").slice(0, -1).join("\n");
    }

    const HTTPSErrorRange = responseStatus >= 400 && responseStatus < 600;
    const HTTPSRedirect = responseStatus >= 300 && responseStatus < 400;

    try {
      if (HTTPSErrorRange || HTTPSRedirect) {
        return ok(JSON.parse(result));
      } else if (!isStream && this.provider === "ANTHROPIC") {
        const responseJson = JSON.parse(result);
        if (model?.includes("claude-3")) {
          if (
            !responseJson?.usage?.output_tokens ||
            !responseJson?.usage?.input_tokens
          ) {
            return ok(responseJson);
          } else {
            return ok({
              ...responseJson,
              usage: {
                total_tokens:
                  responseJson?.usage?.output_tokens +
                  responseJson?.usage?.input_tokens,
                prompt_tokens: responseJson?.usage?.input_tokens,
                completion_tokens: responseJson?.usage?.output_tokens,
                helicone_calculated: true,
              },
            });
          }
        } else {
          return ok({
            ...responseJson,
            usage: {
              total_tokens: -1,
              prompt_tokens: -1,
              completion_tokens: -1,
              helicone_calculated: true,
            },
          });
        }
      } else if (!isStream && this.provider === "GOOGLE") {
        const responseJson = JSON.parse(result);
        let usageMetadataItem;
        if (Array.isArray(responseJson)) {
          usageMetadataItem = responseJson.find((item) => item.usageMetadata);
        } else {
          usageMetadataItem = responseJson.usageMetadata
            ? responseJson
            : undefined;
        }

        return ok({
          usage: {
            total_tokens: usageMetadataItem?.usageMetadata?.totalTokenCount,
            prompt_tokens: usageMetadataItem?.usageMetadata?.promptTokenCount,
            completion_tokens:
              (usageMetadataItem?.usageMetadata?.thoughtsTokenCount ?? 0) +
              (usageMetadataItem?.usageMetadata?.candidatesTokenCount ?? 0),
            helicone_calculated: false,
          },
        });
      } else if (isStream && this.provider === "ANTHROPIC") {
        return anthropicAIStream(result);
      } else if (isStream) {
        return parseOpenAIStream(result);
      } else if (
        this.provider === "VERCEL" &&
        result.includes("data: {") &&
        result.includes('"type":')
      ) {
        // Vercel streams detected by response body pattern
        return parseVercelStream(result);
      } else {
        return ok(JSON.parse(result));
      }
    } catch (e) {
      console.log("Error parsing response 1", e);
      return {
        data: null,
        error: "error parsing response, " + e + ", " + result,
      };
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tryJsonParse(text: string): any {
    try {
      return JSON.parse(text);
    } catch (e) {
      return {
        error: "error parsing response, " + e + ", " + text,
      };
    }
  }

  getUsage(parsedResponse: unknown): {
    prompt_tokens: number | undefined;
    completion_tokens: number | undefined;
  } {
    if (typeof parsedResponse !== "object" || parsedResponse === null) {
      return {
        prompt_tokens: undefined,
        completion_tokens: undefined,
      };
    }

    // Handle OpenAI format (usage field)
    if ("usage" in parsedResponse) {
      const response = parsedResponse as {
        usage: {
          prompt_tokens?: number;
          completion_tokens?: number;
          input_tokens?: number;
          output_tokens?: number;
          inputTokens?: number;
          outputTokens?: number;
        };
      };
      const usage = response.usage;

      return {
        prompt_tokens:
          usage?.prompt_tokens ?? usage?.input_tokens ?? usage?.inputTokens,
        completion_tokens:
          usage?.completion_tokens ??
          usage?.output_tokens ??
          usage?.outputTokens,
      };
    }

    // Handle Gemini format (usageMetadata field)
    if ("usageMetadata" in parsedResponse) {
      const response = parsedResponse as {
        usageMetadata: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          totalTokenCount?: number;
        };
      };
      const usageMetadata = response.usageMetadata;

      return {
        prompt_tokens: usageMetadata?.promptTokenCount,
        completion_tokens: usageMetadata?.candidatesTokenCount,
      };
    }

    return {
      prompt_tokens: undefined,
      completion_tokens: undefined,
    };
  }

  // Extract detailed usage including cache tokens, audio tokens, reasoning tokens
  getDetailedUsage(parsedResponse: unknown): {
    prompt_tokens?: number;
    completion_tokens?: number;
    prompt_cache_read_tokens?: number;
    prompt_cache_write_tokens?: number;
    prompt_audio_tokens?: number;
    completion_audio_tokens?: number;
    reasoning_tokens?: number;
  } {
    if (typeof parsedResponse !== "object" || parsedResponse === null) {
      return {};
    }

    // Handle OpenAI format (usage field with details)
    if ("usage" in parsedResponse) {
      const response = parsedResponse as {
        usage: {
          prompt_tokens?: number;
          completion_tokens?: number;
          input_tokens?: number;
          output_tokens?: number;
          // OpenAI detailed usage
          prompt_tokens_details?: {
            cached_tokens?: number;
            audio_tokens?: number;
          };
          completion_tokens_details?: {
            reasoning_tokens?: number;
            audio_tokens?: number;
          };
          // Anthropic cache usage
          cache_creation_input_tokens?: number;
          cache_read_input_tokens?: number;
        };
      };
      const usage = response.usage;

      return {
        prompt_tokens: usage?.prompt_tokens ?? usage?.input_tokens,
        completion_tokens: usage?.completion_tokens ?? usage?.output_tokens,
        prompt_cache_read_tokens:
          usage?.prompt_tokens_details?.cached_tokens ??
          usage?.cache_read_input_tokens,
        prompt_cache_write_tokens: usage?.cache_creation_input_tokens,
        prompt_audio_tokens: usage?.prompt_tokens_details?.audio_tokens,
        completion_audio_tokens: usage?.completion_tokens_details?.audio_tokens,
        reasoning_tokens: usage?.completion_tokens_details?.reasoning_tokens,
      };
    }

    // Handle Gemini format (usageMetadata field)
    if ("usageMetadata" in parsedResponse) {
      const response = parsedResponse as {
        usageMetadata: {
          promptTokenCount?: number;
          candidatesTokenCount?: number;
          cachedContentTokenCount?: number;
        };
      };
      const usageMetadata = response.usageMetadata;

      return {
        prompt_tokens: usageMetadata?.promptTokenCount,
        completion_tokens: usageMetadata?.candidatesTokenCount,
        prompt_cache_read_tokens: usageMetadata?.cachedContentTokenCount,
      };
    }

    return {};
  }

  async getStatus() {
    return await this.response.status();
  }

  // TODO: Refactor, see ProxyForwarder
  async getRawResponse() {
    const { body: responseBody, endTime: responseEndTime } =
      await this.response.getResponseBody();
    return responseBody.join("");
  }

  async readRawResponse(): Promise<Result<string, string>> {
    try {
      const rawResponse = await withTimeout(
        this.getRawResponse(),
        1000 * 60 * 15
      ); // 15 minutes

      return ok(rawResponse);
    } catch (e) {
      return err("error getting raw response, " + e);
    }
  }

  async parseRawResponse(
    rawResponse: string
  ): Promise<Result<{ response: ParsedResponseData["response"] }, string>> {
    try {
      const parsedData = await withTimeout(
        this.parseRawResponseInternal(rawResponse),
        1000 * 60 * 30
      ); // 30 minutes

      return ok({
        response: parsedData.response,
      });
    } catch (e) {
      return err("error parsing raw response, " + e);
    }
  }

  private async parseRawResponseInternal(
    rawResponse: string
  ): Promise<ParsedResponseData> {
    const endTime = this.timing.endTime ?? new Date();
    const delay_ms = endTime.getTime() - this.timing.startTime.getTime();
    const timeToFirstToken = this.request.isStream
      ? await this.timing.timeToFirstToken()
      : null;
    const status = await this.response.status();
    const parsedResponse = await this.parseResponse(rawResponse, status);
    const isStream = this.request.isStream;

    const usage = this.getUsage(parsedResponse.data);

    if (
      !isStream &&
      this.provider === "GOOGLE" &&
      parsedResponse.error === null
    ) {
      const body = this.tryJsonParse(rawResponse);
      const model = body?.model ?? body?.body?.model ?? undefined;

      return {
        response: {
          id: this.response.responseId,
          created_at: endTime.toISOString(),
          request: this.request.requestId,
          body: this.response.omitLog // TODO: Remove in favor of S3 storage
            ? {
                usage: parsedResponse.data?.usage,
                model,
              }
            : body,
          status: await this.response.status(),
          completion_tokens: usage.completion_tokens,
          prompt_tokens: usage.prompt_tokens,
          time_to_first_token: timeToFirstToken,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          model: model,
          delay_ms,
        },
        body: this.response.omitLog
          ? {
              usage: parsedResponse.data?.usage,
              model,
            }
          : body,
      };
    }

    return parsedResponse.error === null
      ? {
          response: {
            id: this.response.responseId,
            created_at: endTime.toISOString(),
            request: this.request.requestId,
            body: this.response.omitLog // TODO: Remove in favor of S3 storage
              ? {
                  usage: parsedResponse.data?.usage,
                  model:
                    parsedResponse.data?.model ??
                    parsedResponse.data?.providerMetadata?.gateway?.routing
                      ?.originalModelId,
                }
              : parsedResponse.data,
            status: await this.response.status(),
            completion_tokens: usage.completion_tokens,
            prompt_tokens: usage.prompt_tokens,
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            model:
              (parsedResponse.data as any)?.model ??
              (parsedResponse.data as any)?.providerMetadata?.gateway?.routing
                ?.originalModelId ??
              undefined,
            delay_ms,
            time_to_first_token: timeToFirstToken,
          },
          body: this.response.omitLog
            ? {
                usage: parsedResponse.data?.usage,
                model: parsedResponse.data?.model,
              }
            : parsedResponse.data,
        }
      : {
          response: {
            id: this.response.responseId,
            request: this.request.requestId,
            created_at: endTime.toISOString(),
            body: {
              // TODO: Remove in favor of S3 storage
              helicone_error: "error parsing response",
              parse_response_error: parsedResponse.error,
              body: parsedResponse.data,
            },
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            model:
              (parsedResponse.data as any)?.model ??
              (parsedResponse.data as any)?.providerMetadata?.gateway?.routing
                ?.originalModelId ??
              undefined,
            status: await this.response.status(),
          },
          body: {
            helicone_error: "error parsing response",
            parse_response_error: parsedResponse.error,
            body: parsedResponse.data,
          },
        };
  }

  // The AI Gateway's OpenAI-shaped answer (what the dashboard shows), when it applies.
  async normalizedAIGatewayResponse(
    providerResponse: string
  ): Promise<string | undefined> {
    if (!this.request.attempt?.endpoint) {
      return undefined;
    }
    const responseStatus = await this.response.status();
    if (responseStatus >= 400) {
      return providerResponse;
    }
    try {
      const bodyMapping =
        this.request.attempt?.endpoint.userConfig?.gatewayMapping;
      // Normalize response and convert to user's requested format (OPENAI or RESPONSES)
      return await normalizeAIGatewayResponse({
        responseText: providerResponse,
        isStream: this.request.isStream,
        provider: this.request.attempt?.endpoint.provider ?? "openai",
        providerModelId: this.request.attempt?.endpoint.providerModelId ?? "",
        responseFormat:
          this.request.attempt?.endpoint.modelConfig.responseFormat ?? "OPENAI",
        bodyMapping: bodyMapping ?? "OPENAI",
      });
    } catch (e) {
      console.error("Failed to normalize AI Gateway response:", e);
      return providerResponse;
    }
  }

  /**
   * The Experiential log ingest: jawn's derived numbers plus the raw bodies,
   * POSTed with retries and a bounded fallback (ExperientialLogSink). Replaces
   * the S3 upload and the SQS message when LOG_SINK is "experiential".
   */
  async sendExperiential(
    experiential: ExperientialLogEnv,
    message: MessageData,
    facts: {
      organizationId: string;
      rawResponse: string;
      responseEndTime: Date;
      skipBodies: boolean;
      percentLog: number;
      // This log is not also sent to Helicone's SQS: carry the queue message
      // for jawn's log consumer on Experiential's side.
      forConsumer: boolean;
    }
  ): Promise<void> {
    const request = message.log.request;
    const response = message.log.response;
    const meta = message.heliconeMeta;
    // An AI Gateway attempt's log waits until the gateway knows whether a later
    // attempt followed (bounded: an unknown outcome counts as final, so no
    // request is ever lost from the requests view).
    const finality =
      this.request.attempt?.finality ?? this.request.fallbackFinality;
    const attemptFinal = finality
      ? await Promise.race([
          finality.final,
          new Promise<boolean>((resolve) =>
            setTimeout(() => resolve(true), ATTEMPT_FINALITY_WAIT_MS)
          ),
        ])
      : true;
    // jawn's RateLimitHandler percent_log sampling, applied before any body is read.
    const sampledOut =
      facts.percentLog !== 100_000 &&
      Math.random() * 100_000 > facts.percentLog;

    const requestSize = await this.request.requestBodyBuffer.bodyLength();
    // UTF-8 bytes, as the platform counts its 5 MiB budget (string length is
    // UTF-16 units), and every body sent: the native request too when an
    // OpenAI-format request is shown (review 1b low: logs of ~2.5 to 5 MB lost
    // their bodies on the server).
    const responseSize = utf8Bytes(facts.rawResponse);
    const openAIRequestSize = (() => {
      const shown = this.request.requestBodyBuffer.getOriginalOpenAIRequest();
      return shown ? utf8Bytes(shown) : 0;
    })();
    const withBodies =
      attemptFinal &&
      !sampledOut &&
      !facts.skipBodies &&
      bodiesWithinBudget([
        requestSize,
        openAIRequestSize,
        responseSize,
        responseSize,
      ]);
    let nativeRequest: string | null = null;
    try {
      // Read for the bodies, and for the request model of the metrics unless the
      // body is past the budget (a remote buffer would pull it all back).
      nativeRequest =
        withBodies || (!sampledOut && requestSize <= LOG_BODY_BUDGET_BYTES)
          ? await this.request.requestBodyBuffer.unsafeGetRawText()
          : null;
    } catch (e) {
      console.error("Experiential log could not read the request body:", e);
    }
    const openAIRequest =
      this.request.requestBodyBuffer.getOriginalOpenAIRequest();
    const shownRequest = openAIRequest ?? nativeRequest;
    const normalized = withBodies
      ? await this.normalizedAIGatewayResponse(facts.rawResponse)
      : undefined;

    // jawn's processed bodies (its own processors, processLogBodies.ts) over what
    // jawn read back from S3: nothing when the upload was skipped, the
    // OpenAI-format pair on an AI Gateway request. They give jawn's legacy
    // usage, response model and size_bytes (Helicone's bytes_sum meter).
    const s3Request = facts.skipBodies
      ? undefined
      : (shownRequest ?? undefined);
    const s3Response = facts.skipBodies
      ? undefined
      : ((await this.normalizedAIGatewayResponse(facts.rawResponse)) ??
        facts.rawResponse);
    const processed = sampledOut
      ? null
      : await processLogBodies({
          rawRequest: s3Request,
          rawResponse: s3Response,
          isStream: request.isStream,
          provider: request.provider,
          status: response.status,
          path: request.path,
          targetUrl: request.targetUrl,
          requestReferrer: request.requestReferrer,
          omitRequest: meta.omitRequestLog === true,
          omitResponse: meta.omitResponseLog === true,
          modelOverride: meta.modelOverride,
        });
    const processedUsage = processed?.usage ?? {};
    const legacy: LegacyParsedResponse | null = sampledOut
      ? null
      : {
          model: processed?.responseModel ?? response.model,
          prompt_tokens: processedUsage.promptTokens ?? response.promptTokens,
          completion_tokens:
            processedUsage.completionTokens ?? response.completionTokens,
          prompt_cache_write_tokens:
            processedUsage.promptCacheWriteTokens ??
            response.promptCacheWriteTokens,
          prompt_cache_read_tokens:
            processedUsage.promptCacheReadTokens ??
            response.promptCacheReadTokens,
          prompt_audio_tokens:
            processedUsage.promptAudioTokens ?? response.promptAudioTokens,
          completion_audio_tokens:
            processedUsage.completionAudioTokens ??
            response.completionAudioTokens,
        };
    const sizeBytes = processed
      ? logSizeBytes(processed.requestBody, processed.responseBody)
      : undefined;
    const metrics = sampledOut
      ? null
      : await computeLogMetrics({
          requestText: shownRequest,
          responseText: facts.rawResponse,
          isStream: request.isStream,
          provider: request.provider,
          path: request.path,
          targetUrl: request.targetUrl,
          modelOverride: meta.modelOverride,
          gatewayProvider: meta.gatewayProvider,
          gatewayModel: meta.gatewayModel,
          providerModelId: meta.providerModelId,
          requestReferrer: request.requestReferrer,
          legacy,
        });

    const omitRequest = meta.omitRequestLog === true;
    const omitResponse = meta.omitResponseLog === true;
    let storageNote: StorageNote | undefined;
    if (sampledOut || !attemptFinal) {
      storageNote = "none";
    } else if (meta.freeLimitExceeded && !meta.isPassthroughBilling) {
      storageNote = "not_stored_exceeded_free";
    } else if (facts.skipBodies) {
      storageNote = omitRequest && omitResponse ? "omitted" : "none";
    } else if (!withBodies) {
      storageNote = "too_large";
    }
    const bodies: HeliconeLogBodies | undefined =
      withBodies && storageNote === undefined
        ? {
            request: omitRequest ? undefined : (shownRequest ?? undefined),
            request_native:
              omitRequest || openAIRequest === null
                ? undefined
                : (nativeRequest ?? undefined),
            response: omitResponse ? undefined : facts.rawResponse,
            response_normalized: omitResponse ? undefined : normalized,
          }
        : undefined;

    const createdAt = new Date(request.requestCreatedAt);
    const log: HeliconeLog = {
      v: 1,
      region: "us",
      helicone_org_id: facts.organizationId,
      request_id: request.id,
      helicone_api_key_id:
        request.heliconeApiKeyId !== undefined
          ? String(request.heliconeApiKeyId)
          : undefined,
      helicone_proxy_key_id: request.heliconeProxyKeyId,
      sampled_out: sampledOut || undefined,
      attempt_index: finality?.index,
      attempt_final: attemptFinal,
      request_created_at: createdAt.toISOString(),
      response_created_at: facts.responseEndTime.toISOString(),
      status: response.status,
      model: metrics?.model ?? "",
      provider: meta.gatewayProvider ?? request.provider ?? "",
      target_url: request.targetUrl,
      path: request.path,
      user_id: request.userId || undefined,
      properties: experientialProperties(request),
      is_stream: request.isStream,
      country_code: request.countryCode,
      threat: request.threat,
      request_referrer: request.requestReferrer,
      delay_ms: Math.max(0, Math.round(response.delayMs ?? 0)),
      time_to_first_token_ms:
        response.timeToFirstToken !== undefined
          ? Math.max(0, Math.round(response.timeToFirstToken))
          : undefined,
      cached_latency_ms: Math.max(0, Math.round(response.cachedLatency ?? 0)),
      response_id: response.id,
      cache_enabled: request.cacheEnabled,
      cache_reference_id: request.cacheReferenceId,
      prompt_id: meta.promptId,
      prompt_version: meta.promptVersionId,
      prompt_inputs: withBodies
        ? (meta.promptInputs as Record<string, unknown> | undefined)
        : undefined,
      prompt_environment: meta.promptEnvironment,
      passthrough_billing: meta.isPassthroughBilling,
      body_mapping: meta.aiGatewayBodyMapping,
      gateway_provider: meta.gatewayProvider,
      gateway_model: meta.gatewayModel,
      provider_model_id: meta.providerModelId,
      webhook_enabled: meta.webhookEnabled,
      free_limit_exceeded: meta.freeLimitExceeded,
      omit_request: omitRequest,
      omit_response: omitResponse,
      usage: metrics?.usage,
      cost_nano_usd: metrics?.costNanoUsd,
      request_body_size: requestSize,
      response_body_size: responseSize,
      size_bytes: sizeBytes,
      bodies,
      storage_note: storageNote,
      // jawn's RateLimitHandler stops a sampled-out log before any side effect.
      consumer_message:
        facts.forConsumer && !sampledOut ? consumerMessage(message) : undefined,
    };
    const outcome = await (experiential.deliver ?? deliverLog)(
      experiential.env,
      log
    );
    if (outcome === "lost" || outcome === "permanent") {
      console.error(`Experiential log ${request.id} not delivered: ${outcome}`);
    }
  }

  isSuccessResponse = (status: number | undefined | null): boolean =>
    status != null && status >= 200 && status <= 299;

  async log(
    db: {
      supabase: SupabaseClient<Database>; // TODO : Deprecate
      dbWrapper: DBWrapper;
      clickhouse: ClickhouseClientWrapper;
      requestResponseManager: RequestResponseManager;
      producer: HeliconeProducer;
      // Experiential log ingest; absent or mode "sqs" keeps the S3 + SQS path.
      experiential?: ExperientialLogEnv;
    },
    S3_ENABLED: Env["S3_ENABLED"],
    requestHeaders?: HeliconeHeaders,
    cachedHeaders?: Headers,
    cacheSettings?: CacheSettings
  ): Promise<Result<void, string>> {
    try {
      const { data: authParams, error } =
        await db.dbWrapper.getAuthParamsForLogging();
      if (error || !authParams?.organizationId) {
        return err(`Auth failed! ${error}`);
      }

      let orgRateLimit = false;
      try {
        const org = await organizationOrDefault(
          db.dbWrapper,
          authParams.organizationId
        );

        const tier = org.tier;

        const rateLimiter = await db.dbWrapper.getRateLimiter();
        if (rateLimiter.error !== null) {
          throw new Error(rateLimiter.error);
        }
        // TODO: Add an early exit if we really want to rate limit in the future
        const rateLimit = await rateLimiter.data.checkRateLimit(tier);
        if (rateLimit.data?.isRateLimited) {
          orgRateLimit = true;
        }
        if (rateLimit.error) {
          console.error(`Error checking rate limit: ${rateLimit.error}`);
        }
      } catch (e) {
        console.error(`Error checking rate limit: ${e}`);
      }

      await this.useKafka(
        db,
        authParams,
        S3_ENABLED,
        orgRateLimit,
        requestHeaders,
        cachedHeaders,
        cacheSettings
      );
      return ok(undefined);
    } catch (error) {
      return err("Error logging");
    }
  }

  async useKafka(
    db: {
      supabase: SupabaseClient<Database>; // TODO : Deprecate
      dbWrapper: DBWrapper;
      clickhouse: ClickhouseClientWrapper;
      requestResponseManager: RequestResponseManager;
      producer: HeliconeProducer;
      // Experiential log ingest; absent or mode "sqs" keeps the S3 + SQS path.
      experiential?: ExperientialLogEnv;
    },
    authParams: AuthParams,
    S3_ENABLED: Env["S3_ENABLED"],
    orgRateLimit: boolean,
    requestHeaders?: HeliconeHeaders,
    cachedHeaders?: Headers,
    cacheSettings?: CacheSettings
  ): Promise<Result<null, string>> {
    if (
      !authParams?.organizationId ||
      // Must be helicone api key or proxy key
      !requestHeaders?.heliconeAuthV2 ||
      (!requestHeaders?.heliconeAuthV2?.token &&
        !this.request.heliconeProxyKeyId)
    ) {
      return err(`Auth failed! ${authParams?.organizationId}`);
    }

    const org = {
      data: await organizationOrDefault(
        db.dbWrapper,
        authParams.organizationId
      ),
    };

    // Check if free tier limit is exceeded for the current month
    const currentMonth = new Date().toISOString().slice(0, 7);
    const freeLimitExceeded =
      org.data.tier === "free" && org.data.freeLimitExceeded === currentMonth;
    const isPassthroughBilling = this.request.escrowInfo ? true : false;

    // Note: We always log metadata to Kafka/ClickHouse even when free limit exceeded
    // This allows tracking request volume for exceeded orgs
    // We just skip S3 body storage for non-PTB exceeded requests

    const { body: rawResponseBody, endTime: responseEndTime } =
      await this.response.getResponseBody();

    // Extract usage and model from response body (needed for cases where body isn't stored)
    let extractedUsage: {
      prompt_tokens?: number;
      completion_tokens?: number;
      prompt_cache_read_tokens?: number;
      prompt_cache_write_tokens?: number;
      prompt_audio_tokens?: number;
      completion_audio_tokens?: number;
      reasoning_tokens?: number;
    } = {};
    let extractedModel: string | undefined;
    let failedToGetUsage = true;
    try {
      const responseText = rawResponseBody.join("");
      const parsedResponse = JSON.parse(responseText);
      extractedUsage = this.getDetailedUsage(parsedResponse);
      // Check if we actually got usage tokens
      failedToGetUsage =
        !extractedUsage.prompt_tokens && !extractedUsage.completion_tokens;
      // Extract model from response (OpenAI format)
      if (
        typeof parsedResponse === "object" &&
        parsedResponse !== null &&
        "model" in parsedResponse
      ) {
        extractedModel = (parsedResponse as { model?: string }).model;
      }
    } catch {
      // Parsing failed - Jawn will need to extract usage from the body
      failedToGetUsage = true;
    }

    // Skip S3 storage if:
    // 1. Free tier limit exceeded AND (not PTB OR we got usage successfully)
    //    - Non-PTB: always skip bodies
    //    - PTB with usage: skip bodies (we have what we need for billing)
    //    - PTB without usage: store bodies (Jawn needs to extract for billing)
    // 2. Both omit headers are set (but not if PTB failed to get usage)
    const skipS3ForFreeTier =
      freeLimitExceeded && (!isPassthroughBilling || !failedToGetUsage);
    const skipS3ForOmitHeaders =
      !(isPassthroughBilling && failedToGetUsage) &&
      requestHeaders?.omitHeaders?.omitRequest === true &&
      requestHeaders?.omitHeaders?.omitResponse === true;
    const skipS3Storage = skipS3ForFreeTier || skipS3ForOmitHeaders;

    // The env's mode, raised per organization by its canary stage (orgCutover.ts).
    const sinkMode: LogSinkMode = await sinkModeForOrg(
      db.experiential,
      authParams.organizationId
    );
    if (
      S3_ENABLED === "true" &&
      !skipS3Storage &&
      sinkMode !== "experiential"
    ) {
      try {
        const providerResponse = rawResponseBody.join("");
        const openAIResponse =
          await this.normalizedAIGatewayResponse(providerResponse);

        const s3Result =
          await db.requestResponseManager.storeRequestResponseRaw({
            organizationId: authParams.organizationId,
            requestId: this.request.requestId,
            requestBodyBuffer: this.request.requestBodyBuffer,
            providerResponse,
            openAIResponse,
          });

        if (s3Result.error) {
          console.error(
            `Error storing request response in S3: ${s3Result.error}`
          );
        }
      } catch (e) {
        console.error("Error preparing S3 payload:", e);
      }
    }

    const endTime = this.timing.endTime ?? responseEndTime;
    let timeToFirstToken: number | undefined =
      (await this.timing.timeToFirstToken()) ?? undefined;
    if (Number.isNaN(timeToFirstToken)) {
      timeToFirstToken = undefined;
    }

    const cacheReferenceId =
      cacheSettings?.shouldReadFromCache && cachedHeaders
        ? cachedHeaders.get("Helicone-Id")
        : DEFAULT_UUID;

    let gatewayProvider: ModelProviderName | undefined;
    let gatewayModel: string | undefined;
    let aiGatewayBodyMapping: BodyMappingType | undefined;
    if (this.request.attempt?.source && this.request.attempt?.endpoint) {
      const sourceParts = this.request.attempt?.source.split("/");
      const model = sourceParts[0];
      const provider = sourceParts[1];

      gatewayProvider = provider as ModelProviderName;
      gatewayModel = model as string;
      aiGatewayBodyMapping =
        this.request.attempt?.endpoint.userConfig?.gatewayMapping ?? "OPENAI";
    }

    const kafkaMessage: MessageData = {
      id: this.request.requestId,
      // SECRET IN TRANSIT: this is the caller's raw Helicone credential (API
      // key, proxy key or customer-portal key). Jawn's log consumer
      // (valhalla/jawn/src/lib/handlers/AuthenticationHandler.ts) still
      // re-authenticates every message from it, so it cannot be replaced by a
      // key id/hash + org id until Jawn accepts that shape. Never log this
      // message body; the queue must be treated as secret-bearing.
      authorization: requestHeaders.heliconeAuthV2.token,
      heliconeMeta: {
        modelOverride: requestHeaders.modelOverride ?? undefined,
        omitRequestLog: requestHeaders.omitHeaders.omitRequest,
        omitResponseLog: requestHeaders.omitHeaders.omitResponse,
        webhookEnabled: requestHeaders.webhookEnabled,
        // SECRET IN TRANSIT: Jawn's PostHogHandler / LytixHandler use these
        // caller-supplied keys to forward events, so they must stay raw.
        posthogApiKey: requestHeaders.posthogKey ?? undefined,
        lytixKey: requestHeaders.lytixKey ?? undefined,
        lytixHost: requestHeaders.lytixHost ?? undefined,
        posthogHost: requestHeaders.posthogHost ?? undefined,
        heliconeManualAccessKey:
          requestHeaders.heliconeManualAccessKey ?? undefined,
        promptId: this.request.prompt2025Settings.promptId,
        promptVersionId: this.request.prompt2025Settings.promptVersionId,
        promptInputs: this.request.prompt2025Settings.promptInputs,
        promptEnvironment: this.request.prompt2025Settings.environment,
        isPassthroughBilling: this.request.escrowInfo ? true : false,
        gatewayProvider: gatewayProvider ?? undefined,
        gatewayModel: gatewayModel ?? undefined,
        providerModelId:
          this.request.attempt?.endpoint.providerModelId ?? undefined,
        stripeCustomerId: requestHeaders.stripeCustomerId ?? undefined,
        aiGatewayBodyMapping: aiGatewayBodyMapping ?? undefined,
        // Pass freeLimitExceeded to Jawn so it knows bodies may not be in S3
        freeLimitExceeded: freeLimitExceeded ? true : undefined,
      },
      log: {
        request: {
          id: this.request.requestId,
          userId: this.request.userId ?? "",
          promptId:
            this.request.promptSettings.promptMode === "production"
              ? this.request.promptSettings.promptId
              : "",
          cacheReferenceId: cacheReferenceId ?? DEFAULT_UUID,
          cacheEnabled: requestHeaders.cacheHeaders.cacheEnabled ?? undefined,
          cacheSeed: requestHeaders.cacheHeaders.cacheSeed ?? undefined,
          cacheBucketMaxSize:
            requestHeaders.cacheHeaders.cacheBucketMaxSize ?? undefined,
          cacheControl: requestHeaders.cacheHeaders.cacheControl ?? undefined,
          promptVersion: this.request.promptSettings.promptVersion,
          properties: this.request.properties,
          heliconeApiKeyId: authParams.heliconeApiKeyId, // If undefined, proxy key id must be present
          heliconeProxyKeyId: this.request.heliconeProxyKeyId ?? undefined,
          targetUrl: redactSecretsFromUrl(this.request.targetUrl),
          provider: this.request.provider,
          bodySize: await this.request.requestBodyBuffer.bodyLength(),
          path: redactSecretsFromUrl(this.request.path),
          threat: this.request.threat ?? undefined,
          countryCode: this.request.country_code ?? undefined,
          requestCreatedAt: this.request.startTime ?? new Date(),
          isStream: this.request.isStream,
          heliconeTemplate: this.request.heliconeTemplate ?? undefined,
          requestReferrer: this.request.requestReferrer ?? undefined,
          experimentColumnId:
            requestHeaders.experimentHeaders.columnId ?? undefined,
          experimentRowIndex:
            requestHeaders.experimentHeaders.rowIndex ?? undefined,
        },

        response: {
          id: this.response.responseId,
          status: await this.response.status(),
          bodySize: rawResponseBody.length,
          timeToFirstToken,
          responseCreatedAt: endTime,
          delayMs: endTime.getTime() - this.timing.startTime.getTime(),
          cachedLatency:
            cacheReferenceId == DEFAULT_UUID
              ? 0
              : (() => {
                  try {
                    return Number(
                      cachedHeaders?.get("Helicone-Cache-Latency") ?? 0
                    );
                  } catch {
                    return 0;
                  }
                })(),
          cost: this.response.cost,
          promptTokens: extractedUsage.prompt_tokens,
          completionTokens: extractedUsage.completion_tokens,
          promptCacheReadTokens: extractedUsage.prompt_cache_read_tokens,
          promptCacheWriteTokens: extractedUsage.prompt_cache_write_tokens,
          promptAudioTokens: extractedUsage.prompt_audio_tokens,
          completionAudioTokens: extractedUsage.completion_audio_tokens,
          reasoningTokens: extractedUsage.reasoning_tokens,
          model: extractedModel,
        },
      },
    };

    if (sinkMode === "experiential" || sinkMode === "both") {
      const delivery = this.sendExperiential(db.experiential!, kafkaMessage, {
        organizationId: authParams.organizationId,
        rawResponse: rawResponseBody.join(""),
        responseEndTime: endTime,
        // A cache hit never uploads (the cached call passes S3_ENABLED=false):
        // jawn's consumer reads the referenced request's bodies instead
        // (S3ReaderHandler), which are this request and the cached response
        // in hand here, so Experiential's copy carries them too.
        skipBodies: experientialSkipsBodies({
          skipS3Storage,
          s3Enabled: S3_ENABLED === "true",
          cacheReferenceId,
        }),
        percentLog: org.data.percentLog ?? 100_000,
        forConsumer: sinkMode === "experiential",
      });
      if (sinkMode === "experiential") {
        await delivery;
        // The body buffer is done with (the S3 path deletes it after its upload).
        await this.request.requestBodyBuffer.delete();
        return ok(null);
      }
      // Shadow ("both"): Helicone's own SQS log goes first and never waits for
      // ours. Ours already runs (bounded: 12 s of POSTs, then the fallback
      // queue) and is awaited after, so a slow or hanging ingest can neither
      // delay nor, through the 30 s waitUntil cut, cancel Helicone's current
      // logging (verify 3, 2026-12-09: the serial await put it at risk).
      const shadow = delivery.catch((e) =>
        console.error("Experiential shadow log failed:", e)
      );
      if (orgRateLimit) {
        db.producer.setLowerPriority();
      }
      await db.producer.sendMessage(kafkaMessage);
      await shadow;
      return ok(null);
    }

    if (orgRateLimit) {
      console.log(
        `Setting lower priority for org ${authParams.organizationId} because of rate limit`
      );
      db.producer.setLowerPriority();
    }

    await db.producer.sendMessage(kafkaMessage);
    return ok(null);
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  tryParseBody(body: string, bodyType: "request" | "response"): any {
    try {
      return JSON.parse(body);
    } catch (e) {
      console.error(`Error parsing ${bodyType} body: ${e}`);
      return {
        helicone_error: `error parsing ${bodyType} body: ${e}`,
        parse_response_error: e,
        body: body,
      };
    }
  }

  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  omitBody(omitBody: boolean, body: any, model: string): any {
    return omitBody
      ? {
          model: model,
        }
      : body;
  }

  calculateModel(
    requestModel: string | null,
    responseModel: string | null,
    modelOverride: string | null
  ): string {
    return modelOverride ?? responseModel ?? requestModel ?? "not-found";
  }
}
