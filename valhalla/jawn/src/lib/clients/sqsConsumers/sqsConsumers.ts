import {
  ChangeMessageVisibilityBatchCommand,
  DeleteMessageBatchCommand,
  ReceiveMessageCommand,
  SQSClient,
  Message as SQSMessage,
} from "@aws-sdk/client-sqs";
import { LogManager } from "../../../managers/LogManager";
import { ScoreManager } from "../../../managers/score/ScoreManager";
import { SettingsManager } from "../../../utils/settings";
import { mapMessageDates } from "../../consumer/helpers/mapKafkaMessageToMessage";
import { QUEUE_URLS } from "../../producers/sqsTypes";
import {
  SIDE_EFFECTS_START_MARGIN_MS,
  sideEffectsTimeoutMs,
} from "../../experiential/sideEffects";
import {
  DeferredBatch,
  DeferredWebhooks,
  deferredBudget,
} from "./deferredWebhooks";

// do not go above 10, this is the max sqs can handle
const MAX_NUMBER_OF_MESSAGES = 10;
const SQS_CLIENT = new SQSClient({
  region: process.env.AWS_REGION,
});

const settingsManager = new SettingsManager();

const pullMessages = async ({
  sqs,
  queueUrl,
  count,
}: {
  sqs: SQSClient;
  queueUrl: string;
  count: number;
}) => {
  let remaining = count;
  let messages: SQSMessage[] = [];

  while (remaining > 0) {
    const isFirst = messages.length === 0;
    const command = new ReceiveMessageCommand({
      QueueUrl: queueUrl,
      MaxNumberOfMessages: Math.min(remaining, MAX_NUMBER_OF_MESSAGES),
      WaitTimeSeconds: isFirst ? 5 : 0,
    });
    const result = await sqs.send(command);
    if (result.Messages === undefined || result.Messages.length === 0) {
      break;
    }
    messages = messages.concat(result.Messages);
    remaining -= result.Messages.length;
  }
  return messages;
};

/**
 * Stopping (requestStop, sent by the main thread on SIGTERM through
 * workers/sqsConsumer.ts): no new receive; the batch in hand finishes; a batch
 * whose side effects could no longer finish before the deadline does not start
 * them and is handed back at once (visibility 0). A batch is deleted only after
 * its handlers and its side effects finished, so a process killed at any point
 * loses nothing: what it held comes back after the visibility timeout.
 */
export const consumerStop: { stopping: boolean; deadline?: number } = {
  stopping: false,
};
const stopWaiters: Array<() => void> = [];

export function requestStop(deadline?: number): void {
  consumerStop.stopping = true;
  consumerStop.deadline = deadline;
  stopWaiters.splice(0).forEach((wake) => wake());
}

/** Sleeps `ms`, or less if a stop is requested. */
function idle(ms: number): Promise<void> {
  if (consumerStop.stopping) {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, ms);
    stopWaiters.push(() => {
      clearTimeout(timer);
      resolve();
    });
  });
}

/** Whether a batch's side effects may still start (they must finish before the stop deadline). */
export function mayStartSideEffects(
  now: number = Date.now(),
  timeoutMs: number = sideEffectsTimeoutMs(),
): boolean {
  return (
    consumerStop.deadline === undefined ||
    now + timeoutMs + SIDE_EFFECTS_START_MARGIN_MS <= consumerStop.deadline
  );
}

export interface QueueDeps {
  pull: (count: number) => Promise<SQSMessage[]>;
  delete: (messages: SQSMessage[]) => Promise<void>;
  /** Make messages visible again now (a stopping consumer's unfinished ones). */
  release: (messages: SQSMessage[]) => Promise<void>;
  /** Keep messages invisible this many more seconds (a batch awaiting its webhooks). */
  extend: (messages: SQSMessage[], seconds: number) => Promise<void>;
}

/**
 * What processing a batch answered: finished or not (false or void as before),
 * or finished with webhooks still to send after Helicone's 30 s wait.
 */
export type BatchResult =
  | boolean
  | void
  | {
      finished: boolean;
      /**
       * The messages left for redelivery when not all of them: the others are
       * deleted (a 100-message batch is not redone for one). Unset with
       * `finished: false` means all.
       */
      failedMessages?: SQSMessage[];
      deferredWebhooks?: DeferredBatch["webhooks"];
    };

