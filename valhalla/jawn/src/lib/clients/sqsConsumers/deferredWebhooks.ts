/**
 * Helicone's webhook waits 30 s after the log is stored before it is sent
 * (webhookSender.ts: the request must be queryable when the receiver asks
 * for it). Holding the batch through that wait made a consumer thread's
 * throughput 1 batch per 30 s per slot and kept every log's bodies in memory.
 *
 * Here a batch whose handlers and other side effects finished hands its
 * webhooks over already prepared (body truncated and signed, at most a few
 * tens of KB) and leaves the processing pipeline. This scheduler sends them
 * at `dueAt` (the log was stored 30 s earlier, the same guarantee), then
 * deletes the batch's messages; one whose webhook got no answer stays for
 * redelivery (at least once; receivers merge by request_id). While waiting,
 * the messages' visibility is extended so the queue's own timeout never
 * hands them out twice. Memory is bounded by a byte and a message budget;
 * the receive loop waits for room (`waitForRoom`).
 */
import type { Message as SQSMessage } from "@aws-sdk/client-sqs";
import {
  PreparedWebhook,
  WebhookSend,
  deliverPreparedWebhook,
} from "../webhookSender";
import {
  SideEffectReport,
  destinationHost,
  logUndelivered,
} from "../../experiential/sideEffects";

/** Helicone's wait between storing a log and sending its webhook. */
export const WEBHOOK_WAIT_MS = 30_000;
/** The webhook delivery's own bound (deliverPreparedWebhook) plus margin. */
const DELIVERY_BOUND_MS = 2 * 60 * 1000 + 30_000;

export interface DeferredQueue {
  delete: (messages: SQSMessage[]) => Promise<void>;
  release: (messages: SQSMessage[]) => Promise<void>;
  /** Keep messages invisible this many more seconds. */
  extend: (messages: SQSMessage[], seconds: number) => Promise<void>;
}

export interface DeferredBatch {
  /** The messages held: deleted once their own webhooks were answered. */
  messages: SQSMessage[];
  /**
   * Each webhook with the message it came from. A message whose webhook got
   * no answer stays for redelivery; the others are deleted (a 100-message
   * batch never repeats 99 webhooks for one). Without `message`, a webhook
   * with no answer leaves the whole batch.
   */
  webhooks: {
    requestId: string;
    prepared: PreparedWebhook;
    message?: SQSMessage;
  }[];
}

export interface DeferredOptions {
  maxBytes: number;
  maxMessages: number;
  waitMs?: number;
  now?: () => number;
  deliver?: (prepared: PreparedWebhook) => Promise<WebhookSend>;
}

function bytesOf(batch: DeferredBatch): number {
  let bytes = 0;
  for (const w of batch.webhooks) {
    bytes += w.prepared.body.length + w.prepared.destination.length + 256;
  }
  for (const m of batch.messages) {
    bytes += (m.Body?.length ?? 0) + (m.ReceiptHandle?.length ?? 0) + 512;
  }
  return bytes;
}

export function deferredBudget(env: NodeJS.ProcessEnv = process.env): {
  maxBytes: number;
  maxMessages: number;
} {
  const mb = Number(env.SQS_CONSUMER_DEFERRED_MAX_MB ?? "64");
  const messages = Number(env.SQS_CONSUMER_DEFERRED_MAX_MESSAGES ?? "20000");
  if (!Number.isFinite(mb) || mb < 1 || mb > 4096) {
    throw new Error("SQS_CONSUMER_DEFERRED_MAX_MB must be from 1 to 4096");
  }
  if (!Number.isInteger(messages) || messages < 10 || messages > 1_000_000) {
    throw new Error(
      "SQS_CONSUMER_DEFERRED_MAX_MESSAGES must be an integer from 10 to 1000000",
    );
  }
  return { maxBytes: mb * 1024 * 1024, maxMessages: messages };
}

export class DeferredWebhooks {
  private bytes = 0;
  private messages = 0;
  private readonly pending = new Map<
    Promise<void>,
    { batch: DeferredBatch; settled: boolean }
  >();
  private roomWaiters: Array<() => void> = [];
  private readonly waitMs: number;
  private readonly now: () => number;
  private readonly deliver: (prepared: PreparedWebhook) => Promise<WebhookSend>;

