import { describe, expect, it } from "@jest/globals";
import { Message } from "@aws-sdk/client-sqs";
import {
  ConsumerDeps,
  consumeOnce,
  parseConsumerEnvelope,
  startExperientialConsumer,
  toKafkaMessage,
} from "../experientialConsumer";
import {
  ExperientialOrgHandler,
  MessageBodiesHandler,
} from "../consumerHandlers";
import { AbstractLogHandler } from "../../handlers/AbstractLogHandler";
import { HandlerContext } from "../../handlers/HandlerContext";
import { ok, PromiseGenericResult } from "../../../packages/common/result";
import { OrgParams } from "../../../packages/common/auth/types";

const ORG = "33333333-3333-4333-8333-333333333333";
// jawn's in-memory cache key (set on every deployment; AuthenticationHandler needs it too).
process.env.REQUEST_CACHE_KEY = process.env.REQUEST_CACHE_KEY ?? "ab".repeat(32);

function envelope(requestId: string, extra: Record<string, unknown> = {}) {
  return {
    v: 1,
    helicone_org_id: ORG,
    request_id: requestId,
    message: {
      heliconeMeta: { omitRequestLog: false, omitResponseLog: false, webhookEnabled: true },
      log: {
        request: {
          id: requestId,
          userId: "u",
          properties: {},
          heliconeApiKeyId: 7,
          targetUrl: "",
          provider: "OPENAI",
          bodySize: 2,
          path: "/v1/chat/completions",
          requestCreatedAt: "2026-12-10T10:00:00.000Z",
          isStream: false,
        },
        response: {
          id: "r",
          status: 200,
          bodySize: 2,
          responseCreatedAt: "2026-12-10T10:00:01.000Z",
          delayMs: 1000,
        },
      },
    },
    bodies: { request: '{"model":"m"}', response: '{"choices":[]}' },
    bodies_object: null,
    ...extra,
  };
}

function sqs(body: unknown, id: string): Message {
  return {
    MessageId: id,
    ReceiptHandle: `rh-${id}`,
    Body: typeof body === "string" ? body : JSON.stringify(body),
  };
}

describe("parseConsumerEnvelope", () => {
  it("reads the platform's message and revives Helicone's dates", () => {
    const parsed = parseConsumerEnvelope(JSON.stringify(envelope("req-1")));
    const kafka = toKafkaMessage(parsed);
    expect(kafka.authorization).toBe("");
    expect(kafka.log.request.requestCreatedAt).toBeInstanceOf(Date);
    expect(kafka.log.response.responseCreatedAt).toBeInstanceOf(Date);
    expect(parsed.bodies?.request).toBe('{"model":"m"}');
  });

  it("refuses a malformed or mismatched message", () => {
    expect(() => parseConsumerEnvelope("not json")).toThrow();
    expect(() => parseConsumerEnvelope(JSON.stringify({ ...envelope("a"), v: 2 }))).toThrow("version");
    expect(() =>
      parseConsumerEnvelope(JSON.stringify({ ...envelope("a"), helicone_org_id: "x" }))
    ).toThrow("UUID");
    expect(() =>
      parseConsumerEnvelope(JSON.stringify({ ...envelope("a"), request_id: "b" }))
    ).toThrow("differs");
  });
});

describe("consumeOnce (at least once)", () => {
  function deps(failIds: string[] = []) {
    const deleted: string[] = [];
    const objects: string[] = [];
    const seen: { id: string; org: string; request?: string }[] = [];
    const queue: Message[] = [];
    const d: ConsumerDeps = {
      receive: async () => queue.splice(0, queue.length),
      delete: async (messages) => {
        deleted.push(...messages.map((m) => m.MessageId ?? ""));
      },
      release: async () => undefined,
      readObject: async (bucket, key) => {
        objects.push(`${bucket}/${key}`);
        return JSON.stringify({ request: "from-object", response: "{}" });
      },
      process: async (messages, options) => {
        for (const message of messages) {
          seen.push({
            id: message.log.request.id,
            org: options.organizationOf(message),
            request: options.bodiesOf(message)?.request,
          });
        }
        return { failed: messages.filter((m) => failIds.includes(m.log.request.id)) };
      },
    };
    return { d, queue, deleted, objects, seen };
  }

  it("deletes only what its handlers finished; failures and unreadable messages stay", async () => {
    const { d, queue, deleted, seen } = deps(["req-2"]);
    queue.push(
      sqs(envelope("req-1"), "m1"),
      sqs(envelope("req-2"), "m2"),
      sqs("{broken", "m3")
    );
    const outcome = await consumeOnce(d);
    expect(outcome).toEqual({ processed: 1, failed: 1, unreadable: 1 });
    expect(deleted).toEqual(["m1"]);
    expect(seen.map((s) => [s.id, s.org])).toEqual([
      ["req-1", ORG],
      ["req-2", ORG],
    ]);
  });

  it("reads bodies too large for the queue from their object", async () => {
    const { d, queue, objects, seen } = deps();
    queue.push(
      sqs(
        envelope("req-3", { bodies: null, bodies_object: { bucket: "raw", key: "helicone-consumer/x.json" } }),
        "m4"
      )
    );
    await consumeOnce(d);
    expect(objects).toEqual(["raw/helicone-consumer/x.json"]);
    expect(seen[0].request).toBe("from-object");
  });
});

