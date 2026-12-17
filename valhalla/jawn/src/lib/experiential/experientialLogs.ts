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
  consumerMessage,
  postLogs,
  postWithRetry,
  redeliveryDelaySeconds,
  withoutBodies,
} from "@helicone-package/cost/experiential/heliconeLog";
import { dbExecute } from "../shared/db/dbExecute";
import { meterAsyncLogBeforeCutover } from "./asyncLogMeter";
import { computeLogMetrics } from "@helicone-package/cost/experiential/logMetrics";
import { KafkaMessageContents } from "../handlers/HandlerContext";
import {
  logSizeBytes,
  processLogBodies,
} from "../shared/bodyProcessors/processLogBodies";

/**
 * ``LOG_SINK`` for jawn's async-log routes, as the worker reads it: "sqs" (the
 * default: S3 upload plus queue message), "both" (that, then the same log to
 * Experiential's ingest as a shadow; the queue path stays authoritative, so
 * async logs follow the worker's shadow then switch steps), "experiential"
 * (the ingest only). Anything else is refused at boot (index.ts).
 */
export type LogSinkMode = "sqs" | "both" | "experiential";

export function logSinkMode(
  env: NodeJS.ProcessEnv = process.env,
): LogSinkMode {
  const value = (env.LOG_SINK ?? "").trim().toLowerCase();
  if (value === "" || value === "sqs") {
    return "sqs";
  }
  if (value === "both" || value === "experiential") {
    return value;
  }
  throw new Error(`Unknown LOG_SINK: ${value}`);
}

/** Whether async logs go to Experiential's ingest at all ("both" or "experiential"). */
export function experientialLogsEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  return logSinkMode(env) !== "sqs";
}

export class ExperientialDeliveryError extends Error {}

/** The wire log of one async log (pure; exported for tests). */
export async function buildExperientialLog(
  message: KafkaMessageContents,
  organizationId: string,
  bodies: { request: string; response: string },
  forConsumer = false,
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
    // Not also on Helicone's queue: jawn's consumer on Experiential's side runs
    // this log's side effects (webhooks, PostHog, evaluators, ...).
    consumer_message: forConsumer ? consumerMessage(message) : undefined,
  };
}

// jawn answers its routes within 10 s (setRouteTimeout), so the live POSTs get
// this much in all before the log is parked in the outbox.
export const LIVE_DELIVERY_BUDGET_MS = 6_000;
// The outbox drain: rows claimed per pass, the claim's lease, the backoff cap.
export const OUTBOX_BATCH = 20;
export const OUTBOX_LEASE_SECONDS = 60;
export const OUTBOX_MAX_BACKOFF_SECONDS = 15 * 60;

function ingestTarget() {
  return {
    EXPERIENTIAL_INGEST_URL: process.env.EXPERIENTIAL_INGEST_URL,
    EXPERIENTIAL_INGEST_SECRET: process.env.EXPERIENTIAL_INGEST_SECRET,
  };
}

/** A log the ingest refused on its own (413, 400), counted in a line alerts can read. */
function countDropped(log: HeliconeLog): void {
  console.error(
    `experiential_log_dropped request_id=${log.request_id} reason=refused source=jawn`,
  );
}

/** The outbox, as SQL (``dbExecute`` by default; tests pass their own). */
export type OutboxSql = <T>(
  query: string,
  parameters: unknown[],
) => Promise<{ data: T[] | null; error: string | null }>;

/**
 * Deliver one async log without the SDK call waiting on the ingest.
 *
 * Write-ahead: the log is first written to the durable outbox (Helicone's
 * Postgres), leased for OUTBOX_LEASE_SECONDS so the drain leaves it alone, and
 * the call returns. A bounded background send (at most BACKGROUND_SENDS at once
 * per process) then POSTs it and deletes the row; if that send fails, or the
 * process dies first, the row stays and the drain delivers it. So the request
 * waits for one INSERT, never for Experiential, and no log is held only in
 * memory. Where the outbox refuses the INSERT, the log is POSTed inline as
 * before, and the SDK call fails only when the log can be neither parked nor
 * delivered. A log the ingest refuses (413, 400) even without its bodies is
 * dropped and counted.
 *
 * ``shadow`` (LOG_SINK=both): the same log already went to Helicone's queue,
 * whose consumer meters it and runs its side effects; this copy only fills
 * Experiential's store, so it is not metered here, carries no consumer
 * message, and a failure to park or deliver is logged, never the SDK's error.
 */
