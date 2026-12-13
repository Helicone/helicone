import { afterEach, describe, expect, it, jest } from "@jest/globals";

// Every handler is a recorder: its name, its constructor options, the org
// scope it ran in, and the chain order.
const record: {
  built: { name: string; options: unknown }[];
  ran: { name: string; scope: string | undefined }[];
  failFor: Set<string>;
  // handleResults: which ran, which wait on a promise, which throw.
  results: string[];
  hold: Map<string, Promise<void>>;
  throwIn: Set<string>;
  // What each handler reports after its run (lib/experiential/sideEffects.ts).
  reports: Map<string, unknown[]>;
  deferred: Map<string, { requestId: string; prepared: unknown }[]>;
} = {
  built: [],
  ran: [],
  failFor: new Set(),
  results: [],
  hold: new Map(),
  throwIn: new Set(),
  reports: new Map(),
  deferred: new Map(),
};

function recorderModule(name: string) {
  return {
    [name]: class {
      private next: { handle: (c: unknown) => Promise<unknown> } | null = null;
      get reports() {
        return record.reports.get(name) ?? [];
      }
      // WebhookHandler's prepared webhooks (deferDelivery): what each test set.
      get deferred() {
        return record.deferred.get(name) ?? [];
      }
      constructor(...args: unknown[]) {
        record.built.push({ name, options: args[args.length - 1] });
      }
      setNext(handler: { handle: (c: unknown) => Promise<unknown> }) {
        this.next = handler;
        return handler;
      }
      async handle(context: { message: { log: { request: { id: string } } } }) {
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { currentClickhouseOrg } = require("../../lib/db/experientialClickhouse");
        record.ran.push({ name, scope: currentClickhouseOrg() });
        if (record.failFor.has(`${name}:${context.message.log.request.id}`)) {
          return { data: null, error: "boom" };
        }
        return this.next ? this.next.handle(context) : { data: "done", error: null };
      }
      async handleResults() {
        record.results.push(name);
        const hold = record.hold.get(name);
        if (hold) {
          await hold;
        }
        if (record.throwIn.has(name)) {
          throw new Error(`${name} threw`);
        }
        return { data: "ok", error: null };
      }
    },
  };
}

jest.mock("../../lib/handlers/AuthenticationHandler", () => recorderModule("AuthenticationHandler"));
jest.mock("../../lib/handlers/RateLimitHandler", () => recorderModule("RateLimitHandler"));
jest.mock("../../lib/handlers/S3ReaderHandler", () => recorderModule("S3ReaderHandler"));
jest.mock("../../lib/handlers/RequestBodyHandler", () => recorderModule("RequestBodyHandler"));
jest.mock("../../lib/handlers/ResponseBodyHandler", () => recorderModule("ResponseBodyHandler"));
jest.mock("../../lib/handlers/PromptHandler", () => recorderModule("PromptHandler"));
jest.mock("../../lib/handlers/OnlineEvalHandler", () => recorderModule("OnlineEvalHandler"));
jest.mock("../../lib/handlers/StripeIntegrationHandler", () => recorderModule("StripeIntegrationHandler"));
jest.mock("../../lib/handlers/LoggingHandler", () => recorderModule("LoggingHandler"));
jest.mock("../../lib/handlers/PostHogHandler", () => recorderModule("PostHogHandler"));
jest.mock("../../lib/handlers/LytixHandler", () => recorderModule("LytixHandler"));
jest.mock("../../lib/handlers/WebhookHandler", () => recorderModule("WebhookHandler"));
jest.mock("../../lib/handlers/SegmentLogHandler", () => recorderModule("SegmentLogHandler"));
jest.mock("../../lib/handlers/StripeLogHandler", () => recorderModule("StripeLogHandler"));
jest.mock("../../lib/experiential/consumerHandlers", () => ({
  ...recorderModule("ExperientialOrgHandler"),
  ...recorderModule("MessageBodiesHandler"),
}));
jest.mock("../../lib/shared/db/s3Client", () => ({ S3Client: class {} }));
jest.mock("../../lib/stores/LogStore", () => ({ LogStore: class {} }));
jest.mock("../../lib/stores/RateLimitStore", () => ({ RateLimitStore: class {} }));
jest.mock("../../lib/stores/request/VersionedRequestStore", () => ({ VersionedRequestStore: class {} }));
jest.mock("../../lib/stores/WebhookStore", () => ({ WebhookStore: class {} }));
jest.mock("../../lib/clients/DataDogClient", () => ({
  dataDogClient: { logDistributionMetric: () => undefined, logHandleResults: () => undefined },
}));
jest.mock("../../lib/clients/HeliconeQueueProducer", () => ({ HeliconeQueueProducer: class {} }));

