/**
 * Ship a finished request's log to Experiential's ingest endpoint instead of S3 + SQS.
 *
 * The old path uploaded the bodies to S3, sent one SQS message (carrying the
 * caller's raw Helicone credential) and let jawn's consumers parse, price and
 * write ClickHouse; a message that failed three sends was lost. Now the worker
 * derives jawn's numbers itself (logMetrics.ts) and POSTs one HeliconeLog to
 * `${EXPERIENTIAL_INGEST_URL}/api/helicone/ingest/v1/logs` with a dedicated
 * server secret. No caller secret crosses (PostHog/Lytix keys, the manual access
 * key and the Helicone credential stay here).
 *
 * Delivery:
 *   1. up to 4 POSTs (0.25 s, 1 s, 3 s backoff) inside a 12 s budget (each
 *      abandoned when the budget runs out, at most 10 s) on a timeout, network
 *      error, 408, 429 or 5xx; a 2xx is done (a per-log rejection is permanent
 *      and logged). A 413 or 400 is retried once with the bodies removed
 *      (storage_note "too_large"); a log refused even then is dropped and
 *      counted (`experiential_log_dropped`). Anything else is parked;
 *   2. then the bounded local fallback: the Cloudflare Queue FALLBACK_QUEUE,
 *      whose consumer (index.ts queue()) re-posts in batches of at most 8 MiB.
 *      A message that does not land is retried after 2, 4 and 8 s, then every
 *      10 s to its 18th delivery, then doubling to 15 min (about 19 hours over
 *      max_retries = 100), then moved to the dead-letter
 *      queue (wrangler.toml, fallback-queue-<env>-dlq). Only a log refused on
 *      its own (413, 400) is dropped; a 401, 403 or 404 is retried like a 5xx. A refused batch is split until each log is
 *      posted alone, so one bad log never costs the others. A log over the queue's 128 KB message
 *      limit parks its JSON in REQUEST_AND_RESPONSE_QUEUE_KV for 3 days and the
 *      message carries the key. If even that fails, the metadata alone is queued
 *      (bodies dropped, storage_note "too_large"), so the request row survives.
 *
 * One log per POST on the live path: a Worker may not share a pending promise
 * across requests, so cross-request batching would risk hung requests. The
 * fallback consumer batches (up to 50 messages, 8 MiB of JSON per POST).
 */

import { OrgStage, orgStage, sinkModeForStage } from "./orgCutover";
import {
  HeliconeLog,
  IngestTarget,
  PostOutcome,
  Sleep,
  defaultSleep,
  postLogs,
  postWithRetry,
  redeliveryDelaySeconds,
  withoutBodies,
} from "@helicone-package/cost/experiential/heliconeLog";

export * from "@helicone-package/cost/experiential/heliconeLog";

const QUEUE_MESSAGE_LIMIT = 100 * 1024;
// The fallback consumer's POST cap (JSON characters): the platform takes 16 MiB
// on the wire and 48 MiB inflated, and a parked log carries up to 5 MiB.
export const DRAIN_POST_LIMIT = 8 * 1024 * 1024;
// The live path's whole POST budget, well inside waitUntil's 30 s (the request's
// own logging work runs in the same window before this starts).
export const LIVE_DELIVERY_BUDGET_MS = 12_000;
// The consumer's retry delay: the shared redelivery schedule
// (``redeliveryDelaySeconds``: 2, 4, 8 s, then 10 s for the first 18
// deliveries, then doubling to 15 minutes; 100 deliveries cover about 19 hours).

/** The redelivery delay of a message that has been delivered ``attempts`` times. */
export function drainRetryDelay(attempts: number): number {
  return redeliveryDelaySeconds(attempts);
}
// A parked large log outlives the dead-letter queue's 14-day retention plus a
// week to redrive it (review 1b W1: a 3-day TTL acked a redriven message as
// expired).
export const KV_TTL_SECONDS = 21 * 24 * 3600;
// A KV write can read as a miss for about a minute at another location: a
// reference younger than the TTL that misses is retried, never acked.
export const KV_MISS_RETRY_SECONDS = 60;

export type LogSinkMode = "sqs" | "experiential" | "both";

/** `LOG_SINK`: "sqs" (default, the old S3 + SQS path), "experiential", or "both" (shadow). */
export function logSinkMode(env: Pick<Env, "LOG_SINK">): LogSinkMode {
  const value = (env.LOG_SINK ?? "").trim().toLowerCase();
  return value === "experiential" || value === "both" ? value : "sqs";
}

export interface IngestEnv extends IngestTarget {
  FALLBACK_QUEUE?: Queue;
  REQUEST_AND_RESPONSE_QUEUE_KV?: KVNamespace;
}

/** What DBLoggable needs to ship a log: the mode and the bindings. */
export interface ExperientialLogEnv {
  mode: LogSinkMode;
  env: IngestEnv;
  // The organization's canary stage (orgCutover.ts); unset keeps `mode` for all.
  orgStage?: (orgId: string) => Promise<OrgStage | null>;
  // Replaces deliverLog: the Experiential log builder (logBuilder.ts) captures
  // the assembled log instead of posting it. Unset everywhere in the worker.
  deliver?: (env: IngestEnv, log: HeliconeLog) => Promise<PostOutcome | "parked" | "lost">;
}