function awsQueue(queueUrl: string): QueueDeps {
  return {
    pull: (count) => pullMessages({ sqs: SQS_CLIENT, queueUrl, count }),
    delete: async (messages) => {
      const deletePromises = [];
      for (let i = 0; i < messages.length; i += 10) {
        const batch = messages.slice(i, i + 10);
        deletePromises.push(
          SQS_CLIENT.send(
            new DeleteMessageBatchCommand({
              QueueUrl: queueUrl,
              Entries: batch.map((msg) => ({
                Id: msg.MessageId,
                ReceiptHandle: msg.ReceiptHandle,
              })),
            }),
          ),
        );
      }
      for (const result of await Promise.all(deletePromises)) {
        if (result.Failed && result.Failed.length > 0) {
          console.error("Failed to delete some messages:", result.Failed);
        }
      }
    },
    extend: async (messages, seconds) => {
      for (let i = 0; i < messages.length; i += 10) {
        await SQS_CLIENT.send(
          new ChangeMessageVisibilityBatchCommand({
            QueueUrl: queueUrl,
            Entries: messages.slice(i, i + 10).map((msg, index) => ({
              Id: String(index),
              ReceiptHandle: msg.ReceiptHandle,
              VisibilityTimeout: seconds,
            })),
          }),
        );
      }
    },
    release: async (messages) => {
      try {
        for (let i = 0; i < messages.length; i += 10) {
          await SQS_CLIENT.send(
            new ChangeMessageVisibilityBatchCommand({
              QueueUrl: queueUrl,
              Entries: messages.slice(i, i + 10).map((msg, index) => ({
                Id: String(index),
                ReceiptHandle: msg.ReceiptHandle,
                VisibilityTimeout: 0,
              })),
            }),
          );
        }
      } catch (error) {
        // Redelivered after the visibility timeout instead.
        console.error("sqs_consumer_release_failed", error);
      }
    },
  };
}

/**
 * One receive. `process` answers whether the batch finished (handlers and side
 * effects); only a finished batch is deleted. An unfinished one is left for
 * redelivery, or handed back at once while stopping.
 */
export async function withMessages({
  queueUrl,
  process,
  sizeSetting,
  queue = awsQueue(queueUrl),
  countOf = async () =>
    (await settingsManager.getSetting(sizeSetting))?.messagesPerMiniBatch ??
    MAX_NUMBER_OF_MESSAGES,
  idleMs = 10_000,
}: {
  queueUrl: string;
  process: (messages: SQSMessage[]) => Promise<BatchResult>;
  sizeSetting:
    | "sqs:request-response-logs"
    | "sqs:helicone-scores"
    | "sqs:request-response-logs-dlq"
    | "sqs:helicone-scores-dlq";
  queue?: QueueDeps;
  countOf?: () => Promise<number>;
  /** Wait after an empty receive. */
  idleMs?: number;
}): Promise<void> {
  if (consumerStop.stopping) {
    return;
  }
  const messages = await queue.pull(await countOf());

  if (messages.length === 0) {
    await idle(idleMs);
    return;
  }
  await handleBatch(queue, messages, process);
}

/**
 * One received batch: deleted once `process` finished it (handlers and side
 * effects); left for redelivery otherwise, or handed back at once while
 * stopping. A batch received after the stop is handed back before any handler
 * runs.
 */
