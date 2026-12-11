import { afterEach, beforeEach, describe, expect, it, jest } from "@jest/globals";

// What reached each store: Helicone's scores queue, and ScoreStore (which on the
// experiential backend writes Experiential's annotation rows), with the org
// scope each ScoreStore call ran in.
const record: {
  queued: { topic: string; count: number }[];
  stored: { scope: string | undefined; requestIds: string[] }[];
  delayed: (() => Promise<unknown>)[];
  storeFails: boolean;
} = { queued: [], stored: [], delayed: [], storeFails: false };

jest.mock("../../../lib/clients/HeliconeQueueProducer", () => ({
  HeliconeQueueProducer: class {
    isQueueEnabled = () => true;
    async sendScoresMessage(messages: unknown[], topic: string) {
      record.queued.push({ topic, count: messages.length });
      return { data: "sent", error: null };
    }
  },
}));
jest.mock("../../../lib/stores/ScoreStore", () => ({
  ScoreStore: class {
    async putScoresIntoClickhouse(versions: { requestId: string }[]) {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { currentClickhouseOrg } = require("../../../lib/db/experientialClickhouse");
      record.stored.push({
        scope: currentClickhouseOrg(),
        requestIds: versions.map((v) => v.requestId),
      });
      return record.storeFails
        ? { data: [], error: null }
        : { data: versions, error: null };
    }
  },
}));
jest.mock("../../../lib/shared/delayedOperationService", () => ({
  DelayedOperationService: class {
    static getTimeoutId() {
      return 0;
    }
    static getInstance() {
      return {
        addDelayedOperation: (_id: unknown, op: () => Promise<unknown>) => {
          record.delayed.push(op);
        },
      };
    }
  },
}));
jest.mock("../../../lib/clients/DataDogClient", () => ({
  dataDogClient: { logHandleResults: () => undefined },
}));
jest.mock("@sentry/node", () => ({ captureException: () => undefined }));

// eslint-disable-next-line import/first
import { ScoreManager } from "../ScoreManager";

const ORG = "55555555-5555-4555-8555-555555555555";
const REQUEST = "66666666-6666-4666-8666-666666666666";

function manager() {
  return new ScoreManager({ organizationId: ORG } as never);
}

async function settle() {
  await new Promise((resolve) => setImmediate(resolve));
}

describe("ScoreManager score writes", () => {
  const before = process.env.CLICKHOUSE_BACKEND;
  beforeEach(() => {
    record.queued = [];
    record.stored = [];
    record.delayed = [];
    record.storeFails = false;
  });
  afterEach(() => {
    if (before === undefined) delete process.env.CLICKHOUSE_BACKEND;
    else process.env.CLICKHOUSE_BACKEND = before;
  });

  it("goes to Experiential's store, never Helicone's queue, on the experiential backend", async () => {
    process.env.CLICKHOUSE_BACKEND = "experiential";
    const result = await manager().addScores(REQUEST, { accuracy: 7, liked: true }, 0);
    await settle();

    expect(result.error).toBeNull();
    expect(record.queued).toEqual([]);
    expect(record.stored).toEqual([{ scope: ORG, requestIds: [REQUEST] }]);

    // The run at shutdown has no request scope of its own: still the caller's org.
    expect(record.delayed).toHaveLength(1);
    await record.delayed[0]();
    expect(record.stored[1]).toEqual({ scope: ORG, requestIds: [REQUEST] });
    expect(record.queued).toEqual([]);
  });

  it("feedback takes the same path", async () => {
    process.env.CLICKHOUSE_BACKEND = "experiential";
    await manager().addBatchScores(
      [
        {
          requestId: REQUEST,
          organizationId: ORG,
          scores: [
            {
              score_attribute_key: "helicone-score-feedback",
              score_attribute_type: "boolean",
              score_attribute_value: 1,
            },
          ],
          createdAt: new Date(),
        },
      ],
      0
    );
    await settle();
    expect(record.queued).toEqual([]);
    expect(record.stored).toEqual([{ scope: ORG, requestIds: [REQUEST] }]);
  });

  it("does not dead-letter to Helicone's queue when the request is not stored yet", async () => {
    process.env.CLICKHOUSE_BACKEND = "experiential";
    record.storeFails = true;
    await manager().addScores(REQUEST, { accuracy: 7 }, 0);
    await settle();
    expect(record.stored).toHaveLength(1);
    expect(record.queued).toEqual([]);
  });

  it("keeps Helicone's queue on Helicone's backend", async () => {
    process.env.CLICKHOUSE_BACKEND = "helicone";
    await manager().addScores(REQUEST, { accuracy: 7 }, 0);
    await settle();
    expect(record.stored).toEqual([]);
    expect(record.queued[0]).toEqual({ topic: "helicone-scores-prod", count: 1 });
  });
});
