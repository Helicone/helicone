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
import { sideEffectsTimeoutMs } from "../../experiential/sideEffects";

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
  timeoutMs: number = sideEffectsTimeoutMs()
): boolean {
  return consumerStop.deadline === undefined || now + timeoutMs <= consumerStop.deadline;
}

export interface QueueDeps {
  pull: (count: number) => Promise<SQSMessage[]>;
  delete: (messages: SQSMessage[]) => Promise<void>;
  /** Make messages visible again now (a stopping consumer's unfinished ones). */
  release: (messages: SQSMessage[]) => Promise<void>;
}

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
            })
          )
        );
      }
      for (const result of await Promise.all(deletePromises)) {
        if (result.Failed && result.Failed.length > 0) {
          console.error("Failed to delete some messages:", result.Failed);
        }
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
            })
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
  process: (messages: SQSMessage[]) => Promise<boolean | void>;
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

  let finished = false;
  try {
    finished = (await process(messages)) !== false;
  } catch (error) {
    console.error("Error processing messages:", error);
  }
  if (finished) {
    await queue.delete(messages);
  } else if (consumerStop.stopping) {
    await queue.release(messages);
  }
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
  await untilStopped(() =>
    withMessages({
      queueUrl: QUEUE_URLS.requestResponseLogs,
      sizeSetting: "sqs:request-response-logs",
      process: async (messages) => {
        const mappedMessages = messages.map((message) =>
          mapMessageDates(JSON.parse(message.Body ?? "{}"))
        );

        const logManager = new LogManager();
        const outcome = await logManager.processLogEntries(
          mappedMessages,
          {},
          { awaitSideEffects: { mayStartSideEffects: () => mayStartSideEffects() } }
        );
        return outcome.failed.length === 0;
      },
    })
  );
}

export async function consumeRequestResponseLogsLowPriority() {
  await untilStopped(() =>
    withMessages({
      queueUrl: QUEUE_URLS.requestResponseLogsLowPriority,
      sizeSetting: "sqs:request-response-logs", // TODO: Add a new setting for this
      process: async (messages) => {
        const mappedMessages = messages.map((message) =>
          mapMessageDates(JSON.parse(message.Body ?? "{}"))
        );

        const logManager = new LogManager();
        const outcome = await logManager.processLogEntries(
          mappedMessages,
          {},
          { awaitSideEffects: { mayStartSideEffects: () => mayStartSideEffects() } }
        );
        return outcome.failed.length === 0;
      },
    })
  );
}

export async function consumeRequestResponseLogsDlq() {
  await untilStopped(() =>
    withMessages({
      queueUrl: QUEUE_URLS.requestResponseLogsDlq,
      sizeSetting: "sqs:request-response-logs-dlq",
      process: async (messages) => {
        const mappedMessages = messages.map((message) =>
          mapMessageDates(JSON.parse(message.Body ?? "{}"))
        );

        const logManager = new LogManager();
        const outcome = await logManager.processLogEntries(
          mappedMessages,
          {},
          { awaitSideEffects: { mayStartSideEffects: () => mayStartSideEffects() } }
        );
        return outcome.failed.length === 0;
      },
    })
  );
}

export async function consumeHeliconeScores() {
  await untilStopped(() =>
    withMessages({
      queueUrl: QUEUE_URLS.heliconeScores,
      sizeSetting: "sqs:helicone-scores",
      process: async (messages) => {
        const mappedMessages = messages.map((message) =>
          JSON.parse(message.Body ?? "{}")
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
          mappedMessages
        );
      },
    })
  );
}

export async function consumeHeliconeScoresDlq() {
  await untilStopped(() =>
    withMessages({
      queueUrl: QUEUE_URLS.heliconeScoresDlq,
      sizeSetting: "sqs:helicone-scores-dlq",
      process: async (messages) => {
        const mappedMessages = messages.map((message) =>
          JSON.parse(message.Body ?? "{}")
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
          mappedMessages
        );
      },
    })
  );
}