  constructor(
    private readonly queue: DeferredQueue,
    private readonly options: DeferredOptions,
  ) {
    this.waitMs = options.waitMs ?? WEBHOOK_WAIT_MS;
    this.now = options.now ?? (() => Date.now());
    this.deliver = options.deliver ?? ((p) => deliverPreparedWebhook(p));
  }

  /** Bytes and messages held now (for logs and tests). */
  held(): { bytes: number; messages: number; batches: number } {
    return {
      bytes: this.bytes,
      messages: this.messages,
      batches: this.pending.size,
    };
  }

  /** True while a new batch fits the budget (one batch may always enter an empty scheduler). */
  hasRoom(): boolean {
    return (
      this.pending.size === 0 ||
      (this.bytes < this.options.maxBytes &&
        this.messages < this.options.maxMessages)
    );
  }

  /** Resolves once hasRoom() (a settling batch frees its budget). */
  async waitForRoom(): Promise<void> {
    while (!this.hasRoom()) {
      await new Promise<void>((resolve) => this.roomWaiters.push(resolve));
    }
  }

  /**
   * Takes a processed batch: its webhooks are sent `waitMs` after now (the
   * log was stored just before), then its messages are deleted.
   */
  add(batch: DeferredBatch): Promise<void> {
    const size = bytesOf(batch);
    this.bytes += size;
    this.messages += batch.messages.length;
    const dueAt = this.now() + this.waitMs;
    const entry = { batch, settled: false };
    let task: Promise<void> | undefined;
    const done = () => {
      this.bytes -= size;
      this.messages -= batch.messages.length;
      if (task) this.pending.delete(task);
      this.roomWaiters.splice(0).forEach((wake) => wake());
    };
    task = (async () => {
      try {
        await this.queue
          .extend(
            batch.messages,
            Math.ceil((this.waitMs + DELIVERY_BOUND_MS) / 1000),
          )
          .catch((error) =>
            console.error("sqs_consumer_visibility_extend_failed", error),
          );
        const wait = dueAt - this.now();
        if (wait > 0) {
          await new Promise((resolve) => setTimeout(resolve, wait));
        }
        if (entry.settled) {
          // Handed back at a stop while waiting: its redelivery sends these,
          // so sending them here too would deliver each webhook twice.
          return;
        }
        const reports: SideEffectReport[] = await Promise.all(
          batch.webhooks.map(async (w) => ({
            effect: "webhook" as const,
            requestId: w.requestId,
            destination: destinationHost(w.prepared.destination),
            outcome: (await this.deliver(w.prepared)).outcome,
          })),
        );
        logUndelivered(reports);
        if (entry.settled) {
          return; // handed back at a stop meanwhile
        }
        entry.settled = true;
        const unanswered = batch.webhooks.filter(
          (_, index) => reports[index].outcome.status === "retry",
        );
        let deletable = batch.messages;
        if (unanswered.length > 0) {
          console.error(
            `SQS consumer: webhooks got no answer for requests ${unanswered
              .map((w) => w.requestId)
              .join(",")}; left for redelivery`,
          );
          deletable = unanswered.every((w) => w.message !== undefined)
            ? batch.messages.filter(
                (m) => !unanswered.some((w) => w.message === m),
              )
            : [];
        }
        if (deletable.length > 0) {
          await this.queue.delete(deletable);
        }
      } catch (error) {
        entry.settled = true;
        console.error(
          "SQS consumer: deferred webhooks failed; left for redelivery",
          error,
        );
      }
    })();
    this.pending.set(task, entry);
    void task.finally(done);
    return task;
  }

  /**
   * Stopping: waits for the batches held until `deadline` (each is due within
   * 30 s); one still unsettled then is handed back at once (visibility 0) so
   * another replica runs it now rather than after the extended visibility.
   */
  async drain(deadline: number): Promise<void> {
    const all = Promise.all([...this.pending.keys()]);
    const left = deadline - this.now();
    if (left > 0) {
      await Promise.race([
        all,
        new Promise((resolve) => setTimeout(resolve, left).unref?.()),
      ]);
    }
    const unsettled = [...this.pending.values()].filter((e) => !e.settled);
    if (unsettled.length > 0) {
      unsettled.forEach((e) => (e.settled = true));
      await this.queue.release(unsettled.flatMap((e) => e.batch.messages));
    }
  }
}
