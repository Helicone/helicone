import { describe, expect, it } from "@jest/globals";
import { Message } from "@aws-sdk/client-sqs";
import {
  ConsumerDeps,
  consumeOnce,
  parseConsumerEnvelope,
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
