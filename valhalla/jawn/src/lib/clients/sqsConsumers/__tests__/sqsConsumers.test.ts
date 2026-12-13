import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import type { Message as SQSMessage } from "@aws-sdk/client-sqs";

jest.mock("../../../../utils/settings", () => ({
  SettingsManager: jest.fn().mockImplementation(() => ({ getSetting: async () => undefined })),
}));

import {
  QueueDeps,
  consumerStop,
  mayStartSideEffects,
  requestStop,
  withMessages,
} from "../sqsConsumers";

/** An SQS queue in memory: a received message is invisible for `visibilityMs`, then comes back. */
class FakeQueue implements QueueDeps {
  private messages = new Map<string, { body: string; visibleAt: number; receipt: number }>();
  deleted: string[] = [];
  released: string[] = [];
  private receipts = 0;
  constructor(private visibilityMs: number) {}
  send(id: string): void {
    this.messages.set(id, { body: JSON.stringify({ id }), visibleAt: 0, receipt: 0 });
  }
  get size(): number {
    return this.messages.size;
  }
  pull = async (count: number): Promise<SQSMessage[]> => {
    const now = Date.now();
    const out: SQSMessage[] = [];
    for (const [id, m] of this.messages) {
      if (out.length >= count) break;
      if (m.visibleAt <= now) {
        m.visibleAt = now + this.visibilityMs;
        m.receipt = ++this.receipts;
        out.push({ MessageId: id, Body: m.body, ReceiptHandle: `${id}#${m.receipt}` });
      }
    }
    return out;
  };
  delete = async (messages: SQSMessage[]): Promise<void> => {
    for (const msg of messages) {
      const [id, receipt] = (msg.ReceiptHandle ?? "").split("#");
      // SQS refuses a stale receipt only after redelivery; delete by the current one.
      if (this.messages.get(id)?.receipt === Number(receipt)) {
        this.messages.delete(id);
        this.deleted.push(id);
      }
    }
  };
  release = async (messages: SQSMessage[]): Promise<void> => {
    for (const msg of messages) {
      const m = this.messages.get(msg.MessageId ?? "");
      if (m) {
        m.visibleAt = 0;
        this.released.push(msg.MessageId ?? "");
      }
    }
  };
}

const never = new Promise<never>(() => undefined);
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

beforeEach(() => {
  consumerStop.stopping = false;
  consumerStop.deadline = undefined;
});

const pass = (queue: FakeQueue, process: (messages: SQSMessage[]) => Promise<boolean | void>) =>
  withMessages({
    queueUrl: "fake",
    sizeSetting: "sqs:request-response-logs",
    queue,
    countOf: async () => 10,
    idleMs: 5,
    process,
  });

describe("Helicone's SQS consumer: a message is deleted only after its side effects", () => {
  test("the batch is deleted after process finished, never before", async () => {
    const queue = new FakeQueue(1000);
    ["a", "b"].forEach((id) => queue.send(id));
    const order: string[] = [];
    const original = queue.delete;
    queue.delete = async (messages) => {
      order.push("delete");
      await original(messages);
    };
    await pass(queue, async () => {
      await tick(20);
      order.push("side effects done");
      return true;
    });
    expect(order).toEqual(["side effects done", "delete"]);
    expect(queue.size).toBe(0);
  });

  test("a batch whose side effects did not finish stays on the queue", async () => {
    const queue = new FakeQueue(1000);
    queue.send("a");
    await pass(queue, async () => false);
    expect(queue.deleted).toEqual([]);
    expect(queue.released).toEqual([]);
    expect(queue.size).toBe(1);
  });

  test("killed mid-batch: every sent event is delivered at least once, and exactly once by request id", async () => {
    const queue = new FakeQueue(50);
    const sent = Array.from({ length: 25 }, (_, i) => `req-${i}`);
    sent.forEach((id) => queue.send(id));
    const deliveries: string[] = []; // what the webhook destination received, in order
    const deliver = async (messages: SQSMessage[]) => {
      for (const msg of messages) {
        deliveries.push(JSON.parse(msg.Body ?? "{}").id);
      }
      return true;
    };
    // Process 1 is killed (SIGKILL) halfway through a batch's side effects:
    // part of the batch reached the destination, the rest never will, and the
    // process never deletes anything.
    void pass(queue, async (messages) => {
      await deliver(messages.slice(0, 4));
      return never;
    });
    await tick(5);
    // Process 2 (the replacement) runs until the queue is empty; the killed
    // batch reappears after its visibility timeout.
    const deadline = Date.now() + 5000;
    while (queue.size > 0 && Date.now() < deadline) {
      await pass(queue, deliver);
      if (queue.size > 0) await tick(10);
    }
    expect(queue.size).toBe(0);
    expect([...new Set(deliveries)].sort()).toEqual([...sent].sort()); // nothing lost
    const repeats = deliveries.length - new Set(deliveries).size;
    expect(repeats).toBe(4); // only the killed batch's delivered part repeats, under the same ids
  });
});

describe("Helicone's SQS consumer on SIGTERM", () => {
  test("stop: no new receive; the batch in hand finishes and is deleted", async () => {
    const queue = new FakeQueue(1000);
    ["a", "b", "c"].forEach((id) => queue.send(id));
    const pulls = jest.fn(queue.pull);
    queue.pull = pulls as any;
    await pass(queue, async () => {
      requestStop(Date.now() + 60_000); // SIGTERM arrives mid-batch
      await tick(10);
      return true;
    });
    expect(queue.deleted.sort()).toEqual(["a", "b", "c"]);
    await pass(queue, async () => true);
    expect(pulls).toHaveBeenCalledTimes(1);
  });

  test("a batch whose side effects cannot finish before the deadline does not start them and is handed back at once", async () => {
    const queue = new FakeQueue(60_000);
    ["a", "b"].forEach((id) => queue.send(id));
    let started = false;
    await pass(queue, async () => {
      requestStop(Date.now() + 1_000);
      if (!mayStartSideEffects(Date.now(), 150_000)) {
        return false; // LogManager answers "draining"
      }
      started = true;
      return true;
    });
    expect(started).toBe(false);
    expect(queue.deleted).toEqual([]);
    expect(queue.released.sort()).toEqual(["a", "b"]);
    expect((await queue.pull(10)).map((m) => m.MessageId).sort()).toEqual(["a", "b"]); // another replica takes them now
  });

  test("mayStartSideEffects: open while running, bounded by the deadline once stopping", () => {
    expect(mayStartSideEffects(0, 150_000)).toBe(true);
    requestStop(200_000);
    expect(mayStartSideEffects(40_000, 150_000)).toBe(true);
    expect(mayStartSideEffects(60_000, 150_000)).toBe(false);
  });
});
