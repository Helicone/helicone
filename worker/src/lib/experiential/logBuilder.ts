/**
 * Build the exact HeliconeLog the worker would have sent for one finished
 * request, without serving it.
 *
 * Experiential's Helicone proxy service (platform `explabs/helicone/proxy_app.py`)
 * serves Helicone's hostnames after the worker is retired. It forwards the
 * request itself and then asks this builder, running as a sidecar in the same
 * pod, for the log. The builder runs the worker's OWN code on the request and
 * response it is given: RequestWrapper (header facts, properties, user id,
 * prompt and session headers), HeliconeProxyRequestMapper (stream detection,
 * request id, target), and DBLoggable.useKafka -> sendExperiential (jawn's body
 * processors, computeLogMetrics, the storage rules, consumerMessage). The log is
 * captured through ExperientialLogEnv.deliver instead of being posted, so the
 * rows, the cost and every side effect match what the worker writes today.
 *
 * Inputs never carry a provider key: the proxy replaces Authorization,
 * x-api-key and api-key with a placeholder before calling, and passes the
 * caller's Helicone key only as a fixed placeholder (the log needs its presence,
 * never its value; the org comes from `auth`).
 */
import { Provider } from "@helicone-package/llm-mapper/types";
import { Attempt, AttemptFinality, EscrowInfo } from "../ai-gateway/types";
import {
  DBLoggable,
  dbLoggableRequestFromAsyncLogModel,
  dbLoggableRequestFromProxyRequest,
} from "../dbLogger/DBLoggable";
import { HeliconeProxyRequestMapper } from "../models/HeliconeProxyRequest";
import { RequestWrapper } from "../RequestWrapper";
import { CacheSettings, getCacheSettings } from "../util/cache/cacheSettings";
import { parseJSXObject } from "@helicone/prompts";
import { TemplateWithInputs } from "@helicone/prompts/dist/objectParser";
import { HeliconeHeaders } from "../models/HeliconeHeaders";
import { AsyncLogModel, validateAsyncLogModel } from "../models/AsyncLog";
import { mergeHeaders } from "../managers/AsyncLogManager";
import type { HeliconeLog, IngestEnv } from "./ExperientialLogSink";

export interface LogBuildInput {
  auth: {
    organizationId: string;
    heliconeApiKeyId?: number;
    heliconeProxyKeyId?: string;
  };
  // The org's logging facts (organizationOrDefault); null logs with its defaults.
  org: {
    tier: string;
    percentLog: number;
    freeLimitExceeded: string | null;
  } | null;
  request: {
    url: string; // the caller's URL on the Helicone host, query included
    method: string;
    headers: [string, string][];
    body: string | null;
    startTime: string; // ISO with milliseconds
    apiBase: string; // the origin the request was forwarded to
    provider: Provider;
    countryCode: string | null;
    requestReferrer: string | null;
    threat: boolean | null;
    // Properties the worker injects at runtime (Helicone-Rate-Limit-Status).
    extraProperties: Record<string, string>;
    // The generate route's prompt inputs (forwardRequestWrapper.setPromptInputs).
    promptInputs?: Record<string, string> | null;
  };
  response: {
    status: number;
    headers: [string, string][];
    chunks: string[];
    endTime: string;
    timeToFirstTokenMs: number | null;
    // "done", or how the stream ended early: "cancel" (client left), "timeout".
    endReason: "done" | "cancel" | "timeout" | "error";
  };
  // The cached response's headers when the answer came from the cache.
  cachedHeaders: [string, string][] | null;
  // false for a cache hit (the worker passes S3_ENABLED "false" there).
  storeBodies: boolean;
  // Each target of a Helicone-Fallbacks request is its own attempt log.
  fallback: { index: number; final: boolean } | null;
  // An AI Gateway attempt (or, for the error record, the last attempt the
  // gateway set): the facts SimpleAIGateway puts on the request wrapper.
  gateway?: {
    source: string; // "model/provider/byok|ptb[/uid]"
    provider: string; // the endpoint's ModelProviderName
    providerModelId: string;
    authType: "byok" | "ptb";
    bodyMapping: string; // userConfig.gatewayMapping
    responseFormat: string | null; // modelConfig.responseFormat
    attemptIndex: number | null; // null for the error record
    final: boolean;
    costUsd: number | null; // the attempt's price (DBLoggable response.cost)
    originalOpenAIRequest: string | null;
  } | null;
}

// ProxyRequestHandler.getStatus: how a stream ended maps onto Helicone's status.
function streamStatus(status: number, reason: LogBuildInput["response"]["endReason"]): number {
  switch (reason) {
    case "done":
      return status;
    case "cancel":
      return -3;
    case "timeout":
      return -2;
    default:
      return -100;
  }
}

// The worker env fields RequestWrapper, the mapper and DBLoggable read. No
// binding is used on this path (vault keys are never sent to the builder).
function builderEnv(): Env {
  return {
    DATADOG_ENABLED: "false",
    VAULT_ENABLED: "false",
    VALHALLA_URL: "",
    S3_ENABLED: "true",
  } as unknown as Env;
}