export async function sendExperientialLog(
  message: KafkaMessageContents,
  organizationId: string,
  bodies: { request: string; response: string },
  sql: OutboxSql = dbExecute as OutboxSql,
  fetcher: typeof fetch = fetch,
  meter: (log: HeliconeLog) => Promise<unknown> = meterAsyncLogBeforeCutover,
  options: { shadow?: boolean } = {},
): Promise<void> {
  const shadow = options.shadow === true;
  const log = await buildExperientialLog(message, organizationId, bodies, !shadow);
  if (!shadow) {
    // A log created before the meter cutover is jawn's to meter, whatever
    // happens to its delivery (Experiential records it but never bills it).
    await meter(log);
  }
  // Text, not jsonb: jsonb refuses a \u0000 inside a body (review 1b W8).
  const parked = await sql<{ id: string }>(
    `INSERT INTO experiential_log_outbox
       (organization_id, request_id, payload_text, next_attempt_at)
     VALUES ($1, $2, $3, now() + make_interval(secs => $4))
     RETURNING id::text AS id`,
    [organizationId, log.request_id, JSON.stringify(log), OUTBOX_LEASE_SECONDS],
  );
  const id = parked.error === null ? parked.data?.[0]?.id : undefined;
  if (id !== undefined) {
    startBackgroundSend(log, id, sql, fetcher);
    return;
  }
  // The outbox did not take it: deliver inline, the call waits.
  const outcome = await deliverNow(log, fetcher);
  if (outcome === "delivered" || outcome === "dropped") {
    return;
  }
  const text = `Experiential log ingest did not take request ${log.request_id} (${outcome}) and it could not be parked`;
  if (shadow) {
    console.error(`experiential_log_dropped request_id=${log.request_id} reason=unparked source=jawn-shadow`);
    return;
  }
  throw new ExperientialDeliveryError(text);
}

type DeliveryOutcome = "delivered" | "dropped" | "failed";

/** POST one log inside LIVE_DELIVERY_BUDGET_MS, without its bodies if they are refused. */
async function deliverNow(
  log: HeliconeLog,
  fetcher: typeof fetch,
): Promise<DeliveryOutcome | "failed_without_bodies"> {
  const target = ingestTarget();
  const started = Date.now();
  let outcome = await postWithRetry(target, [log], fetcher, undefined, LIVE_DELIVERY_BUDGET_MS);
  if (outcome === "refused" && log.bodies) {
    // Refused for its size or shape (413, 400): the row travels on without the
    // bodies (review 1b W3).
    outcome = await postWithRetry(
      target,
      [withoutBodies(log, "too_large")],
      fetcher,
      undefined,
      Math.max(0, LIVE_DELIVERY_BUDGET_MS - (Date.now() - started)),
    );
    if (outcome !== "delivered" && outcome !== "refused") {
      return "failed_without_bodies";
    }
  }
  if (outcome === "delivered") {
    return "delivered";
  }
  if (outcome === "refused") {
    countDropped(log);
    return "dropped";
  }
  return "failed";
}

// Background sends in flight on this process; past the cap a parked log waits
// for the drain (it is already durable), so memory stays bounded.
export const BACKGROUND_SENDS = 64;
const backgroundSends = new Set<Promise<void>>();

/** Wait for this process's background sends (tests, graceful shutdown). */
export async function settleBackgroundSends(): Promise<void> {
  while (backgroundSends.size > 0) {
    await Promise.all(Array.from(backgroundSends));
  }
}

function startBackgroundSend(
  log: HeliconeLog,
  id: string,
  sql: OutboxSql,
  fetcher: typeof fetch,
): void {
  if (backgroundSends.size >= BACKGROUND_SENDS) {
    // Hand it to the drain now rather than after the lease.
    const handoff = sql(
      `UPDATE experiential_log_outbox SET next_attempt_at = now() WHERE id = $1::bigint`,
      [id],
    ).then(() => undefined, () => undefined);
    track(handoff);
    return;
  }
  track(
    (async () => {
      const outcome = await deliverNow(log, fetcher);
      if (outcome === "delivered" || outcome === "dropped") {
        await sql(`DELETE FROM experiential_log_outbox WHERE id = ANY($1::bigint[])`, [[id]]);
        return;
      }
      // Left for the drain, on its first backoff (and without bodies the
      // ingest already refused).
      await sql(
        `UPDATE experiential_log_outbox
            SET next_attempt_at = now() + make_interval(secs => $2),
                attempts = attempts + 1,
                payload_text = coalesce($3, payload_text)
          WHERE id = $1::bigint`,
        [
          id,
          outboxBackoffSeconds(1),
          outcome === "failed_without_bodies"
            ? JSON.stringify(withoutBodies(log, "too_large"))
            : null,
        ],
      );
    })().catch((error) =>
      console.error(`experiential_log_background_failed request_id=${log.request_id} error=${error}`),
    ),
  );
}

function track(work: Promise<void>): void {
  backgroundSends.add(work);
  void work.finally(() => backgroundSends.delete(work));
}

/**
 * One async log on the route's sink: "sqs" runs ``viaQueue`` (S3 upload plus
 * queue message) only; "experiential" posts to the ingest only; "both" starts
 * the ingest copy as a shadow, runs the queue path, then waits for the shadow
 * (the queue path never waits on the ingest and is the one that can fail the
 * call, as on the worker).
 */
