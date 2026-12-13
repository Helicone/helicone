/**
 * jawn's log consumer on Experiential's side (the Helicone infrastructure move).
 *
 * Helicone's worker used to send one SQS message per log to jawn's consumers,
 * whose handler chain (managers/LogManager.ts) wrote ClickHouse AND ran every
 * side effect: customer webhooks, PostHog, Lytix and Segment forwarding, online
 * evaluators, the customer Stripe integration, Prompt 2025 inputs, the
 * organization's integrated flag and the free-tier check. With
 * LOG_SINK=experiential the worker (and jawn's async-log routes) post the log to
 * Experiential's ingest instead and send no SQS message; the log carries
 * Helicone's queue message (``consumer_message``, minus the caller's key).
 * Experiential's capture ETL, once it has stored the request (so a webhook's
 * body link already answers), puts one message per log on a queue Experiential
 * owns. This consumer runs Helicone's own chain on it, minus the stores
 * (LogManager ExperientialConsumerOptions).
 *
 * Delivery: at least once. Each message runs its own chain, and it is deleted
 * only after its handlers AND its side effects (PostHog, Lytix, Segment,
 * webhooks: awaited and bounded, lib/experiential/sideEffects.ts) finished; a
 * failure is left to SQS (redelivered after the visibility timeout,
 * dead-lettered after the queue's maxReceiveCount). A message this code cannot
 * read is never deleted, so it reaches the dead-letter queue instead of
 * vanishing. A redelivered message fires its side effects again under the same
 * ids (the webhook's request_id, Lytix's logId, Segment's messageId, PostHog's
 * uuid), so receivers can merge the copies.
 *
 * Stopping (stop(deadline)): no new receive, the messages in hand finish; a
 * message whose side effects could no longer finish before the deadline does
 * not start them and is handed back at once (visibility 0) for another
 * replica. A receive in flight is never aborted: SQS may already have handed
 * its messages out (invisible for the queue's visibility timeout, 960 s), and
 * an aborted request drops them unseen. It is awaited (at most its 20 s long
 * poll) and whatever it returned is handed back unprocessed.
 *
 * Configuration (only on the consumer deployment, CLICKHOUSE_BACKEND=experiential):
 * EXPERIENTIAL_CONSUMER_QUEUE_URL (the queue), EXPERIENTIAL_CONSUMER_REGION
 * (else AWS_REGION), EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS (150), AWS
 * credentials from the default chain (EKS Pod Identity).
 */
import {
  ChangeMessageVisibilityBatchCommand,
  DeleteMessageBatchCommand,
  Message,
  ReceiveMessageCommand,
  SQSClient,
} from "@aws-sdk/client-sqs";
import { GetObjectCommand, S3Client as AwsS3Client } from "@aws-sdk/client-s3";
import { ConsumerMessage } from "@helicone-package/cost/experiential/heliconeLog";
import { KafkaMessageContents } from "../handlers/HandlerContext";
import { mapMessageDates } from "../consumer/helpers/mapKafkaMessageToMessage";
import {
  ExperientialConsumerOptions,
  LogEntriesOutcome,
  LogManager,
} from "../../managers/LogManager";
import { RawBodies } from "./consumerHandlers";
import {
  SIDE_EFFECTS_START_MARGIN_MS,
  sideEffectsTimeoutMs,
} from "./sideEffects";

/** One queue message, as explabs/capture_etl/helicone_consumer.py writes it. */
export interface ConsumerEnvelope {
  v: 1;
  helicone_org_id: string;
  request_id: string;
  message: ConsumerMessage;
  // The raw bodies inline, or (past the queue's message size) in an object.
  bodies: RawBodies | null;
  bodies_object: { bucket: string; key: string } | null;
}

const UUID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function optionalText(value: unknown, name: string): string | undefined {
  if (value === undefined || value === null) {
    return undefined;
  }
  if (typeof value !== "string") {
    throw new Error(`${name} must be text`);
  }
  return value;
}

function parseBodies(value: unknown): RawBodies | null {
  if (value === undefined || value === null) {
    return null;
  }
  if (typeof value !== "object") {
    throw new Error("bodies must be an object");
  }
  const bodies = value as Record<string, unknown>;
  return {
    request: optionalText(bodies.request, "bodies.request"),
    response: optionalText(bodies.response, "bodies.response"),
  };
}

