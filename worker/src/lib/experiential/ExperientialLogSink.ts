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
 *   1. up to 4 POSTs (0.25 s, 1 s, 3 s backoff) on a network error, 408, 429
 *      or 5xx; a 2xx is done (a per-log rejection is permanent and logged);
 *   2. then the bounded local fallback: the Cloudflare Queue FALLBACK_QUEUE,
 *      whose consumer (index.ts queue()) re-posts in batches with Cloudflare's
 *      own retries and dead-letter queue. A log over the queue's 128 KB message
 *      limit parks its JSON in REQUEST_AND_RESPONSE_QUEUE_KV for 3 days and the
 *      message carries the key. If even that fails, the metadata alone is queued
 *      (bodies dropped, storage_note "too_large"), so the request row survives.
 *
 * One log per POST on the live path: a Worker may not share a pending promise
 * across requests, so cross-request batching would risk hung requests. The
 * fallback consumer batches (up to 100 logs per POST).
 */

import {
  HeliconeLog,
  IngestTarget,
  PostOutcome,
  Sleep,
  defaultSleep,
  postLogs,
  postWithRetry,
  withoutBodies,
} from "@helicone-package/cost/experiential/heliconeLog";

export * from "@helicone-package/cost/experiential/heliconeLog";

const QUEUE_MESSAGE_LIMIT = 100 * 1024;
const KV_TTL_SECONDS = 3 * 24 * 3600;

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
}

/** The worker env's Experiential log settings (EU env forces "sqs", see index.ts). */
export function experientialLogEnv(env: Env): ExperientialLogEnv {
  return { mode: logSinkMode(env), env };
}

export type FallbackMessage =
  | { kind: "experiential-log"; log: HeliconeLog }
  | { kind: "experiential-log-ref"; key: string; request_id: string };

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
    if (json.length <= QUEUE_MESSAGE_LIMIT) {
      await env.FALLBACK_QUEUE.send({
        kind: "experiential-log",
        log,
      } satisfies FallbackMessage);
      return true;
    }
    if (env.REQUEST_AND_RESPONSE_QUEUE_KV) {
      const key = `experiential-log:${log.request_id}`;
      await env.REQUEST_AND_RESPONSE_QUEUE_KV.put(key, json, {
        expirationTtl: KV_TTL_SECONDS,
      });
      await env.FALLBACK_QUEUE.send({
        kind: "experiential-log-ref",
        key,
        request_id: log.request_id,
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

/** Deliver one finished request's log: POST with retries, else the fallback queue. */
export async function deliverLog(
  env: IngestEnv,
  log: HeliconeLog,
  fetcher: typeof fetch = fetch,
  sleep: Sleep = defaultSleep
): Promise<PostOutcome | "parked" | "lost"> {
  const outcome = await postWithRetry(env, [log], fetcher, sleep);
  if (outcome !== "retryable") {
    return outcome;
  }
  return (await parkLog(env, log)) ? "parked" : "lost";
}

/**
 * The fallback queue's consumer: resolve parked logs, POST them as one batch,
 * ack on delivery and retry the whole batch otherwise (Cloudflare redelivers
 * with backoff and dead-letters after max_retries).
 */
export async function drainFallbackBatch(
  env: IngestEnv,
  batch: MessageBatch<FallbackMessage>,
  fetcher: typeof fetch = fetch
): Promise<void> {
  const logs: HeliconeLog[] = [];
  const refs: string[] = [];
  for (const message of batch.messages) {
    const body = message.body;
    if (body?.kind === "experiential-log") {
      logs.push(body.log);
    } else if (body?.kind === "experiential-log-ref") {
      const stored = await env.REQUEST_AND_RESPONSE_QUEUE_KV?.get(body.key);
      if (stored) {
        logs.push(JSON.parse(stored) as HeliconeLog);
        refs.push(body.key);
      } else {
        console.error(
          `Experiential parked log ${body.request_id} expired from KV`
        );
      }
    }
  }
  if (logs.length === 0) {
    batch.ackAll();
    return;
  }
  const outcome = await postLogs(env, logs, fetcher);
  if (outcome === "retryable") {
    batch.retryAll({ delaySeconds: 30 });
    return;
  }
  batch.ackAll();
  await Promise.all(
    refs.map((key) => env.REQUEST_AND_RESPONSE_QUEUE_KV?.delete(key))
  );
}
