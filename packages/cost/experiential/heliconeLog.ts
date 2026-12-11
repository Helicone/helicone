/**
 * The Experiential log ingest's wire contract and its POST, shared by the
 * Cloudflare worker (every proxied request and the async-log routes) and jawn
 * (its /v1/trace routes). The platform side is explabs/helicone/log_ingest.py
 * (HeliconeLog) behind POST /api/helicone/ingest/v1/logs, authenticated by a
 * dedicated server secret. No caller secret is ever part of a log.
 */

export const INGEST_PATH = "/api/helicone/ingest/v1/logs";
// Names the batch's one Helicone organization so the ingest can share its
// decode slots fairly per org (platform helicone_ingest.ORG_HEADER). Sent only
// when every log of the batch belongs to that org; scheduling only, the body
// still names each log's org.
export const INGEST_ORG_HEADER = "X-Helicone-Organization-Id";

/** The batch's single org, or undefined when it mixes orgs (or is empty). */
export function batchOrg(logs: HeliconeLog[]): string | undefined {
  const org = logs[0]?.helicone_org_id;
  return org && logs.every((log) => log.helicone_org_id === org)
    ? org
    : undefined;
}
export const RETRY_DELAYS_MS = [250, 1000, 3000];
// Each POST is abandoned after this long and counts as retryable: a hung
// connection must not use up the request's waitUntil budget before the log
// is parked (review H7, 2026-12-09).
export const POST_TIMEOUT_MS = 10_000;

// The redelivery schedule of a log that could not be delivered live (the
// worker's fallback queue and jawn's outbox): 2, 4 and 8 s, then every 10 s up
// to the 18th delivery (about 2.7 minutes of outage), so a log parked during an
// outage of a few minutes is sent again within 10 s of its end. Verify 4
// (preview pr-903800, 2026-12-09): with 5 s doubling to 30 s, a 2 minute S3
// block left rows 39 to 67 s late after the bucket came back. From the 19th
// delivery it doubles from 30 s to 15 minutes, so 100 deliveries still cover
// about 19 hours before the dead-letter queue (14 days' retention).
export const RETRY_FIRST_SECONDS = [2, 4, 8] as const;
export const RETRY_FAST_SECONDS = 10;
export const RETRY_FAST_DELIVERIES = 18;
export const RETRY_SLOW_BASE_SECONDS = 30;
export const RETRY_MAX_SECONDS = 15 * 60;

/** The wait before the next delivery of a log already delivered ``attempts`` times. */
export function redeliveryDelaySeconds(attempts: number): number {
  const index = Math.max(1, attempts) - 1;
  if (index < RETRY_FIRST_SECONDS.length) {
    return RETRY_FIRST_SECONDS[index];
  }
  if (attempts <= RETRY_FAST_DELIVERIES) {
    return RETRY_FAST_SECONDS;
  }
  const doublings = Math.min(attempts - RETRY_FAST_DELIVERIES - 1, 10);
  return Math.min(RETRY_MAX_SECONDS, RETRY_SLOW_BASE_SECONDS * 2 ** doublings);
}
const GZIP_ABOVE_BYTES = 64 * 1024;
// The platform keeps at most 5 MiB of bodies per log (log_ingest.LOG_BODY_BUDGET_BYTES).
export const LOG_BODY_BUDGET_BYTES = 5 * 1024 * 1024;

export type StorageNote =
  | "experiential"
  | "not_stored_exceeded_free"
  | "omitted"
  | "too_large"
  | "not_stored_private"
  | "none";

export interface HeliconeLogBodies {
  request?: string;
  response?: string;
  response_normalized?: string;
  request_native?: string;
}