/** Parse and check one message body; throws on anything malformed. */
export function parseConsumerEnvelope(body: string): ConsumerEnvelope {
  const data = JSON.parse(body) as Record<string, unknown>;
  if (data.v !== 1) {
    throw new Error(`Unknown consumer message version: ${String(data.v)}`);
  }
  const org = data.helicone_org_id;
  if (typeof org !== "string" || !UUID_PATTERN.test(org)) {
    throw new Error("helicone_org_id must be a UUID");
  }
  const requestId = data.request_id;
  if (typeof requestId !== "string" || requestId === "") {
    throw new Error("request_id must be text");
  }
  const message = data.message as ConsumerMessage | undefined;
  if (
    !message ||
    typeof message.heliconeMeta !== "object" ||
    typeof message.log?.request !== "object" ||
    typeof message.log?.response !== "object"
  ) {
    throw new Error("message must carry heliconeMeta and log");
  }
  if (message.log.request.id !== requestId) {
    throw new Error("message request id differs from request_id");
  }
  let bodiesObject: ConsumerEnvelope["bodies_object"] = null;
  if (data.bodies_object !== undefined && data.bodies_object !== null) {
    const pointer = data.bodies_object as Record<string, unknown>;
    if (typeof pointer.bucket !== "string" || typeof pointer.key !== "string") {
      throw new Error("bodies_object must name a bucket and a key");
    }
    bodiesObject = { bucket: pointer.bucket, key: pointer.key };
  }
  return {
    v: 1,
    helicone_org_id: org.toLowerCase(),
    request_id: requestId,
    message,
    bodies: parseBodies(data.bodies),
    bodies_object: bodiesObject,
  };
}

/** Helicone's queue message as jawn's chain reads it (dates revived; no credential). */
export function toKafkaMessage(
  envelope: ConsumerEnvelope,
): KafkaMessageContents {
  return mapMessageDates({
    authorization: "",
    heliconeMeta: envelope.message
      .heliconeMeta as unknown as KafkaMessageContents["heliconeMeta"],
    log: envelope.message.log as unknown as KafkaMessageContents["log"],
  });
}

export interface ConsumerDeps {
  /** One receive; never aborted (see "Stopping" above). */
  receive: () => Promise<Message[]>;
  delete: (messages: Message[]) => Promise<void>;
  /** Make messages visible again now (a stopping consumer's unfinished ones). */
  release: (messages: Message[]) => Promise<void>;
  readObject: (bucket: string, key: string) => Promise<string>;
  process: (
    messages: KafkaMessageContents[],
    options: ExperientialConsumerOptions,
  ) => Promise<LogEntriesOutcome>;
}

export interface BatchOutcome {
  processed: number;
  failed: number;
  unreadable: number;
}

export interface ConsumeControl {
  /** False once a message's side effects could not finish before the stop deadline. */
  mayStartSideEffects?: () => boolean;
  /** True while stopping: failed messages are handed back at once. */
  stopping?: () => boolean;
}

/**
 * One receive: run the chain over each readable message (one chain per
 * message, so one message's failure never repeats another's side effects)
 * and delete the ones that finished. Unreadable or failed messages stay for
 * redelivery.
 */
export async function consumeOnce(
  deps: ConsumerDeps,
  control: ConsumeControl = {},
): Promise<BatchOutcome> {
  const received = await deps.receive();
  const outcome: BatchOutcome = { processed: 0, failed: 0, unreadable: 0 };
  if (received.length === 0) {
    return outcome;
  }
  if (control.stopping?.() === true) {
    // Received while stopping: handed back before any handler runs.
    await deps.release(received);
    outcome.failed = received.length;
    return outcome;
  }
  // Readable messages whose body object could not be read now: not
  // unreadable (they would reach the dead-letter queue), retried.
  const unread: Message[] = [];
  const pending: {
    sqs: Message;
    kafka: KafkaMessageContents;
    envelope: ConsumerEnvelope;
    bodies: RawBodies | undefined;
  }[] = [];
  for (const sqs of received) {
    let envelope: ConsumerEnvelope;
    try {
      envelope = parseConsumerEnvelope(sqs.Body ?? "");
    } catch (error) {
      outcome.unreadable += 1;
      console.error(
        `experiential_consumer_unreadable message_id=${sqs.MessageId}: ${error}`,
      );
      continue;
    }
    try {
      let bodies = envelope.bodies ?? undefined;
      if (envelope.bodies_object) {
        const text = await deps.readObject(
          envelope.bodies_object.bucket,
          envelope.bodies_object.key,
        );
        bodies = parseBodies(JSON.parse(text)) ?? undefined;
      }
      pending.push({ sqs, kafka: toKafkaMessage(envelope), envelope, bodies });
    } catch (error) {
      unread.push(sqs);
      console.error(
        `experiential_consumer_body_unread request_id=${envelope.request_id}: ${error}`,
      );
    }
  }
  if (pending.length === 0) {
    outcome.failed = unread.length;
    if (unread.length > 0 && control.stopping?.() === true) {
      await deps.release(unread);
    }
    return outcome;
  }
  const finished = await Promise.all(
    pending.map(async (entry) => {
      try {
        const result = await deps.process([entry.kafka], {
          organizationOf: (message) => {
            if (message !== entry.kafka) {
              throw new Error("message not in this batch");
            }
            return entry.envelope.helicone_org_id;
          },
          bodiesOf: (message) =>
            message === entry.kafka ? entry.bodies : undefined,
          mayStartSideEffects: control.mayStartSideEffects,
        });
        return result.failed.length === 0;
      } catch (error) {
        console.error(
          `experiential_consumer_failed request_id=${entry.envelope.request_id}: ${error}`,
        );
        return false;
      }
    }),
  );
  const done = pending.filter((_, index) => finished[index]);
  const left = pending.filter((_, index) => !finished[index]);
  outcome.failed = left.length + unread.length;
  outcome.processed = done.length;
  if (done.length > 0) {
    await deps.delete(done.map((entry) => entry.sqs));
  }
  const handBack = [...left.map((entry) => entry.sqs), ...unread];
  if (handBack.length > 0 && control.stopping?.() === true) {
    await deps.release(handBack);
  }
  return outcome;
}