export class LogBuildError extends Error {}

/** The log the worker would send for this request, or null when it sends none. */
export async function buildHeliconeLog(input: LogBuildInput): Promise<HeliconeLog | null> {
  const env = builderEnv();
  const method = input.request.method.toUpperCase();
  const request = new Request(input.request.url, {
    method,
    headers: new Headers(input.request.headers),
    body: method === "GET" || method === "HEAD" ? undefined : (input.request.body ?? undefined),
  });
  const wrapped = await RequestWrapper.create(request, env);
  if (wrapped.error !== null) {
    throw new LogBuildError(`request: ${wrapped.error}`);
  }
  const wrapper = wrapped.data;
  wrapper.setBaseURLOverride(input.request.apiBase);
  if (input.request.requestReferrer) {
    wrapper.setRequestReferrer(input.request.requestReferrer);
  }
  for (const [key, value] of Object.entries(input.request.extraProperties)) {
    wrapper.injectCustomProperty(key, value);
  }
  if (input.request.promptInputs) {
    wrapper.setPromptInputs(input.request.promptInputs);
  }
  const gateway = input.gateway ?? null;
  if (gateway) {
    if (gateway.originalOpenAIRequest !== null) {
      wrapper.requestBodyBuffer.setOriginalOpenAIRequest(gateway.originalOpenAIRequest);
    }
    let finality: AttemptFinality | undefined;
    if (gateway.attemptIndex !== null) {
      finality = new AttemptFinality(gateway.attemptIndex);
      finality.resolve(gateway.final);
    }
    wrapper.setGatewayAttempt({
      source: gateway.source,
      authType: gateway.authType,
      endpoint: {
        provider: gateway.provider,
        providerModelId: gateway.providerModelId,
        userConfig: { gatewayMapping: gateway.bodyMapping },
        modelConfig: { responseFormat: gateway.responseFormat ?? undefined },
      },
      finality,
    } as unknown as Attempt);
  }
  if (input.fallback) {
    const finality = new AttemptFinality(input.fallback.index);
    finality.resolve(input.fallback.final);
    wrapper.setFallbackFinality(finality);
  }
  // A PTB attempt carries escrow info (DBLoggable reads only its presence:
  // passthrough_billing); the wallet hold itself is the AI gateway's.
  const escrow = gateway?.authType === "ptb" ? ({} as EscrowInfo) : undefined;
  const mapped = await new HeliconeProxyRequestMapper(
    wrapper,
    input.request.provider,
    env,
    escrow
  ).tryToProxyRequest();
  if (mapped.error !== null) {
    throw new LogBuildError(`mapper: ${mapped.error}`);
  }
  const proxyRequest = mapped.data;
  const startTime = new Date(input.request.startTime);
  proxyRequest.startTime = startTime;
  if (input.request.threat !== null) {
    proxyRequest.threat = input.request.threat;
  }
  // The worker reads country from request.cf; the proxy passes it in.
  const loggableRequest = dbLoggableRequestFromProxyRequest(proxyRequest, startTime);
  loggableRequest.country_code = input.request.countryCode;
  // A proxy-key request (setAuthorization set heliconeProxyKeyId on the wrapper);
  // the proxy resolved the key, so it passes the id in.
  if (input.auth.heliconeProxyKeyId) {
    loggableRequest.heliconeProxyKeyId = input.auth.heliconeProxyKeyId;
  }

  const endTime = new Date(input.response.endTime);
  const loggable = new DBLoggable({
    request: loggableRequest,
    response: {
      responseId: crypto.randomUUID(),
      getResponseBody: async () => ({ body: input.response.chunks, endTime }),
      responseHeaders: new Headers(input.response.headers),
      status: async () => streamStatus(input.response.status, input.response.endReason),
      omitLog: wrapper.heliconeHeaders.omitHeaders.omitResponse,
      cost: gateway?.costUsd ?? undefined,
    },
    timing: {
      startTime,
      timeToFirstToken: async () =>
        proxyRequest.isStream ? input.response.timeToFirstTokenMs : null,
    },
    tokenCalcUrl: "",
  });

  const { data: cacheSettings } = getCacheSettings(wrapper.getHeaders());
  return await captureLog(
    loggable,
    input.auth,
    input.org,
    wrapper.heliconeHeaders,
    input.storeBodies ? "true" : "false",
    input.cachedHeaders ? new Headers(input.cachedHeaders) : undefined,
    cacheSettings ?? undefined
  );
}