// eslint-disable-next-line import/first
import { LogManager } from "../LogManager";

const ORG = "44444444-4444-4444-8444-444444444444";

function message(id: string) {
  return {
    authorization: "",
    heliconeMeta: { omitRequestLog: false, omitResponseLog: false, webhookEnabled: false },
    log: {
      request: { id, requestCreatedAt: new Date(), properties: {} },
      response: { id, responseCreatedAt: new Date(), status: 200 },
    },
  } as never;
}

describe("LogManager on Experiential's log consumer (verify-3b F1)", () => {
  it("runs Helicone's chain minus the stores, inside the log's organization scope", async () => {
    record.built = [];
    record.ran = [];
    record.failFor = new Set(["WebhookHandler:req-b"]);
    const a = message("req-a");
    const b = message("req-b");
    const outcome = await new LogManager().processLogEntries(
      [a, b],
      {},
      {
        experiential: {
          organizationOf: () => ORG,
          bodiesOf: () => ({ request: "{}", response: "{}" }),
        },
      }
    );
    const chain = record.ran.filter((r) => r.scope !== undefined);
    const orderA = record.ran.slice(0, 12).map((r) => r.name);
    expect(orderA).toEqual([
      "ExperientialOrgHandler",
      "RateLimitHandler",
      "MessageBodiesHandler",
      "RequestBodyHandler",
      "ResponseBodyHandler",
      "PromptHandler",
      "OnlineEvalHandler",
      "StripeIntegrationHandler",
      "LoggingHandler",
      "PostHogHandler",
      "LytixHandler",
      "WebhookHandler",
    ]);
    const names = new Set(record.ran.map((r) => r.name));
    // Never re-authenticated, never read from Helicone's S3, never metered here.
    expect(names.has("AuthenticationHandler")).toBe(false);
    expect(names.has("S3ReaderHandler")).toBe(false);
    expect(names.has("StripeLogHandler")).toBe(false);
    expect(chain.length).toBe(record.ran.length);
    expect(new Set(chain.map((r) => r.scope))).toEqual(new Set([ORG]));
    const options = (name: string) => record.built.find((b2) => b2.name === name)?.options;
    expect(options("LoggingHandler")).toEqual({ postgresOnly: true });
    expect(options("RateLimitHandler")).toEqual({ samplingDecidedUpstream: true });
    // A failed message makes its batch redo whole, side effects included
    // (the consumer sends one message per batch, so only that one comes back).
    expect(new Set(outcome.failed)).toEqual(new Set([a, b]));
    expect(record.results).not.toContain("WebhookHandler");
  });

  it("Helicone's own consumers keep the full chain", async () => {
    record.built = [];
    record.ran = [];
    record.failFor = new Set();
    await new LogManager().processLogEntries([message("req-c")], {});
    const names = record.ran.map((r) => r.name);
    expect(names[0]).toBe("AuthenticationHandler");
    expect(names).toContain("S3ReaderHandler");
    expect(names[names.length - 1]).toBe("StripeLogHandler");
    expect(record.built.find((b) => b.name === "LoggingHandler")?.options).toEqual({ postgresOnly: false });
  });
});

const SIDE_EFFECTS = ["PostHogHandler", "LytixHandler", "SegmentLogHandler", "WebhookHandler"];

function experientialOptions(mayStart?: () => boolean) {
  return {
    experiential: {
      organizationOf: () => ORG,
      bodiesOf: () => ({ request: "{}", response: "{}" }),
      mayStartSideEffects: mayStart,
    },
  };
}

function reset() {
  record.built = [];
  record.ran = [];
  record.failFor = new Set();
  record.results = [];
  record.hold = new Map();
  record.throwIn = new Set();
  record.reports = new Map();
}

