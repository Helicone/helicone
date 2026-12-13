import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import type { Message as SQSMessage } from "@aws-sdk/client-sqs";

jest.mock("../../../../utils/settings", () => ({
  SettingsManager: jest.fn().mockImplementation(() => ({ getSetting: async () => undefined })),
}));

import {
  QueueDeps,
  consumerStop,
  handleBatch,
  maxInFlightBatches,
  mayStartSideEffects,
  pipelinedConsume,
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
    // 5 s margin: room to delete or hand back the batch before the deadline.
    expect(mayStartSideEffects(40_000, 150_000)).toBe(true);
    expect(mayStartSideEffects(46_000, 150_000)).toBe(false);
  });
});

describe("Helicone's SQS consumer keeps receiving while batches await their side effects", () => {
  const run = (queue: FakeQueue, process: (m: SQSMessage[]) => Promise<boolean | void>, maxInFlight: number) =>
    pipelinedConsume({
      queueUrl: "fake",
      sizeSetting: "sqs:request-response-logs",
      queue,
      countOf: async () => 2,
      idleMs: 5,
      maxInFlight,
      process,
    });
  const untilEmpty = async (queue: FakeQueue) => {
    const deadline = Date.now() + 5000;
    while (queue.size > 0 && Date.now() < deadline) await tick(5);
  };

  test("batches overlap up to the bound; each is deleted when its own side effects finish", async () => {
    const queue = new FakeQueue(10_000);
    for (let i = 0; i < 12; i++) queue.send(`m${i}`);
    let inFlight = 0;
    let peak = 0;
    const started = Date.now();
    const loop = run(queue, async () => {
      inFlight += 1;
      peak = Math.max(peak, inFlight);
      await tick(100); // Helicone's webhook wait, scaled down
      inFlight -= 1;
      return true;
    }, 3);
    await untilEmpty(queue);
    requestStop(Date.now() + 60_000);
    await loop;
    expect(queue.deleted.sort()).toEqual(Array.from({ length: 12 }, (_, i) => `m${i}`).sort());
    expect(peak).toBe(3);
    // 6 batches of 2, 3 at a time: two waits, not six.
    expect(Date.now() - started).toBeLessThan(450);
  });

  test("a stop: nothing new is received, the batches in hand finish and are deleted", async () => {
    const queue = new FakeQueue(10_000);
    for (let i = 0; i < 4; i++) queue.send(`m${i}`);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const pulls = jest.fn(queue.pull);
    queue.pull = pulls as any;
    const loop = run(queue, async () => {
      await gate;
      return true;
    }, 8);
    await tick(20); // both batches in hand, side effects in flight
    const pullsAtStop = pulls.mock.calls.length;
    requestStop(Date.now() + 60_000);
    for (let i = 4; i < 6; i++) queue.send(`m${i}`); // arrives after the stop
    open();
    await loop;
    expect(queue.deleted.sort()).toEqual(["m0", "m1", "m2", "m3"]);
    expect(pulls.mock.calls.length).toBeLessThanOrEqual(pullsAtStop + 1);
    expect(queue.size).toBe(2); // m4, m5 untouched
  });

  test("a batch received after the stop is handed back before any handler runs", async () => {
    const queue = new FakeQueue(60_000);
    queue.send("late");
    const [message] = await queue.pull(1);
    requestStop(Date.now() + 60_000);
    const process = jest.fn(async () => true);
    await handleBatch(queue, [message], process);
    expect(process).not.toHaveBeenCalled();
    expect(queue.released).toEqual(["late"]);
  });

  test("a pipelined consumer killed with batches in flight loses nothing", async () => {
    const queue = new FakeQueue(50);
    const sent = Array.from({ length: 20 }, (_, i) => `req-${i}`);
    sent.forEach((id) => queue.send(id));
    const deliveries: string[] = [];
    const deliver = async (messages: SQSMessage[]) => {
      for (const msg of messages) deliveries.push(JSON.parse(msg.Body ?? "{}").id);
      return true;
    };
    // Consumer 1 dies holding two batches: one half delivered, one not started.
    void run(queue, async (messages) => {
      await deliver(messages.slice(0, 1));
      return never;
    }, 2);
    await tick(10);
    // Consumer 2 runs until the queue is empty (the dead one's batches come back).
    const loop = run(queue, deliver, 4);
    await untilEmpty(queue);
    requestStop(Date.now() + 60_000);
    await loop;
    expect(queue.size).toBe(0);
    expect([...new Set(deliveries)].sort()).toEqual([...sent].sort());
    expect(deliveries.length - new Set(deliveries).size).toBe(2); // the dead batches' delivered part, same ids
  });

  test("SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES: 32 by default, 1 to 256", () => {
    expect(maxInFlightBatches({} as NodeJS.ProcessEnv)).toBe(32);
    expect(maxInFlightBatches({ SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES: "4" } as NodeJS.ProcessEnv)).toBe(4);
    expect(() => maxInFlightBatches({ SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES: "0" } as NodeJS.ProcessEnv)).toThrow();
  });
});