// DBLoggable.useKafka with the org facts given and the log captured, not posted.
async function captureLog(
  loggable: DBLoggable,
  auth: LogBuildInput["auth"],
  org: LogBuildInput["org"],
  heliconeHeaders: HeliconeHeaders,
  storeBodies: "true" | "false",
  cachedHeaders?: Headers,
  cacheSettings?: CacheSettings
): Promise<HeliconeLog | null> {
  let captured: HeliconeLog | null = null;
  const db = {
    dbWrapper: {
      getOrganization: async () =>
        org
          ? {
              data: { id: auth.organizationId, ...org },
              error: null,
            }
          : { data: null, error: "org facts not supplied" },
    },
    experiential: {
      mode: "experiential" as const,
      env: {} as IngestEnv,
      deliver: async (_env: IngestEnv, log: HeliconeLog) => {
        captured = log;
        return "delivered" as const;
      },
    },
  };
  const outcome = await loggable.useKafka(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    db as any,
    {
      organizationId: auth.organizationId,
      heliconeApiKeyId: auth.heliconeApiKeyId,
      tier: org?.tier ?? "unknown",
      accessDict: { cache: true },
      metaData: { allowNegativeBalance: false, creditLimit: 0 },
    },
    storeBodies,
    false,
    heliconeHeaders,
    cachedHeaders,
    cacheSettings
  );
  if (outcome.error !== null) {
    // The worker logs nothing for an unauthenticated request (no Helicone key).
    return null;
  }
  return captured;
}

// -- the manual logger (/custom/v1/log, /oai/v1/log, /anthropic/v1/log, /googleapis/v1/log) --

export interface AsyncLogRequest {
  url: string;
  method: string;
  // The caller's headers; credentials replaced by placeholders (presence only).
  headers: [string, string][];
  body: string; // the raw envelope {providerRequest, providerResponse, timing}
}

export type AsyncLogCheck =
  | { refusal: { status: number; body: string } }
  | { thrown: string }
  | { requestId: string; authError: string | null };

/**
 * AsyncLogManager.logAsync up to the log itself: the worker's synchronous
 * refusals, word for word, and the request id the log will carry.
 */
export async function checkAsyncLog(input: AsyncLogRequest): Promise<AsyncLogCheck> {
  const env = builderEnv();
  const wrapped = await RequestWrapper.create(
    new Request(input.url, {
      method: input.method,
      headers: new Headers(input.headers),
      body: input.body,
    }),
    env
  );
  if (wrapped.error !== null) {
    return { thrown: String(wrapped.error) };
  }
  const wrapper = wrapped.data;
  try {
    const model = await wrapper.unsafeGetJson<AsyncLogModel>();
    if (JSON.stringify(model).length > 10 * 1024 * 1024) {
      return { refusal: { status: 400, body: "Payload too large" } };
    }
    if (!wrapper.getAuthorization()) {
      return { refusal: { status: 401, body: "Unauthorized" } };
    }
    const [isValid, error] = validateAsyncLogModel(model);
    if (!isValid) {
      return { refusal: { status: 400, body: JSON.stringify({ error }) } };
    }
    const heliconeHeaders = new HeliconeHeaders(
      mergeHeaders(new Headers(model.providerRequest.meta), wrapper.headers)
    );
    const { error: authError } = await wrapper.auth();
    return {
      requestId: heliconeHeaders.requestId ?? crypto.randomUUID(),
      authError: authError ?? null,
    };
  } catch (error) {
    return { thrown: error instanceof Error ? error.message : String(error) };
  }
}

export interface AsyncLogBuildInput {
  auth: LogBuildInput["auth"];
  org: LogBuildInput["org"];
  provider: Provider;
  request: AsyncLogRequest & {
    receivedAt: string; // ISO with milliseconds
    countryCode: string | null;
  };
}

/** The log logAsync writes for one manual-logger call (the worker's own construction). */
export async function buildAsyncHeliconeLog(
  input: AsyncLogBuildInput
): Promise<HeliconeLog | null> {
  const env = builderEnv();
  const wrapped = await RequestWrapper.create(
    new Request(input.request.url, {
      method: input.request.method,
      headers: new Headers(input.request.headers),
      body: input.request.body,
    }),
    env
  );
  if (wrapped.error !== null) {
    throw new LogBuildError(`request: ${wrapped.error}`);
  }
  const wrapper = wrapped.data;
  const model = await wrapper.unsafeGetJson<AsyncLogModel>();
  const heliconeHeaders = new HeliconeHeaders(
    mergeHeaders(new Headers(model.providerRequest.meta), wrapper.headers)
  );
  let template: TemplateWithInputs | undefined;
  try {
    if (heliconeHeaders?.promptHeaders?.promptId) {
      template = parseJSXObject(model.providerRequest.json)?.templateWithInputs;
    }
  } catch {
    template = undefined;
  }
  const loggable = await dbLoggableRequestFromAsyncLogModel({
    requestWrapper: wrapper,
    env,
    asyncLogModel: model,
    providerRequestHeaders: heliconeHeaders,
    providerResponseHeaders: new Headers(model.providerResponse.headers),
    provider: input.provider,
    heliconeTemplate: template,
    receivedAt: new Date(input.request.receivedAt),
    countryCode: input.request.countryCode,
  });
  return await captureLog(loggable, input.auth, input.org, heliconeHeaders, "true");
}
