/**
 * jawn's async-log routes (/v1/trace/custom/..., /v1/trace/log, /v1/trace/log-python)
 * into Experiential's log ingest, instead of an S3 body upload plus a queue message.
 *
 * On with LOG_SINK=experiential (EXPERIENTIAL_INGEST_URL and
 * EXPERIENTIAL_INGEST_SECRET set). The log carries jawn's derived numbers
 * (@helicone-package/cost/experiential/logMetrics, the same code the worker
 * runs) and the raw bodies. Delivery retries a 5xx, 429 or network error four
 * times; after that the call throws, so the SDK's request fails visibly instead
 * of the log being dropped (the old path dropped a log only SQS refused).
 */
import {
  HeliconeLog,
  LOG_BODY_BUDGET_BYTES,
  StorageNote,
  postWithRetry,
  withoutBodies,
} from "@helicone-package/cost/experiential/heliconeLog";
import { computeLogMetrics } from "@helicone-package/cost/experiential/logMetrics";
import { KafkaMessageContents } from "../handlers/HandlerContext";
import {
  logSizeBytes,
  processLogBodies,
} from "../shared/bodyProcessors/processLogBodies";

export function experientialLogsEnabled(): boolean {
  return (process.env.LOG_SINK ?? "").trim().toLowerCase() === "experiential";
}

export class ExperientialDeliveryError extends Error {}

/** The wire log of one async log (pure; exported for tests). */
export async function buildExperientialLog(
  message: KafkaMessageContents,
  organizationId: string,
  bodies: { request: string; response: string },
): Promise<HeliconeLog> {
  const { request, response } = message.log;
  const meta = message.heliconeMeta;
  const size = bodies.request.length + bodies.response.length;
  const withBodies = size <= LOG_BODY_BUDGET_BYTES;
  const omitRequest = meta.omitRequestLog === true;
  const omitResponse = meta.omitResponseLog === true;
  let storageNote: StorageNote | undefined;
  if (!withBodies) {
    storageNote = "too_large";
  } else if (omitRequest && omitResponse) {
    storageNote = "omitted";
  }
  // What jawn's consumer would have computed from the S3 copy of these bodies.
  const processed = await processLogBodies({
    rawRequest: bodies.request,
    rawResponse: bodies.response,
    isStream: request.isStream,
    provider: request.provider,
    status: response.status,
    path: request.path,
    targetUrl: request.targetUrl,
    requestReferrer: request.requestReferrer,
    omitRequest,
    omitResponse,
    modelOverride: meta.modelOverride || undefined,
  });
  const usage = processed.usage ?? {};
  const metrics = await computeLogMetrics({
    requestText: bodies.request,
    responseText: bodies.response,
    isStream: request.isStream,
    provider: request.provider,
    path: request.path,
    targetUrl: request.targetUrl,
    modelOverride: meta.modelOverride || undefined,
    legacy: {
      model: processed.responseModel ?? response.model,
      prompt_tokens: usage.promptTokens ?? response.promptTokens,
      completion_tokens: usage.completionTokens ?? response.completionTokens,
      prompt_cache_write_tokens: usage.promptCacheWriteTokens,
      prompt_cache_read_tokens: usage.promptCacheReadTokens,
      prompt_audio_tokens: usage.promptAudioTokens,
      completion_audio_tokens: usage.completionAudioTokens,
    },
  });
  return {
    v: 1,
    region: process.env.AWS_REGION === "eu-west-1" ? "eu" : "us",
    helicone_org_id: organizationId,
    request_id: request.id,
    helicone_api_key_id:
      request.heliconeApiKeyId !== undefined
        ? String(request.heliconeApiKeyId)
        : undefined,
    request_created_at: new Date(request.requestCreatedAt).toISOString(),
    response_created_at: new Date(response.responseCreatedAt).toISOString(),
    status: response.status,
    model: metrics.model,
    provider: request.provider ?? "",
    target_url: request.targetUrl,
    path: request.path,
    user_id: request.userId || undefined,
    properties: request.properties ?? {},
    is_stream: request.isStream,
    delay_ms: Math.max(0, Math.round(response.delayMs ?? 0)),
    time_to_first_token_ms:
      response.timeToFirstToken !== undefined &&
      !Number.isNaN(Number(response.timeToFirstToken))
        ? Math.max(0, Math.round(Number(response.timeToFirstToken)))
        : undefined,
    response_id: response.id,
    omit_request: omitRequest,
    omit_response: omitResponse,
    usage: metrics.usage,
    cost_nano_usd: metrics.costNanoUsd,
    request_body_size: bodies.request.length,
    response_body_size: bodies.response.length,
    size_bytes: logSizeBytes(processed.requestBody, processed.responseBody),
    bodies:
      storageNote === undefined
        ? {
            request: omitRequest ? undefined : bodies.request,
            response: omitResponse ? undefined : bodies.response,
          }
        : undefined,
    storage_note: storageNote,
  };
}

/** Deliver one async log; throws when the ingest stays unreachable. */
export async function sendExperientialLog(
  message: KafkaMessageContents,
  organizationId: string,
  bodies: { request: string; response: string },
): Promise<void> {
  const log = await buildExperientialLog(message, organizationId, bodies);
  const target = {
    EXPERIENTIAL_INGEST_URL: process.env.EXPERIENTIAL_INGEST_URL,
    EXPERIENTIAL_INGEST_SECRET: process.env.EXPERIENTIAL_INGEST_SECRET,
  };
  let outcome = await postWithRetry(target, [log]);
  if (outcome === "refused" && log.bodies) {
    // Refused for its size or shape (413, 400): keep the request row without bodies.
    outcome = await postWithRetry(target, [withoutBodies(log, "too_large")]);
  }
  if (outcome !== "delivered") {
    throw new ExperientialDeliveryError(
      `Experiential log ingest did not take request ${log.request_id}: ${outcome}`,
    );
  }
}
