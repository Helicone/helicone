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
import { DBLoggable, dbLoggableRequestFromProxyRequest } from "../dbLogger/DBLoggable";
import { HeliconeProxyRequestMapper } from "../models/HeliconeProxyRequest";
import { RequestWrapper } from "../RequestWrapper";
import { getCacheSettings } from "../util/cache/cacheSettings";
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

  let captured: HeliconeLog | null = null;
  const org = input.org;
  const db = {
    dbWrapper: {
      getOrganization: async () =>
        org
          ? {
              data: { id: input.auth.organizationId, ...org },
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
  const { data: cacheSettings } = getCacheSettings(wrapper.getHeaders());
  const outcome = await loggable.useKafka(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    db as any,
    {
      organizationId: input.auth.organizationId,
      heliconeApiKeyId: input.auth.heliconeApiKeyId,
      tier: org?.tier ?? "unknown",
      accessDict: { cache: true },
      metaData: { allowNegativeBalance: false, creditLimit: 0 },
    },
    input.storeBodies ? "true" : "false",
    false,
    wrapper.heliconeHeaders,
    input.cachedHeaders ? new Headers(input.cachedHeaders) : undefined,
    cacheSettings ?? undefined
  );
  if (outcome.error !== null) {
    // The worker logs nothing for an unauthenticated request (no Helicone key).
    return null;
  }
  return captured;
}