export function experientialConsumerQueueUrl(
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const url = (env.EXPERIENTIAL_CONSUMER_QUEUE_URL ?? "").trim();
  return url === "" ? undefined : url;
}

function awsDeps(queueUrl: string, region: string | undefined): ConsumerDeps {
  const sqs = new SQSClient({ region });
  const s3 = new AwsS3Client({ region });
  return {
    receive: async () =>
      (
        await sqs.send(
          new ReceiveMessageCommand({
            QueueUrl: queueUrl,
            MaxNumberOfMessages: 10,
            WaitTimeSeconds: 20,
          }),
        )
      ).Messages ?? [],
    release: async (messages) => {
      try {
        await sqs.send(
          new ChangeMessageVisibilityBatchCommand({
            QueueUrl: queueUrl,
            Entries: messages.map((message, index) => ({
              Id: String(index),
              ReceiptHandle: message.ReceiptHandle,
              VisibilityTimeout: 0,
            })),
          }),
        );
      } catch (error) {
        // Redelivered after the visibility timeout instead.
        console.error("experiential_consumer_release_failed", error);
      }
    },
    delete: async (messages) => {
      const result = await sqs.send(
        new DeleteMessageBatchCommand({
          QueueUrl: queueUrl,
          Entries: messages.map((message, index) => ({
            Id: String(index),
            ReceiptHandle: message.ReceiptHandle,
          })),
        }),
      );
      if (result.Failed && result.Failed.length > 0) {
        // Redelivered later: the handlers run again (at least once).
        console.error("experiential_consumer_delete_failed", result.Failed);
      }
    },
    readObject: async (bucket, key) => {
      const answer = await s3.send(
        new GetObjectCommand({ Bucket: bucket, Key: key }),
      );
      return (await answer.Body?.transformToString("utf-8")) ?? "";
    },
    process: (messages, options) =>
      new LogManager().processLogEntries(
        messages,
        { batchId: "experiential", messageCount: messages.length },
        { experiential: options },
      ),
  };
}

export interface ExperientialConsumerHandle {
  /**
   * Stop: take no new message, finish the ones in hand, and start no side
   * effects that could not finish by `deadline` (epoch ms). Resolves when the
   * loop has ended.
   */
  stop: (deadline?: number) => Promise<void>;
}

/** Start the loop (one receive at a time per process; scale by replicas). */
export function startExperientialConsumer(
  queueUrl: string,
  env: NodeJS.ProcessEnv = process.env,
  deps: ConsumerDeps = awsDeps(
    queueUrl,
    env.EXPERIENTIAL_CONSUMER_REGION || env.AWS_REGION || undefined,
  ),
): ExperientialConsumerHandle {
  const timeoutMs = sideEffectsTimeoutMs(env);
  let running = true;
  let deadline: number | undefined;
  const control: ConsumeControl = {
    // The margin leaves time to delete or hand back the batch before the deadline.
    mayStartSideEffects: () =>
      deadline === undefined ||
      Date.now() + timeoutMs + SIDE_EFFECTS_START_MARGIN_MS <= deadline,
    stopping: () => !running,
  };
  const loop = (async () => {
    console.log("Starting Experiential log consumer");
    while (running) {
      try {
        const outcome = await consumeOnce(deps, control);
        if (outcome.failed > 0 || outcome.unreadable > 0) {
          console.error(
            `experiential_consumer_batch processed=${outcome.processed} failed=${outcome.failed} unreadable=${outcome.unreadable}`,
          );
        }
      } catch (error) {
        if (!running) {
          break;
        }
        console.error("Experiential log consumer pass failed:", error);
        await new Promise((resolve) => setTimeout(resolve, 5_000));
      }
    }
    console.log("Experiential log consumer stopped");
  })();
  return {
    stop: async (stopDeadline?: number) => {
      deadline = stopDeadline;
      running = false;
      await loop;
    },
  };
}
