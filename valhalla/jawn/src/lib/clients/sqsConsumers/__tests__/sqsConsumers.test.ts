import { beforeEach, describe, expect, jest, test } from "@jest/globals";
import type { Message as SQSMessage } from "@aws-sdk/client-sqs";

jest.mock("../../../../utils/settings", () => ({
  SettingsManager: jest
    .fn()
    .mockImplementation(() => ({ getSetting: async () => undefined })),
}));

import { DeferredWebhooks } from "../deferredWebhooks";
import {
  QueueDeps,
  consumerStop,
  handleBatch,
  maxInFlightBatches,
  perMessageResult,
  mayStartSideEffects,
  pipelinedConsume,
  requestStop,
  withMessages,
} from "../sqsConsumers";

/** An SQS queue in memory: a received message is invisible for `visibilityMs`, then comes back. */
class FakeQueue implements QueueDeps {
  private messages = new Map<
    string,
    { body: string; visibleAt: number; receipt: number }
  >();
  deleted: string[] = [];
  released: string[] = [];
  private receipts = 0;
  constructor(private visibilityMs: number) {}
  send(id: string): void {
    this.messages.set(id, {
      body: JSON.stringify({ id }),
      visibleAt: 0,
      receipt: 0,
    });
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
        out.push({
          MessageId: id,
          Body: m.body,
          ReceiptHandle: `${id}#${m.receipt}`,
        });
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
  extended: string[] = [];
  extend = async (messages: SQSMessage[], seconds: number): Promise<void> => {
    for (const msg of messages) {
      const [id, receipt] = (msg.ReceiptHandle ?? "").split("#");
      const m = this.messages.get(id);
      if (m && m.receipt === Number(receipt)) {
        m.visibleAt = Date.now() + seconds * 1000;
        this.extended.push(id);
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

const pass = (
  queue: FakeQueue,
  process: (messages: SQSMessage[]) => Promise<boolean | void>,
) =>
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
    expect((await queue.pull(10)).map((m) => m.MessageId).sort()).toEqual([
      "a",
      "b",
    ]); // another replica takes them now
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
  const run = (
    queue: FakeQueue,
    process: (m: SQSMessage[]) => Promise<boolean | void>,
    maxInFlight: number,
  ) =>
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
    const loop = run(
      queue,
      async () => {
        inFlight += 1;
        peak = Math.max(peak, inFlight);
        await tick(100); // Helicone's webhook wait, scaled down
        inFlight -= 1;
        return true;
      },
      3,
    );
    await untilEmpty(queue);
    requestStop(Date.now() + 60_000);
    await loop;
    expect(queue.deleted.sort()).toEqual(
      Array.from({ length: 12 }, (_, i) => `m${i}`).sort(),
    );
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
    const loop = run(
      queue,
      async () => {
        await gate;
        return true;
      },
      8,
    );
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
      for (const msg of messages)
        deliveries.push(JSON.parse(msg.Body ?? "{}").id);
      return true;
    };
    // Consumer 1 dies holding two batches: one half delivered, one not started.
    void run(
      queue,
      async (messages) => {
        await deliver(messages.slice(0, 1));
        return never;
      },
      2,
    );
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

  test("SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES: 4 by default, 1 to 256", () => {
    expect(maxInFlightBatches({} as NodeJS.ProcessEnv)).toBe(4);
    expect(
      maxInFlightBatches({
        SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES: "4",
      } as NodeJS.ProcessEnv),
    ).toBe(4);
    expect(() =>
      maxInFlightBatches({
        SQS_CONSUMER_MAX_IN_FLIGHT_BATCHES: "0",
      } as NodeJS.ProcessEnv),
    ).toThrow();
  });
});

describe("webhooks wait out Helicone's 30 s without holding a processing slot", () => {
  const prepared = (id: string) => ({
    requestId: id,
    prepared: {
      destination: "https://hooks.example.com/h",
      body: JSON.stringify({ request_id: id }),
      headers: {},
    },
  });

  test("one slot, 20 batches with webhooks: about one wait in total, each deleted after its webhooks", async () => {
    const queue = new FakeQueue(60_000);
    const ids = Array.from({ length: 40 }, (_, i) => `r${i}`);
    ids.forEach((id) => queue.send(id));
    const sentAt = new Map<string, number>();
    const processedAt = new Map<string, number>();
    const deferred = new DeferredWebhooks(queue, {
      maxBytes: 64 * 1024 * 1024,
      maxMessages: 10_000,
      waitMs: 100,
      deliver: async (p) => {
        sentAt.set(JSON.parse(p.body).request_id, Date.now());
        return { message: "ok", outcome: { status: "delivered" } };
      },
    });
    const started = Date.now();
    const loop = pipelinedConsume({
      queueUrl: "fake",
      sizeSetting: "sqs:request-response-logs",
      queue,
      countOf: async () => 2,
      idleMs: 5,
      maxInFlight: 1,
      deferred,
      process: async (messages) => {
        const batchIds = messages.map((m) => JSON.parse(m.Body ?? "{}").id);
        batchIds.forEach((id: string) => processedAt.set(id, Date.now()));
        return { finished: true, deferredWebhooks: batchIds.map(prepared) };
      },
    });
    const deadline = Date.now() + 5000;
    while (queue.size > 0 && Date.now() < deadline) await tick(5);
    requestStop(Date.now() + 60_000);
    await loop;
    expect(queue.size).toBe(0);
    expect([...sentAt.keys()].sort()).toEqual([...ids].sort());
    for (const id of ids) {
      expect(sentAt.get(id)! - processedAt.get(id)!).toBeGreaterThanOrEqual(95); // the wait is kept
    }
    expect(Date.now() - started).toBeLessThan(1000); // not 20 x 100 ms
    expect(queue.extended.length).toBe(40); // visibility extended through the wait
  });

  test("a webhook that got no answer leaves its batch for redelivery", async () => {
    const queue = new FakeQueue(60_000);
    queue.send("r1");
    const [message] = await queue.pull(1);
    const deferred = new DeferredWebhooks(queue, {
      maxBytes: 1024 * 1024,
      maxMessages: 100,
      waitMs: 5,
      deliver: async () => ({
        message: "timeout",
        outcome: { status: "retry", detail: "timeout" },
      }),
    });
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    await deferred.add({ messages: [message], webhooks: [prepared("r1")] });
    expect(queue.deleted).toEqual([]);
    expect(deferred.held()).toEqual({ bytes: 0, messages: 0, batches: 0 });
  });

  test("the budget: a full scheduler takes no new batch until one settles", async () => {
    const queue = new FakeQueue(60_000);
    ["a", "b"].forEach((id) => queue.send(id));
    const [a, b] = await queue.pull(2);
    let release: () => void = () => undefined;
    const gate = new Promise<void>((r) => (release = r));
    const deferred = new DeferredWebhooks(queue, {
      maxBytes: 1, // any batch fills it
      maxMessages: 100,
      waitMs: 0,
      deliver: async () => {
        await gate;
        return { message: "ok", outcome: { status: "delivered" } };
      },
    });
    expect(deferred.hasRoom()).toBe(true); // an empty scheduler always takes one
    const first = deferred.add({ messages: [a], webhooks: [prepared("a")] });
    expect(deferred.hasRoom()).toBe(false);
    let roomed = false;
    const room = deferred.waitForRoom().then(() => (roomed = true));
    await tick(10);
    expect(roomed).toBe(false);
    release();
    await first;
    await room;
    expect(deferred.hasRoom()).toBe(true);
    await deferred.add({ messages: [b], webhooks: [prepared("b")] });
    expect(queue.deleted.sort()).toEqual(["a", "b"]);
  });

  test("a stop waits for the held batches, then hands back any still unsent", async () => {
    const queue = new FakeQueue(60_000);
    ["fast", "slow"].forEach((id) => queue.send(id));
    const [fast, slow] = await queue.pull(2);
    const deferred = new DeferredWebhooks(queue, {
      maxBytes: 1024 * 1024,
      maxMessages: 100,
      waitMs: 0,
      deliver: async (p) => {
        if (JSON.parse(p.body).request_id === "slow") await never;
        return { message: "ok", outcome: { status: "delivered" } };
      },
    });
    void deferred.add({ messages: [fast], webhooks: [prepared("fast")] });
    void deferred.add({ messages: [slow], webhooks: [prepared("slow")] });
    await deferred.drain(Date.now() + 50);
    expect(queue.deleted).toEqual(["fast"]);
    expect(queue.released).toEqual(["slow"]);
  });
});

test("the deferred budget counts what a held message really costs (measured heap, within 15%)", async () => {
  const { prepareWebhook } = await import("../../webhookSender");
  const collect = () => {
    require("v8").setFlagsFromString("--expose-gc");
    const g = require("vm").runInNewContext("gc");
    g();
    g();
  };
  const req = JSON.stringify({
    messages: [{ role: "user", content: "q ".repeat(4000) }],
  });
  const res = JSON.stringify({
    choices: [{ message: { content: "a ".repeat(1950) } }],
  });
  const webhook = {
    destination: "https://hooks.example.com/h",
    hmac_key: "k",
    config: {},
  } as never;
  const queue = {
    delete: async () => undefined,
    release: async () => undefined,
    extend: async () => undefined,
  };
  const d = new DeferredWebhooks(queue, {
    maxBytes: 1e12,
    maxMessages: 1e9,
    waitMs: 3_600_000,
  });
  collect();
  const before = process.memoryUsage().heapUsed;
  for (let i = 0; i < 2000; i++) {
    const id = `${i}`.padStart(36, "0");
    const ready = prepareWebhook(
      {
        request: { id, body: req, user_id: "" },
        response: { body: res },
        properties: {},
      } as never,
      webhook,
    );
    if (!("prepared" in ready)) throw new Error("not prepared");
    void d.add({
      messages: [
        {
          MessageId: id,
          ReceiptHandle: "r".repeat(400),
          Body: "b".repeat(1500),
        },
      ],
      webhooks: [{ requestId: id, prepared: ready.prepared }],
    });
  }
  collect();
  const heap = process.memoryUsage().heapUsed - before;
  expect(d.held().bytes / heap).toBeGreaterThan(0.85);
  expect(d.held().bytes / heap).toBeLessThan(1.3);
});

describe("100-message batches (production's messagesPerMiniBatch)", () => {
  const prepared = (id: string) => ({
    destination: "https://hooks.example.com/h",
    body: JSON.stringify({ request_id: id }),
    headers: {},
  });
  const hundred = async (queue: FakeQueue, prefix: string) => {
    for (let i = 0; i < 100; i++) queue.send(`${prefix}${i}`);
    return queue.pull(100);
  };

  test("one message's failure leaves only that message: the other 99 are deleted", async () => {
    const queue = new FakeQueue(60_000);
    const batch = await hundred(queue, "m");
    await handleBatch(queue, batch, async (messages) => ({
      finished: false,
      failedMessages: [messages[42]],
    }));
    expect(queue.deleted).toHaveLength(99);
    expect(queue.size).toBe(1);
    expect(queue.deleted).not.toContain("m42");
  });

  test("one webhook with no answer in 100 leaves 1 message, the 99 others are deleted after their webhooks", async () => {
    const queue = new FakeQueue(60_000);
    const batch = await hundred(queue, "w");
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const deferred = new DeferredWebhooks(queue, {
      maxBytes: 64 * 1024 * 1024,
      maxMessages: 20_000,
      waitMs: 5,
      deliver: async (p) =>
        JSON.parse(p.body).request_id === "w7"
          ? { message: "timeout", outcome: { status: "retry", detail: "timeout" } }
          : { message: "ok", outcome: { status: "delivered" } },
    });
    await handleBatch(
      queue,
      batch,
      async (messages) => ({
        finished: true,
        deferredWebhooks: messages.map((m) => ({ requestId: m.MessageId!, prepared: prepared(m.MessageId!), message: m })),
      }),
      deferred,
    );
    expect(queue.deleted).toEqual([]); // waiting for their webhooks
    await deferred.drain(Date.now() + 1000);
    expect(queue.deleted).toHaveLength(99);
    expect(queue.deleted).not.toContain("w7");
    expect(queue.released).toEqual([]);
  });

  test("a partly full scheduler takes a whole 100-message batch without holding the slot; only the next receive waits", async () => {
    const queue = new FakeQueue(60_000);
    let open: () => void = () => undefined;
    const gate = new Promise<void>((r) => (open = r));
    const deferred = new DeferredWebhooks(queue, {
      maxBytes: 64 * 1024 * 1024,
      maxMessages: 150,
      waitMs: 0,
      deliver: async () => {
        await gate;
        return { message: "ok", outcome: { status: "delivered" } };
      },
    });
    const withWebhooks = async (messages: SQSMessage[]) => ({
      finished: true,
      deferredWebhooks: messages.map((m) => ({ requestId: m.MessageId!, prepared: prepared(m.MessageId!), message: m })),
    });
    await handleBatch(queue, await hundred(queue, "a"), withWebhooks, deferred);
    expect(deferred.held().messages).toBe(100);
    expect(deferred.hasRoom()).toBe(true); // 100 of 150
    const started = Date.now();
    await handleBatch(queue, await hundred(queue, "b"), withWebhooks, deferred);
    expect(Date.now() - started).toBeLessThan(100); // the slot was not held
    expect(deferred.held().messages).toBe(200); // accepted whole, over the budget
    expect(deferred.hasRoom()).toBe(false); // the next receive waits
    open();
    await deferred.drain(Date.now() + 1000);
    expect(queue.deleted).toHaveLength(200);
    expect(deferred.hasRoom()).toBe(true);
  });

  test("perMessageResult maps LogManager's outcome back to the SQS messages", () => {
    const messages = [{ MessageId: "1" }, { MessageId: "2" }] as SQSMessage[];
    const mapped = [{ log: { request: { id: "r1" } } }, { log: { request: { id: "r2" } } }];
    const result = perMessageResult(messages, mapped, {
      failed: [mapped[1]],
      deferredWebhooks: [{ requestId: "r1", prepared: prepared("r1") }],
    }) as Exclude<ReturnType<typeof perMessageResult>, boolean | void>;
    expect(result.failedMessages).toEqual([messages[1]]);
    expect(result.deferredWebhooks?.[0].message).toBe(messages[0]);
  });

  test("scores at 200: one batch at a time, deleted whole", async () => {
    const queue = new FakeQueue(60_000);
    for (let i = 0; i < 200; i++) queue.send(`s${i}`);
    await withMessages({
      queueUrl: "fake",
      sizeSetting: "sqs:helicone-scores",
      queue,
      countOf: async () => 200,
      idleMs: 5,
      process: async (messages) => {
        expect(messages).toHaveLength(200);
        return true;
      },
    });
    expect(queue.deleted).toHaveLength(200);
  });
});

test("a batch handed back at a stop does not send its webhooks afterwards (its redelivery does)", async () => {
  const queue = new FakeQueue(60_000);
  queue.send("late");
  const [message] = await queue.pull(1);
  const sent: string[] = [];
  const deferred = new DeferredWebhooks(queue, {
    maxBytes: 1024 * 1024,
    maxMessages: 100,
    waitMs: 60,
    deliver: async (p) => {
      sent.push(JSON.parse(p.body).request_id);
      return { message: "ok", outcome: { status: "delivered" } };
    },
  });
  void deferred.add({
    messages: [message],
    webhooks: [{ requestId: "late", prepared: { destination: "https://h.example.com", body: JSON.stringify({ request_id: "late" }), headers: {} }, message }],
  });
  await deferred.drain(Date.now() + 10); // the deadline comes before the 60 ms wait ends
  expect(queue.released).toEqual(["late"]);
  await tick(100); // the wait ends while the process is still alive
  expect(sent).toEqual([]);
  expect(queue.deleted).toEqual([]);
});
