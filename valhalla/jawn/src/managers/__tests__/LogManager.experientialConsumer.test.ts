import { describe, expect, it, jest } from "@jest/globals";

// Every handler is a recorder: its name, its constructor options, the org
// scope it ran in, and the chain order.
const record: {
  built: { name: string; options: unknown }[];
  ran: { name: string; scope: string | undefined }[];
  failFor: Set<string>;
} = { built: [], ran: [], failFor: new Set() };

function recorderModule(name: string) {
  return {
    [name]: class {
      private next: { handle: (c: unknown) => Promise<unknown> } | null = null;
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
    // A failed message is reported for redelivery; the other is done.
    expect(outcome.failed).toEqual([b]);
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