export async function routeAsyncLog(
  mode: LogSinkMode,
  message: KafkaMessageContents,
  organizationId: string,
  bodies: { request: string; response: string },
  viaQueue: () => Promise<void>,
  send: typeof sendExperientialLog = sendExperientialLog,
): Promise<void> {
  if (mode === "sqs") {
    await viaQueue();
    return;
  }
  if (mode === "experiential") {
    await send(message, organizationId, bodies);
    return;
  }
  const shadowCopy = send(
    message,
    organizationId,
    bodies,
    undefined,
    undefined,
    undefined,
    { shadow: true },
  ).catch((error) =>
    console.error("Experiential shadow async log failed:", error),
  );
  try {
    await viaQueue();
  } finally {
    await shadowCopy;
  }
}

/**
 * The redelivery pause after ``attempts`` failed deliveries: the worker's
 * schedule (``redeliveryDelaySeconds``: 2, 4, 8 s, then 10 s to the 18th, then
 * doubling to 15 minutes), plus up to one drain interval.
 */
export function outboxBackoffSeconds(attempts: number): number {
  return Math.min(OUTBOX_MAX_BACKOFF_SECONDS, redeliveryDelaySeconds(attempts));
}

type OutboxRow = { id: string; payload: HeliconeLog; attempts: number };
type ClaimedRow = { id: string; payload: string | HeliconeLog; attempts: number };
// After this many failed deliveries a row stops being retried and is counted
// (an operator redrives it), so a permanent refusal never retries forever (W8).
export const OUTBOX_MAX_ATTEMPTS = 100;

/**
 * One drain pass: claim due rows (a lease, SKIP LOCKED, so replicas never share
 * one), POST them together, delete what landed or was refused alone, and push
 * the rest back by their backoff. Returns how many rows it settled.
 */
export async function drainExperientialOutbox(
  sql: OutboxSql = dbExecute as OutboxSql,
  fetcher: typeof fetch = fetch,
): Promise<number> {
  const claimed = await sql<ClaimedRow>(
    `WITH due AS (
       SELECT id FROM experiential_log_outbox
        WHERE next_attempt_at <= now()
        ORDER BY next_attempt_at, id
        LIMIT $1
        FOR UPDATE SKIP LOCKED)
     UPDATE experiential_log_outbox o
        SET next_attempt_at = now() + make_interval(secs => $2), attempts = o.attempts + 1
       FROM due WHERE o.id = due.id
     RETURNING o.id::text AS id, coalesce(o.payload_text, o.payload::text) AS payload, o.attempts`,
    [OUTBOX_BATCH, OUTBOX_LEASE_SECONDS],
  );
  const rows: OutboxRow[] = (claimed.data ?? []).map((row) => ({
    ...row,
    payload:
      typeof row.payload === "string"
        ? (JSON.parse(row.payload) as HeliconeLog)
        : row.payload,
  }));
  if (rows.length === 0) {
    return 0;
  }
  const done: string[] = [];
  const later: OutboxRow[] = [];
  const settle = async (group: OutboxRow[]): Promise<void> => {
    const outcome = await postLogs(
      ingestTarget(),
      group.map((row) => row.payload),
      fetcher,
    );
    if (outcome === "refused" && group.length > 1) {
      const half = Math.ceil(group.length / 2);
      await settle(group.slice(0, half));
      await settle(group.slice(half));
      return;
    }
    for (const row of group) {
      if (outcome === "delivered") {
        done.push(row.id);
      } else if (outcome === "refused" && row.payload.bodies) {
        await settle([{ ...row, payload: withoutBodies(row.payload, "too_large") }]);
      } else if (outcome === "refused") {
        countDropped(row.payload);
        done.push(row.id);
      } else {
        later.push(row);
      }
    }
  };
  await settle(rows);
  if (done.length > 0) {
    await sql(
      `DELETE FROM experiential_log_outbox WHERE id = ANY($1::bigint[])`,
      [done],
    );
  }
  for (const row of later) {
    if (row.attempts >= OUTBOX_MAX_ATTEMPTS) {
      console.error(
        `experiential_log_dead request_id=${row.payload.request_id} attempts=${row.attempts}`,
      );
      await sql(
        `UPDATE experiential_log_outbox SET next_attempt_at = 'infinity'
          WHERE id = $1::bigint`,
        [row.id],
      );
      continue;
    }
    await sql(
      `UPDATE experiential_log_outbox
          SET next_attempt_at = now() + make_interval(secs => $2)
        WHERE id = $1::bigint`,
      [row.id, outboxBackoffSeconds(row.attempts)],
    );
  }
  return done.length;
}

let draining = false;

/** Drain the outbox every few seconds in this process (one pass at a time). */
export function startExperientialOutboxDrain(everyMs = 5_000): NodeJS.Timeout {
  return setInterval(() => {
    if (draining) {
      return;
    }
    draining = true;
    drainExperientialOutbox()
      .catch((error) =>
        console.error(`Experiential outbox drain failed: ${error}`),
      )
      .finally(() => {
        draining = false;
      });
  }, everyMs);
}