/** The worker env's Experiential log settings (EU env forces "sqs", see index.ts). */
export function experientialLogEnv(env: Env): ExperientialLogEnv {
  const kv = env.WALLET_KV;
  const orgStageRead =
    env.ORG_CUTOVER === "off" || !kv
      ? undefined
      : (orgId: string) => orgStage(kv, orgId);
  return { mode: logSinkMode(env), env, orgStage: orgStageRead };
}

/** The sink for one organization's log: the env mode, raised by its canary stage. */
export async function sinkModeForOrg(
  experiential: ExperientialLogEnv | undefined,
  orgId: string
): Promise<LogSinkMode> {
  const base = experiential?.mode ?? "sqs";
  if (!experiential?.orgStage) {
    return base;
  }
  return sinkModeForStage(base, await experiential.orgStage(orgId));
}

export type FallbackMessage =
  | { kind: "experiential-log"; log: HeliconeLog }
  | {
      kind: "experiential-log-ref";
      key: string;
      request_id: string;
      // When it was parked (ms since the epoch); older messages lack it.
      parked_at?: number;
    };

/** UTF-8 bytes of a string (the queue's 128 KB limit is in bytes, not UTF-16 units). */
export function utf8Bytes(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** Park a log in the bounded fallback (queue, with KV for a large one). */
export async function parkLog(
  env: IngestEnv,
  log: HeliconeLog
): Promise<boolean> {
  if (!env.FALLBACK_QUEUE) {
    console.error(
      `Experiential log ${log.request_id} lost: no fallback queue bound`
    );
    return false;
  }
  const json = JSON.stringify(log);
  try {
    // Bytes, not UTF-16 units: a CJK log under the limit in units can be over it
    // in bytes (review 1b W6).
    if (utf8Bytes(json) <= QUEUE_MESSAGE_LIMIT) {
      await env.FALLBACK_QUEUE.send({
        kind: "experiential-log",
        log,
      } satisfies FallbackMessage);
      return true;
    }
    if (env.REQUEST_AND_RESPONSE_QUEUE_KV) {
      // The attempt is part of the key: an AI Gateway request's attempts share
      // its request id, so a parked earlier attempt was overwritten (review M11).
      const key = parkedKey(log);
      await env.REQUEST_AND_RESPONSE_QUEUE_KV.put(key, json, {
        expirationTtl: KV_TTL_SECONDS,
      });
      await env.FALLBACK_QUEUE.send({
        kind: "experiential-log-ref",
        key,
        request_id: log.request_id,
        parked_at: Date.now(),
      } satisfies FallbackMessage);
      return true;
    }
  } catch (error) {
    console.error(
      `Experiential fallback park failed for ${log.request_id}: ${error}`
    );
  }
  try {
    // Last resort: the request row survives without its bodies.
    await env.FALLBACK_QUEUE.send({
      kind: "experiential-log",
      log: withoutBodies(log, "too_large"),
    } satisfies FallbackMessage);
    return true;
  } catch (error) {
    console.error(`Experiential log ${log.request_id} lost: ${error}`);
    return false;
  }
}

/** The KV key of a parked log: its request and attempt. */
export function parkedKey(log: HeliconeLog): string {
  return `experiential-log:${log.request_id}:${log.attempt_index ?? "final"}`;
}

/** A log the ingest refused for good, counted in a line the log pipeline can alert on. */
export function countDropped(log: HeliconeLog, reason: string): void {
  console.error(
    `experiential_log_dropped request_id=${log.request_id} reason=${reason}`
  );
}

/**
 * Deliver one finished request's log: POST with retries inside a budget, else
 * the fallback queue.
 *
 * Runs in the proxied request's waitUntil, which a deployed worker (and local
 * workerd alike) cancels about 30 s after the response; anything still running
 * then is lost with nothing parked. So the POSTs get ``LIVE_DELIVERY_BUDGET_MS``
 * in all (each attempt's timeout cut to fit) and every outcome but delivered
 * goes to the queue, whose consumer retries for about 19 hours and then moves the
 * message to the dead-letter queue. The one drop: a log the ingest refuses
 * (413, 400) even without its bodies.
 */
export async function deliverLog(
  env: IngestEnv,
  log: HeliconeLog,
  fetcher: typeof fetch = fetch,
  sleep: Sleep = defaultSleep,
  budgetMs: number = LIVE_DELIVERY_BUDGET_MS
): Promise<PostOutcome | "parked" | "lost"> {
  const started = Date.now();
  let sending = log;
  let outcome = await postWithRetry(env, [sending], fetcher, sleep, budgetMs);
  if (outcome === "refused" && sending.bodies) {
    // Too large or refused for its shape: the request row is worth keeping,
    // and from here on it travels without the bodies the ingest refused.
    sending = withoutBodies(sending, "too_large");
    outcome = await postWithRetry(
      env,
      [sending],
      fetcher,
      sleep,
      Math.max(0, budgetMs - (Date.now() - started))
    );
  }
  if (outcome === "delivered") {
    return outcome;
  }
  if (outcome === "refused") {
    countDropped(sending, "refused");
    return outcome;
  }
  // Retryable, or any other refusal (a rotated secret, a route not yet up):
  // never dropped here, the queue retries it and dead-letters what never lands.
  // A log whose bodies were refused is parked without them (review 1b W3: the
  // original was parked, refused again alone, and dropped whole).
  return (await parkLog(env, sending)) ? "parked" : "lost";
}

/** Consecutive slices of ``items`` whose measured JSON stays within ``limit`` characters (at least one each). */
export function byJsonSize<T>(
  items: T[],
  limit: number,
  measure: (item: T) => unknown = (item) => item
): T[][] {
  const chunks: T[][] = [];
  let current: T[] = [];
  let size = 0;
  for (const item of items) {
    const length = JSON.stringify(measure(item)).length;
    if (current.length > 0 && size + length > limit) {
      chunks.push(current);
      current = [];
      size = 0;
    }
    current.push(item);
    size += length;
  }
  if (current.length > 0) {
    chunks.push(current);
  }
  return chunks;
}

/**
 * POST ``entries`` and settle each one's message; a refused POST is split in
 * halves until each log goes alone, so only a log refused on its own is dropped.
 */
async function postSplitting(
  env: IngestEnv,
  entries: { log: HeliconeLog; message: Message<FallbackMessage> }[],
  fetcher: typeof fetch,
  done: (message: Message<FallbackMessage>) => void
): Promise<void> {
  const outcome = await postLogs(
    env,
    entries.map((entry) => entry.log),
    fetcher
  );
  if (outcome === "refused" && entries.length > 1) {
    const half = Math.ceil(entries.length / 2);
    await postSplitting(env, entries.slice(0, half), fetcher, done);
    await postSplitting(env, entries.slice(half), fetcher, done);
    return;
  }
  for (const entry of entries) {
    if (outcome === "delivered") {
      done(entry.message);
      continue;
    }
    if (outcome === "refused" && entry.log.bodies) {
      // Refused alone with its bodies: the row is still worth sending without them.
      await postSplitting(
        env,
        [{ log: withoutBodies(entry.log, "too_large"), message: entry.message }],
        fetcher,
        done
      );
      continue;
    }
    if (outcome === "refused") {
      // Refused on its own even without bodies (413 or 400): no retry can land it.
      countDropped(entry.log, outcome);
      done(entry.message);
      continue;
    }
    // Retryable, and any other refusal (401, 403, 404 while a deploy or a
    // secret rotation is half done): retried with backoff, never dropped, and
    // after max_retries moved to the dead-letter queue.
    entry.message.retry({ delaySeconds: drainRetryDelay(entry.message.attempts) });
  }
}

/**
 * The fallback queue's consumer: resolve parked logs, POST them in batches of at
 * most ``DRAIN_POST_LIMIT`` JSON characters, ack each delivered message and
 * retry only the ones whose POST failed (Cloudflare redelivers with backoff and,
 * after max_retries, moves them to the dead-letter queue). A refused POST (413,
 * 400) is split until each log goes alone; a log refused alone is dropped and
 * counted. A parked log's KV copy is deleted once its message is settled.
 */
export async function drainFallbackBatch(
  env: IngestEnv,
  batch: MessageBatch<FallbackMessage>,
  fetcher: typeof fetch = fetch
): Promise<void> {
  const entries: { log: HeliconeLog; message: Message<FallbackMessage> }[] = [];
  const refs = new Map<Message<FallbackMessage>, string>();
  for (const message of batch.messages) {
    const body = message.body;
    if (body?.kind === "experiential-log") {
      entries.push({ log: body.log, message });
    } else if (body?.kind === "experiential-log-ref") {
      const stored = await env.REQUEST_AND_RESPONSE_QUEUE_KV?.get(body.key);
      if (stored) {
        entries.push({ log: JSON.parse(stored) as HeliconeLog, message });
        refs.set(message, body.key);
      } else if (
        body.parked_at === undefined ||
        Date.now() - body.parked_at < KV_TTL_SECONDS * 1000
      ) {
        // A fresh write not yet visible here (KV is eventually consistent):
        // retried, never acked as gone (review 1b W1).
        message.retry({ delaySeconds: KV_MISS_RETRY_SECONDS });
      } else {
        countDropped({ request_id: body.request_id } as HeliconeLog, "expired");
        message.ack();
      }
    } else {
      message.ack();
    }
  }
  const settled: Message<FallbackMessage>[] = [];
  const done = (message: Message<FallbackMessage>) => {
    message.ack();
    settled.push(message);
  };
  for (const chunk of byJsonSize(entries, DRAIN_POST_LIMIT, (entry) => entry.log)) {
    await postSplitting(env, chunk, fetcher, done);
  }
  await Promise.all(
    settled
      .filter((message) => refs.has(message))
      .map((message) =>
        env.REQUEST_AND_RESPONSE_QUEUE_KV?.delete(refs.get(message) as string)
      )
  );
}