export async function handleBatch(
  queue: QueueDeps,
  messages: SQSMessage[],
  process: (messages: SQSMessage[]) => Promise<BatchResult>,
  deferred?: DeferredWebhooks,
): Promise<void> {
  if (consumerStop.stopping) {
    await queue.release(messages);
    return;
  }
  let failed: SQSMessage[] = messages;
  let webhooks: DeferredBatch["webhooks"] = [];
  try {
    const result = await process(messages);
    if (typeof result === "object" && result !== null) {
      failed = result.failedMessages ?? (result.finished ? [] : messages);
      webhooks = result.deferredWebhooks ?? [];
    } else {
      failed = result === false ? messages : [];
    }
  } catch (error) {
    console.error("Error processing messages:", error);
  }
  const failedSet = new Set(failed);
  const finished = messages.filter((m) => !failedSet.has(m));
  // Messages with webhooks still to send wait for them (deferredWebhooks.ts);
  // this slot is free either way.
  const waiting = new Set(
    webhooks
      .map((w) => w.message)
      .filter((m): m is SQSMessage => m !== undefined),
  );
  if (deferred && webhooks.length > 0 && waiting.size === 0) {
    // Webhooks not attributed to a message: the batch waits for them whole.
    if (failed.length === 0) {
      void deferred.add({ messages, webhooks });
    } else if (consumerStop.stopping) {
      await queue.release(failed);
    }
    return;
  }
  const deleteNow = finished.filter((m) => !(deferred && waiting.has(m)));
  if (deferred && waiting.size > 0) {
    void deferred.add({
      messages: finished.filter((m) => waiting.has(m)),
      webhooks: webhooks.filter((w) => w.message && !failedSet.has(w.message)),
    });
  }
  if (deleteNow.length > 0) {
    await queue.delete(deleteNow);
  }
  if (failed.length > 0 && consumerStop.stopping) {
    await queue.release(failed);
  }
}

/**
 * LogManager's outcome per SQS message (mapped[i] came from messages[i]): its
 * failed messages, and each deferred webhook with the message it belongs to.
 */
export function perMessageResult(
  messages: SQSMessage[],
  mapped: unknown[],
  outcome: {
    failed: unknown[];
    deferredWebhooks?: {
      requestId: string;
      prepared: DeferredBatch["webhooks"][number]["prepared"];
    }[];
  },
): BatchResult {
  const failed = new Set(outcome.failed);
  const byRequestId = new Map<string, SQSMessage>();
  mapped.forEach((m, i) => {
    const id = (m as { log?: { request?: { id?: string } } })?.log?.request?.id;
    if (id !== undefined) byRequestId.set(id, messages[i]);
  });
  return {
    finished: failed.size === 0,
    failedMessages: messages.filter((_, i) => failed.has(mapped[i])),
    deferredWebhooks: (outcome.deferredWebhooks ?? []).map((w) => ({
      ...w,
      message: byRequestId.get(w.requestId),
    })),
  };
}

/** Batches one consumer thread holds at once (SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES). */
export function maxInFlightBatches(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const value = Number(env.SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES ?? "4");
  if (!Number.isInteger(value) || value < 1 || value > 256) {
    throw new Error(
      "SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES must be an integer from 1 to 256",
    );
  }
  return value;
}

/**
 * The log consumer's loop: receives continuously and hands each batch to
 * handleBatch without waiting for the previous one, keeping at most
 * `maxInFlight` batches in hand. A batch's side effects are awaited before it
 * is deleted (Helicone's webhook waits 30 s for the log to be queryable), so
 * awaiting them one batch at a time held every thread for 30 s per batch;
 * here each batch is deleted when its own side effects finish while the
 * thread keeps receiving. Until stopped; then the batches in hand finish (or
 * are handed back) before it resolves.
 */
export async function pipelinedConsume({
  queueUrl,
  process,
  sizeSetting,
  queue = awsQueue(queueUrl),
  countOf = async () =>
    (await settingsManager.getSetting(sizeSetting))?.messagesPerMiniBatch ??
    MAX_NUMBER_OF_MESSAGES,
  idleMs = 10_000,
  maxInFlight = maxInFlightBatches(),
  deferred = new DeferredWebhooks(queue, deferredBudget()),
}: {
  queueUrl: string;
  process: (messages: SQSMessage[]) => Promise<BatchResult>;
  sizeSetting:
    | "sqs:request-response-logs"
    | "sqs:helicone-scores"
    | "sqs:request-response-logs-dlq"
    | "sqs:helicone-scores-dlq";
  queue?: QueueDeps;
  countOf?: () => Promise<number>;
  idleMs?: number;
  maxInFlight?: number;
  deferred?: DeferredWebhooks;
}): Promise<void> {
  const inFlight = new Set<Promise<void>>();
  while (!consumerStop.stopping) {
    if (inFlight.size >= maxInFlight) {
      await Promise.race(inFlight);
      continue;
    }
    if (!deferred.hasRoom()) {
      await Promise.race([deferred.waitForRoom(), idle(1_000)]);
      continue;
    }
    let messages: SQSMessage[];
    try {
      messages = await queue.pull(await countOf());
    } catch (error) {
      console.error("SQS consumer receive failed:", error);
      await idle(5_000);
      continue;
    }
    if (messages.length === 0) {
      await idle(idleMs);
      continue;
    }
    const task: Promise<void> = handleBatch(queue, messages, process, deferred)
      .catch((error) => console.error("SQS consumer batch failed:", error))
      .finally(() => inFlight.delete(task));
    inFlight.add(task);
  }
  await Promise.all(inFlight);
  await deferred.drain(
    (consumerStop.deadline ?? Date.now()) - SIDE_EFFECTS_START_MARGIN_MS,
  );
}