describe("side effects on Experiential's consumer", () => {
  const before = process.env.EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS;
  afterEach(() => {
    if (before === undefined) delete process.env.EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS;
    else process.env.EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS = before;
  });

  it("awaits all four before the message is done, with ids stable across redeliveries", async () => {
    reset();
    let release: () => void = () => undefined;
    record.hold.set("WebhookHandler", new Promise((resolve) => (release = resolve)));
    let settled = false;
    const run = new LogManager()
      .processLogEntries([message("req-d")], {}, experientialOptions())
      .then((outcome) => {
        settled = true;
        return outcome;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    expect(SIDE_EFFECTS.every((name) => record.results.includes(name))).toBe(true);
    release();
    expect((await run).failed).toEqual([]);
    const options = (name: string) => record.built.find((b) => b.name === name)?.options;
    expect(options("PostHogHandler")).toEqual({ awaitDelivery: true });
    expect(options("SegmentLogHandler")).toEqual({ stableMessageIds: true });
    expect(options("WebhookHandler")).toEqual({ waitForLogging: false, deferDelivery: false });
  });

  it("leaves the message for redelivery when one does not finish in time", async () => {
    reset();
    process.env.EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS = "1";
    record.hold.set("PostHogHandler", new Promise(() => undefined));
    const m = message("req-e");
    const outcome = await new LogManager().processLogEntries([m], {}, experientialOptions());
    expect(outcome.failed).toEqual([m]);
  });

  it("leaves the message for redelivery when one throws", async () => {
    reset();
    record.throwIn.add("SegmentLogHandler");
    const m = message("req-f");
    const outcome = await new LogManager().processLogEntries([m], {}, experientialOptions());
    expect(outcome.failed).toEqual([m]);
  });

  it("a draining consumer starts none and leaves the message", async () => {
    reset();
    const m = message("req-g");
    const outcome = await new LogManager().processLogEntries(
      [m],
      {},
      experientialOptions(() => false)
    );
    expect(outcome.failed).toEqual([m]);
    expect(record.results.filter((name) => SIDE_EFFECTS.includes(name))).toEqual([]);
  });

  it("Helicone's consumer still fires them without waiting", async () => {
    reset();
    record.hold.set("WebhookHandler", new Promise(() => undefined));
    const outcome = await new LogManager().processLogEntries([message("req-h")], {});
    expect(outcome.failed).toEqual([]);
    const options = (name: string) => record.built.find((b) => b.name === name)?.options;
    expect(options("PostHogHandler")).toEqual({ awaitDelivery: false });
    expect(options("WebhookHandler")).toEqual({ waitForLogging: true, deferDelivery: false });
  });

  it("a side effect with no answer from its destination brings the message back", async () => {
    reset();
    const lines: string[] = [];
    const error = jest.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    record.reports.set("WebhookHandler", [
      {
        effect: "webhook",
        requestId: "req-i",
        destination: "hooks.example.com",
        outcome: { status: "retry", detail: "network_error: ECONNRESET" },
      },
    ]);
    record.reports.set("PostHogHandler", [
      { effect: "posthog", requestId: "req-i", destination: "app.posthog.com", outcome: { status: "delivered" } },
    ]);
    const m = message("req-i");
    const outcome = await new LogManager().processLogEntries([m], {}, experientialOptions());
    error.mockRestore();
    expect(outcome.failed).toEqual([m]);
    const logged = lines.filter((line) => line.startsWith("experiential_side_effect_undelivered"));
    expect(logged).toHaveLength(1);
    expect(JSON.parse(logged[0].split(" ").slice(1).join(" "))).toEqual({
      effect: "webhook",
      request_id: "req-i",
      destination: "hooks.example.com",
      status: "retry",
      reason: "network_error: ECONNRESET",
      retried: true,
    });
  });

  it("a destination's own answer is finished: logged, not retried", async () => {
    reset();
    const lines: string[] = [];
    const error = jest.spyOn(console, "error").mockImplementation((line: unknown) => {
      lines.push(String(line));
    });
    record.reports.set("WebhookHandler", [
      {
        effect: "webhook",
        requestId: "req-j",
        destination: "hooks.example.com",
        outcome: { status: "answered", detail: "Webhook request failed with status 500" },
      },
    ]);
    record.reports.set("SegmentLogHandler", [
      {
        effect: "segment",
        requestId: "req-j",
        destination: "api.segment.io",
        outcome: { status: "skipped", detail: "Skipping webhook due to sample rate" },
      },
    ]);
    const outcome = await new LogManager().processLogEntries([message("req-j")], {}, experientialOptions());
    error.mockRestore();
    expect(outcome.failed).toEqual([]);
    const logged = lines.filter((line) => line.startsWith("experiential_side_effect_undelivered"));
    expect(logged.map((line) => JSON.parse(line.split(" ").slice(1).join(" ")).retried)).toEqual([
      false,
      false,
    ]);
  });
});

describe("side effects on Helicone's SQS consumer (awaitSideEffects)", () => {
  const SIDE_EFFECTS = ["PostHogHandler", "LytixHandler", "SegmentLogHandler", "WebhookHandler"];
  afterEach(() => {
    record.results = [];
    record.hold = new Map();
    record.throwIn = new Set();
    record.reports = new Map();
    record.failFor = new Set();
  });

  it("awaits PostHog, Lytix, Segment and webhooks before it answers, under stable ids", async () => {
    record.built = [];
    let release: () => void = () => undefined;
    record.hold.set("WebhookHandler", new Promise<void>((resolve) => (release = resolve)));
    const a = message("req-a");
    let answered = false;
    const pending = new LogManager()
      .processLogEntries([a], {}, { awaitSideEffects: {} })
      .then((outcome) => {
        answered = true;
        return outcome;
      });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(answered).toBe(false); // the webhook has not answered yet
    release();
    const outcome = await pending;
    expect(outcome.failed).toEqual([]);
    expect(SIDE_EFFECTS.every((name) => record.results.includes(name))).toBe(true);
    const options = (name: string) => record.built.find((b) => b.name === name)?.options;
    expect(options("PostHogHandler")).toEqual({ awaitDelivery: true });
    expect(options("SegmentLogHandler")).toEqual({ stableMessageIds: true });
    // Helicone's own chain otherwise: it authenticates, and webhooks wait for the log.
    expect(record.built.some((b) => b.name === "AuthenticationHandler")).toBe(true);
    expect(options("WebhookHandler")).toEqual({ waitForLogging: true, deferDelivery: false });
  });

  it("with deferWebhooks the webhooks are prepared, not sent: the consumer sends them after the wait", async () => {
    record.built = [];
    const outcome = await new LogManager().processLogEntries([message("req-a")], {}, {
      awaitSideEffects: { deferWebhooks: true },
    });
    expect(outcome.failed).toEqual([]);
    const options = (name: string) => record.built.find((b) => b.name === name)?.options;
    expect(options("WebhookHandler")).toEqual({ waitForLogging: true, deferDelivery: true });
  });

  it("a side effect with no answer redelivers only its own message, and its webhook waits for that run", async () => {
    record.reports = new Map([
      ["PostHogHandler", [{ effect: "posthog", requestId: "req-b", destination: "x", outcome: { status: "retry", detail: "timeout" } }]],
    ]);
    record.deferred = new Map([
      ["WebhookHandler", [{ requestId: "req-a", prepared: {} }, { requestId: "req-b", prepared: {} }]],
    ]);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const a = message("req-a");
    const b = message("req-b");
    const outcome = await new LogManager().processLogEntries([a, b], {}, {
      awaitSideEffects: { deferWebhooks: true },
    });
    expect(outcome.failed).toEqual([b]);
    expect(outcome.deferredWebhooks?.map((w) => w.requestId)).toEqual(["req-a"]);
    record.deferred = new Map();
  });

  it("a side effect that failed leaves the batch for redelivery", async () => {
    record.throwIn = new Set(["WebhookHandler"]);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const a = message("req-a");
    const b = message("req-b");
    const outcome = await new LogManager().processLogEntries([a, b], {}, { awaitSideEffects: {} });
    expect(outcome.failed).toEqual([a, b]);
  });

  it("while stopping, side effects that could not finish do not start; the batch is left for redelivery", async () => {
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    const a = message("req-a");
    const outcome = await new LogManager().processLogEntries(
      [a],
      {},
      { awaitSideEffects: { mayStartSideEffects: () => false } }
    );
    expect(outcome.failed).toEqual([a]);
    expect(SIDE_EFFECTS.some((name) => record.results.includes(name))).toBe(false);
  });

  it("without it (Helicone's original, async-log routes) they are not awaited", async () => {
    record.hold.set("WebhookHandler", new Promise<void>(() => undefined));
    const outcome = await new LogManager().processLogEntries([message("req-a")], {});
    expect(outcome.failed).toEqual([]);
  });
});