/** The wire contract (platform explabs/helicone/log_ingest.py HeliconeLog). */
export interface HeliconeLog {
  v: 1;
  region: "us" | "eu";
  helicone_org_id: string;
  request_id: string;
  helicone_api_key_id?: string;
  helicone_proxy_key_id?: string;
  sampled_out?: boolean;
  // An AI Gateway attempt: its order (0 first) and whether it was the final one.
  // Helicone logged every forwarded attempt as its own rmt row; Experiential keeps
  // the final one as the request and earlier ones in their own table.
  attempt_index?: number;
  attempt_final?: boolean;
  request_created_at: string;
  response_created_at?: string;
  status: number;
  model: string;
  provider: string;
  target_url?: string;
  path?: string;
  user_id?: string;
  properties: Record<string, string>;
  is_stream?: boolean;
  country_code?: string;
  threat?: boolean;
  request_referrer?: string;
  delay_ms?: number;
  time_to_first_token_ms?: number;
  cached_latency_ms?: number;
  response_id?: string;
  cache_enabled?: boolean;
  cache_reference_id?: string;
  prompt_id?: string;
  prompt_version?: string;
  prompt_inputs?: Record<string, unknown>;
  prompt_environment?: string;
  passthrough_billing?: boolean;
  body_mapping?: string;
  gateway_provider?: string;
  gateway_model?: string;
  provider_model_id?: string;
  webhook_enabled?: boolean;
  free_limit_exceeded?: boolean;
  omit_request?: boolean;
  omit_response?: boolean;
  usage?: {
    prompt_tokens: number;
    completion_tokens: number;
    prompt_cache_read_tokens: number;
    prompt_cache_write_tokens: number;
    prompt_audio_tokens: number;
    completion_audio_tokens: number;
    reasoning_tokens: number;
  };
  cost_nano_usd?: number;
  request_body_size?: number;
  response_body_size?: number;
  // jawn's size_bytes: UTF-8 bytes of JSON.stringify({b1, b2}) over the processed
  // request and assembled response (Helicone's bytes_sum Stripe meter).
  size_bytes?: number;
  bodies?: HeliconeLogBodies;
  storage_note?: StorageNote;
  // Helicone's queue message for this log, for jawn's log consumer on
  // Experiential's side (webhooks, PostHog, Segment, online evals, the Stripe
  // integration, prompt inputs, the free-tier check). Set only when this log
  // is NOT also sent to Helicone's SQS (LOG_SINK=experiential), so each log's
  // side effects run once. Never carries the caller's credential.
  consumer_message?: ConsumerMessage;
}

/** Helicone's queue message (KafkaMessageContents) minus the caller's credentials. */
export interface ConsumerMessage {
  heliconeMeta: Record<string, unknown>;
  log: {
    request: Record<string, unknown>;
    response: Record<string, unknown>;
  };
}

/**
 * The consumer copy of a queue message: ``authorization`` (the caller's Helicone
 * key) and ``heliconeManualAccessKey`` are dropped; the consumer resolves the
 * organization from the log instead of re-authenticating the key.
 */
export function consumerMessage(message: {
  heliconeMeta: object;
  log: { request: object; response: object };
}): ConsumerMessage {
  const { heliconeManualAccessKey: _manual, ...meta } =
    message.heliconeMeta as Record<string, unknown>;
  return {
    heliconeMeta: meta,
    log: {
      request: { ...(message.log.request as Record<string, unknown>) },
      response: { ...(message.log.response as Record<string, unknown>) },
    },
  };
}

/**
 * "refused": the ingest refused the whole POST for its size (413) or its shape
 * (400). Retrying the same batch cannot succeed, but a smaller batch, or each
 * log alone, can (the fallback consumer splits it); "permanent" is any other
 * 4xx (a wrong secret, ingest off for good), which no split fixes.
 */
export type PostOutcome = "delivered" | "retryable" | "refused" | "permanent";

export interface IngestTarget {
  EXPERIENTIAL_INGEST_URL?: string;
  EXPERIENTIAL_INGEST_SECRET?: string;
}

export type Sleep = (ms: number) => Promise<void>;
export const defaultSleep: Sleep = (ms) =>
  new Promise((resolve) => setTimeout(resolve, ms));

export function withoutBodies(
  log: HeliconeLog,
  note: StorageNote,
): HeliconeLog {
  const { bodies: _bodies, prompt_inputs: _inputs, ...rest } = log;
  return { ...rest, storage_note: note };
}

/** A batch's POST body, encoded once and reused by every retry (review 1b W4). */
export interface EncodedLogs {
  body: BodyInit;
  gzip: boolean;
}

/** Encode a batch once: the JSON, gzipped when large. */
export async function encodeLogs(logs: HeliconeLog[]): Promise<EncodedLogs> {
  return encode(JSON.stringify({ logs }));
}