/** Runs `pass` until a stop is requested; resolves when the last pass ended. */
async function untilStopped(pass: () => Promise<void>): Promise<void> {
  while (!consumerStop.stopping) {
    try {
      await pass();
    } catch (error) {
      console.error("SQS consumer pass failed:", error);
      await idle(5_000);
    }
  }
}

export async function consumeRequestResponseLogs() {
  await pipelinedConsume({
    queueUrl: QUEUE_URLS.requestResponseLogs,
    sizeSetting: "sqs:request-response-logs",
    process: async (messages) => {
      const mappedMessages = messages.map((message) =>
        mapMessageDates(JSON.parse(message.Body ?? "{}")),
      );

      const logManager = new LogManager();
      const outcome = await logManager.processLogEntries(
        mappedMessages,
        {},
        {
          awaitSideEffects: {
            mayStartSideEffects: () => mayStartSideEffects(),
            deferWebhooks: true,
          },
        },
      );
      return perMessageResult(messages, mappedMessages, outcome);
    },
  });
}

export async function consumeRequestResponseLogsLowPriority() {
  await pipelinedConsume({
    queueUrl: QUEUE_URLS.requestResponseLogsLowPriority,
    sizeSetting: "sqs:request-response-logs", // TODO: Add a new setting for this
    process: async (messages) => {
      const mappedMessages = messages.map((message) =>
        mapMessageDates(JSON.parse(message.Body ?? "{}")),
      );

      const logManager = new LogManager();
      const outcome = await logManager.processLogEntries(
        mappedMessages,
        {},
        {
          awaitSideEffects: {
            mayStartSideEffects: () => mayStartSideEffects(),
            deferWebhooks: true,
          },
        },
      );
      return perMessageResult(messages, mappedMessages, outcome);
    },
  });
}

export async function consumeRequestResponseLogsDlq() {
  await pipelinedConsume({
    queueUrl: QUEUE_URLS.requestResponseLogsDlq,
    sizeSetting: "sqs:request-response-logs-dlq",
    process: async (messages) => {
      const mappedMessages = messages.map((message) =>
        mapMessageDates(JSON.parse(message.Body ?? "{}")),
      );

      const logManager = new LogManager();
      const outcome = await logManager.processLogEntries(
        mappedMessages,
        {},
        {
          awaitSideEffects: {
            mayStartSideEffects: () => mayStartSideEffects(),
            deferWebhooks: true,
          },
        },
      );
      return perMessageResult(messages, mappedMessages, outcome);
    },
  });
}

export async function consumeHeliconeScores() {
  await untilStopped(() =>
    withMessages({
      queueUrl: QUEUE_URLS.heliconeScores,
      sizeSetting: "sqs:helicone-scores",
      process: async (messages) => {
        const mappedMessages = messages.map((message) =>
          JSON.parse(message.Body ?? "{}"),
        );

        const scoresManager = new ScoreManager({
          organizationId: "",
        });

        await scoresManager.handleScores(
          {
            batchId: "",
            partition: 0,
            lastOffset: "",
            messageCount: messages.length,
          },
          mappedMessages,
        );
      },
    }),
  );
}

export async function consumeHeliconeScoresDlq() {
  await untilStopped(() =>
    withMessages({
      queueUrl: QUEUE_URLS.heliconeScoresDlq,
      sizeSetting: "sqs:helicone-scores-dlq",
      process: async (messages) => {
        const mappedMessages = messages.map((message) =>
          JSON.parse(message.Body ?? "{}"),
        );

        const scoresManager = new ScoreManager({
          organizationId: "",
        });
        await scoresManager.handleScores(
          {
            batchId: "",
            partition: 0,
            lastOffset: "",
            messageCount: messages.length,
          },
          mappedMessages,
        );
      },
    }),
  );
}