describe("side effects and stopping", () => {
  // A queue double: receive hands out what is queued, else long-polls briefly
  // and answers empty (as SQS's ReceiveMessage with its 20 s wait; never aborted).
  function harness() {
    const queue: Message[] = [];
    const deleted: string[] = [];
    const released: string[] = [];
    const calls: { ids: string[]; mayStart: boolean | undefined }[] = [];
    let receives = 0;
    let gate: () => void = () => undefined;
    const chainDone = new Promise<void>((resolve) => {
      gate = resolve;
    });
    let sideEffectsDone: () => void = () => undefined;
    const sideEffects = new Promise<void>((resolve) => {
      sideEffectsDone = resolve;
    });
    const started: string[] = [];
    const deps: ConsumerDeps = {
      receive: () => {
        receives += 1;
        if (queue.length > 0) {
          return Promise.resolve(queue.splice(0, queue.length));
        }
        return new Promise((resolve) => setTimeout(() => resolve([]), 5));
      },
      delete: async (messages) => {
        deleted.push(...messages.map((m) => m.MessageId ?? ""));
      },
      release: async (messages) => {
        released.push(...messages.map((m) => m.MessageId ?? ""));
      },
      readObject: async () => "{}",
      process: async (messages, options) => {
        // The chain, then the side effects (as LogManager runs them).
        await chainDone;
        const mayStart = options.mayStartSideEffects?.();
        calls.push({ ids: messages.map((m) => m.log.request.id), mayStart });
        if (mayStart === false) {
          return { failed: messages };
        }
        started.push(...messages.map((m) => m.log.request.id));
        await sideEffects;
        return { failed: [] };
      },
    };
    return {
      deps,
      queue,
      deleted,
      released,
      calls,
      started,
      receives: () => receives,
      finishChain: () => gate(),
      finishSideEffects: () => sideEffectsDone(),
    };
  }

  const env = { EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS: "10" } as NodeJS.ProcessEnv;
  const tick = () => new Promise((resolve) => setImmediate(resolve));

  it("runs one chain per message", async () => {
    const h = harness();
    h.queue.push(sqs(envelope("req-a"), "ma"), sqs(envelope("req-b"), "mb"));
    h.finishChain();
    h.finishSideEffects();
    await consumeOnce(h.deps);
    expect(h.calls.map((c) => c.ids)).toEqual([["req-a"], ["req-b"]]);
    expect(h.deleted.sort()).toEqual(["ma", "mb"]);
  });

  it("a stop takes nothing new, lets side effects in flight finish, then deletes", async () => {
    const h = harness();
    h.queue.push(sqs(envelope("req-c"), "mc"));
    const consumer = startExperientialConsumer("q", env, h.deps);
    await tick();
    h.finishChain();
    await tick();
    expect(h.started).toEqual(["req-c"]);

    let stopped = false;
    const stopping = consumer.stop(Date.now() + 60_000).then(() => {
      stopped = true;
    });
    await tick();
    // The side effects are still in flight: not deleted, the loop not ended.
    expect(h.deleted).toEqual([]);
    expect(stopped).toBe(false);

    h.finishSideEffects();
    await stopping;
    expect(h.deleted).toEqual(["mc"]);
    expect(h.released).toEqual([]);
  });

  it("past the deadline a message starts no side effects and is handed back", async () => {
    const h = harness();
    h.queue.push(sqs(envelope("req-d"), "md"));
    const consumer = startExperientialConsumer("q", env, h.deps);
    await tick();
    // Stop with less time left than the side effects' bound (10 s).
    const stopping = consumer.stop(Date.now() + 5_000);
    h.finishChain();
    await stopping;
    expect(h.calls).toEqual([{ ids: ["req-d"], mayStart: false }]);
    expect(h.started).toEqual([]);
    expect(h.deleted).toEqual([]);
    expect(h.released).toEqual(["md"]);
  });
});