async function encode(
  payload: string,
): Promise<{ body: BodyInit; gzip: boolean }> {
  if (
    payload.length < GZIP_ABOVE_BYTES ||
    typeof CompressionStream === "undefined"
  ) {
    return { body: payload, gzip: false };
  }
  const stream = new Blob([payload])
    .stream()
    .pipeThrough(new CompressionStream("gzip"));
  return { body: await new Response(stream).arrayBuffer(), gzip: true };
}

/** One POST of a batch; never throws. */
export async function postLogs(
  env: IngestTarget,
  logs: HeliconeLog[],
  fetcher: typeof fetch = fetch,
  timeoutMs: number = POST_TIMEOUT_MS,
  encoded?: EncodedLogs,
): Promise<PostOutcome> {
  if (!env.EXPERIENTIAL_INGEST_URL || !env.EXPERIENTIAL_INGEST_SECRET) {
    console.error(
      "Experiential ingest is not configured (EXPERIENTIAL_INGEST_URL/_SECRET)",
    );
    return "retryable";
  }
  const org = batchOrg(logs);
  try {
    const { body, gzip } = encoded ?? (await encodeLogs(logs));
    const response = await fetcher(
      `${env.EXPERIENTIAL_INGEST_URL.replace(/\/$/, "")}${INGEST_PATH}`,
      {
        method: "POST",
        signal: AbortSignal.timeout(timeoutMs),
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${env.EXPERIENTIAL_INGEST_SECRET}`,
          ...(gzip ? { "Content-Encoding": "gzip" } : {}),
          ...(org ? { [INGEST_ORG_HEADER]: org } : {}),
        },
        body,
      },
    );
    if (response.ok) {
      const result = (await response.json().catch(() => null)) as {
        rejected?: { index: number; error: string }[];
      } | null;
      for (const rejection of result?.rejected ?? []) {
        // A per-log refusal inside a 200 is a lost log, counted like every
        // other drop (review 1b W2). Content-free: the id and the code only.
        console.error(
          `experiential_log_dropped request_id=${logs[rejection.index]?.request_id} reason=${rejection.error}`,
        );
      }
      return "delivered";
    }
    if (
      response.status === 408 ||
      response.status === 429 ||
      response.status >= 500
    ) {
      return "retryable";
    }
    console.error(
      `Experiential ingest refused a batch of ${logs.length}: HTTP ${response.status}`,
    );
    return response.status === 413 || response.status === 400
      ? "refused"
      : "permanent";
  } catch (error) {
    console.error(`Experiential ingest unreachable: ${error}`);
    return "retryable";
  }
}

/**
 * POST with retries; the outcome after the last attempt.
 *
 * ``budgetMs`` bounds the whole call, attempts and pauses together: no attempt
 * starts once the budget is spent, and each attempt's timeout is cut to what
 * is left. The worker's live path passes one so it always reaches its fallback
 * queue inside the request's waitUntil window (a hung POST used to outlive the
 * window and the log was lost with nothing parked: preview pr-903800 verify 2,
 * check 5, 2026-12-09). None keeps four attempts of ``POST_TIMEOUT_MS`` each.
 */
export async function postWithRetry(
  env: IngestTarget,
  logs: HeliconeLog[],
  fetcher: typeof fetch = fetch,
  sleep: Sleep = defaultSleep,
  budgetMs?: number,
  now: () => number = Date.now,
): Promise<PostOutcome> {
  const deadline = budgetMs === undefined ? undefined : now() + budgetMs;
  const left = () =>
    deadline === undefined ? POST_TIMEOUT_MS : Math.min(POST_TIMEOUT_MS, deadline - now());
  const encoded = await encodeLogs(logs);
  let outcome = await postLogs(env, logs, fetcher, left(), encoded);
  for (const delay of RETRY_DELAYS_MS) {
    if (outcome !== "retryable") {
      return outcome;
    }
    if (deadline !== undefined && now() + delay + MIN_ATTEMPT_MS > deadline) {
      return outcome;
    }
    await sleep(delay);
    outcome = await postLogs(env, logs, fetcher, left(), encoded);
  }
  return outcome;
}

// An attempt is not started with less than this left of a budget.
const MIN_ATTEMPT_MS = 1_000;

/** Whether a log's bodies may be sent at all (the platform drops more than 5 MiB). */
export function bodiesWithinBudget(sizes: number[]): boolean {
  return (
    sizes.reduce((total, size) => total + size, 0) <= LOG_BODY_BUDGET_BYTES
  );
}