describe("nothing received is left invisible at a stop", () => {
  function deps(overrides: Partial<ConsumerDeps>): ConsumerDeps & { released: string[]; processed: string[] } {
    const released: string[] = [];
    const processed: string[] = [];
    return {
      released,
      processed,
      receive: async () => [],
      delete: async () => undefined,
      release: async (messages) => {
        released.push(...messages.map((m) => m.MessageId ?? ""));
      },
      readObject: async () => "{}",
      process: async (messages) => {
        processed.push(...messages.map((m) => m.log.request.id));
        return { failed: [] };
      },
      ...overrides,
    };
  }

  it("a receive in flight at the stop is awaited, not aborted, and what it returns is handed back unprocessed", async () => {
    // The 2026-12-13 rehearsal: a stop aborted the long poll after SQS had
    // already handed out 3 messages; they reappeared 960 s later.
    let answer: (messages: Message[]) => void = () => undefined;
    let receives = 0;
    const d = deps({
      receive: () => {
        receives += 1;
        if (receives > 1) return new Promise((resolve) => setTimeout(() => resolve([]), 5));
        return new Promise((resolve) => {
          answer = resolve;
        });
      },
    });
    const consumer = startExperientialConsumer("q", { EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS: "10" } as NodeJS.ProcessEnv, d);
    await new Promise((resolve) => setImmediate(resolve));
    let stopped = false;
    const stopping = consumer.stop(Date.now() + 60_000).then(() => {
      stopped = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(stopped).toBe(false); // still waiting for the receive
    answer([
      sqs(envelope("req-x"), "mx"),
      sqs(envelope("req-y"), "my"),
      sqs(envelope("req-z"), "mz"),
    ]);
    await stopping;
    expect(d.released.sort()).toEqual(["mx", "my", "mz"]);
    expect(d.processed).toEqual([]);
  });

  it("a body object that cannot be read now is retried, and handed back at a stop", async () => {
    const withObject = (id: string, mid: string) => {
      const m = sqs(envelope(id), mid);
      const body = JSON.parse(m.Body ?? "{}");
      body.bodies = null;
      body.bodies_object = { bucket: "b", key: `k-${id}` };
      return { ...m, Body: JSON.stringify(body) };
    };
    let stopping = false;
    const d = deps({
      receive: async () => [withObject("req-o", "mo")],
      readObject: async () => {
        stopping = true; // the stop arrives while the object is read
        throw new Error("S3 unavailable");
      },
    });
    const outcome = await consumeOnce(d, { stopping: () => stopping });
    expect(outcome).toEqual({ processed: 0, failed: 1, unreadable: 0 });
    expect(d.released).toEqual(["mo"]);
  });
});

class Recorder extends AbstractLogHandler {
  public context: HandlerContext | undefined;
  async handle(context: HandlerContext): PromiseGenericResult<string> {
    this.context = context;
    return ok("done");
  }
}

describe("the replaced handlers", () => {
  it("ExperientialOrgHandler loads the stored organization, never a key", async () => {
    const asked: string[] = [];
    const handler = new ExperientialOrgHandler(
      () => ORG,
      async (auth) => {
        asked.push(auth.organizationId);
        return ok({ id: ORG, tier: "free", percentLog: 100_000 } as unknown as OrgParams);
      }
    );
    const next = new Recorder();
    handler.setNext(next);
    const kafka = toKafkaMessage(parseConsumerEnvelope(JSON.stringify(envelope("req-9"))));
    const result = await handler.handle(new HandlerContext(kafka));
    expect(result.error).toBeNull();
    expect(asked).toEqual([ORG]);
    expect(next.context?.authParams).toEqual({ organizationId: ORG, heliconeApiKeyId: 7 });
    expect(next.context?.orgParams?.id).toBe(ORG);
  });

  it("MessageBodiesHandler gives the chain the message's raw bodies, or none", async () => {
    const kafka = toKafkaMessage(parseConsumerEnvelope(JSON.stringify(envelope("req-10"))));
    const withBodies = new MessageBodiesHandler(() => ({ request: "q", response: "a" }));
    const next = new Recorder();
    withBodies.setNext(next);
    await withBodies.handle(new HandlerContext(kafka));
    expect(next.context?.rawLog).toEqual({ rawRequestBody: "q", rawResponseBody: "a" });

    const without = new MessageBodiesHandler(() => undefined);
    const after = new Recorder();
    without.setNext(after);
    await without.handle(new HandlerContext(kafka));
    expect(after.context?.rawLog.rawRequestBody).toBeUndefined();
  });
});
