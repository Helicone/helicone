/**
 * The Experiential log sink: retries, the bounded fallback, the queue consumer.
 */
import { describe, expect, it, vi } from "vitest";
import {
  FallbackMessage,
  HeliconeLog,
  deliverLog,
  drainFallbackBatch,
  logSinkMode,
  postLogs,
} from "../../src/lib/experiential/ExperientialLogSink";

const SECRET = "s".repeat(40);

function log(overrides: Partial<HeliconeLog> = {}): HeliconeLog {
  return {
    v: 1,
    region: "us",
    helicone_org_id: "22222222-2222-4222-8222-222222222222",
    request_id: "5b0c1c2e-0000-4000-8000-000000000001",
    request_created_at: "2026-12-07T12:00:00.000Z",
    status: 200,
    model: "gpt-4o-mini",
    provider: "OPENAI",
    properties: {},
    bodies: { request: "{}", response: '{"ok":true}' },
    ...overrides,
  };
}

function fakeQueue() {
  const sent: FallbackMessage[] = [];
  return {
    sent,
    queue: {
      send: vi.fn(async (body: FallbackMessage) => void sent.push(body)),
    } as unknown as Queue,
  };
}

function fakeKv() {
  const store = new Map<string, string>();
  return {
    store,
    kv: {
      put: vi.fn(
        async (key: string, value: string) => void store.set(key, value)
      ),
      get: vi.fn(async (key: string) => store.get(key) ?? null),
      delete: vi.fn(async (key: string) => void store.delete(key)),
    } as unknown as KVNamespace,
  };
}

const noSleep = async () => {};

describe("logSinkMode", () => {
  it("defaults to the old S3 + SQS path", () => {
    expect(logSinkMode({ LOG_SINK: undefined })).toBe("sqs");
    expect(logSinkMode({ LOG_SINK: "nonsense" })).toBe("sqs");
    expect(logSinkMode({ LOG_SINK: "experiential" })).toBe("experiential");
    expect(logSinkMode({ LOG_SINK: "both" })).toBe("both");
  });
});

describe("postLogs", () => {
  it("posts the batch with the bearer secret and no caller credential", async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ accepted: 1, rejected: [] })
    );
    const outcome = await postLogs(
      {
        EXPERIENTIAL_INGEST_URL: "https://api.example/",
        EXPERIENTIAL_INGEST_SECRET: SECRET,
      },
      [log()],
      fetcher as unknown as typeof fetch
    );
    expect(outcome).toBe("delivered");
    const [url, init] = fetcher.mock.calls[0] as unknown as [
      string,
      RequestInit,
    ];
    expect(url).toBe("https://api.example/api/helicone/ingest/v1/logs");
    expect((init.headers as Record<string, string>).Authorization).toBe(
      `Bearer ${SECRET}`
    );
    expect(String(init.body)).not.toContain("sk-helicone");
  });

  it("names the batch's org for the ingest's per-org fairness, only when it has one", async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ accepted: 1, rejected: [] })
    );
    const env = {
      EXPERIENTIAL_INGEST_URL: "https://api.example",
      EXPERIENTIAL_INGEST_SECRET: SECRET,
    };
    const other = "33333333-3333-4333-8333-333333333333";
    await postLogs(env, [log(), log()], fetcher as unknown as typeof fetch);
    await postLogs(
      env,
      [log(), log({ helicone_org_id: other })],
      fetcher as unknown as typeof fetch
    );
    const headers = fetcher.mock.calls.map(
      (call) =>
        ((call as unknown as [string, RequestInit])[1].headers ?? {}) as Record<
          string,
          string
        >
    );
    expect(headers[0]["X-Helicone-Organization-Id"]).toBe(
      "22222222-2222-4222-8222-222222222222"
    );
    expect(headers[1]["X-Helicone-Organization-Id"]).toBeUndefined();
  });

  it("gzips a large batch", async () => {
    const fetcher = vi.fn(async () =>
      Response.json({ accepted: 1, rejected: [] })
    );
    await postLogs(
      {
        EXPERIENTIAL_INGEST_URL: "https://api.example",
        EXPERIENTIAL_INGEST_SECRET: SECRET,
      },
      [log({ bodies: { request: "x".repeat(200_000) } })],
      fetcher as unknown as typeof fetch
    );
    const [, init] = fetcher.mock.calls[0] as unknown as [string, RequestInit];
    expect((init.headers as Record<string, string>)["Content-Encoding"]).toBe(
      "gzip"
    );
  });

  it("classifies answers", async () => {
    const env = {
      EXPERIENTIAL_INGEST_URL: "https://api.example",
      EXPERIENTIAL_INGEST_SECRET: SECRET,
    };
    const answer = (status: number) =>
      postLogs(
        env,
        [log()],
        (async () => new Response("{}", { status })) as unknown as typeof fetch
      );
    expect(await answer(503)).toBe("retryable");
    expect(await answer(429)).toBe("retryable");
    expect(await answer(401)).toBe("permanent");
    expect(
      await postLogs(env, [log()], (async () => {
        throw new Error("down");
      }) as unknown as typeof fetch)
    ).toBe("retryable");
  });

  it("is retryable when unconfigured (never a silent drop)", async () => {
    expect(await postLogs({}, [log()])).toBe("retryable");
  });
});

describe("deliverLog", () => {
  it("retries a 503 and delivers on a later attempt", async () => {
    let calls = 0;
    const fetcher = vi.fn(async () => {
      calls += 1;
      return calls < 3
        ? new Response("", { status: 503 })
        : Response.json({ accepted: 1 });
    });
    const outcome = await deliverLog(
      {
        EXPERIENTIAL_INGEST_URL: "https://a",
        EXPERIENTIAL_INGEST_SECRET: SECRET,
      },
      log(),
      fetcher as unknown as typeof fetch,
      noSleep
    );
    expect(outcome).toBe("delivered");
    expect(calls).toBe(3);
  });

  it("parks a small log on the fallback queue after the last retry", async () => {
    const { sent, queue } = fakeQueue();
    const outcome = await deliverLog(
      {
        EXPERIENTIAL_INGEST_URL: "https://a",
        EXPERIENTIAL_INGEST_SECRET: SECRET,
        FALLBACK_QUEUE: queue,
      },
      log(),
      (async () =>
        new Response("", { status: 503 })) as unknown as typeof fetch,
      noSleep
    );
    expect(outcome).toBe("parked");
    expect(sent).toEqual([{ kind: "experiential-log", log: log() }]);
  });

  it("parks a large log in KV and queues its key", async () => {
    const { sent, queue } = fakeQueue();
    const { store, kv } = fakeKv();
    const big = log({ bodies: { response: "y".repeat(300_000) } });
    const outcome = await deliverLog(
      {
        EXPERIENTIAL_INGEST_URL: "https://a",
        EXPERIENTIAL_INGEST_SECRET: SECRET,
        FALLBACK_QUEUE: queue,
        REQUEST_AND_RESPONSE_QUEUE_KV: kv,
      },
      big,
      (async () =>
        new Response("", { status: 502 })) as unknown as typeof fetch,
      noSleep
    );
    expect(outcome).toBe("parked");
    expect(sent[0].kind).toBe("experiential-log-ref");
    expect(store.size).toBe(1);
  });

  it("keeps the metadata when the large log cannot be parked", async () => {
    const { sent, queue } = fakeQueue();
    const big = log({ bodies: { response: "y".repeat(300_000) } });
    await deliverLog(
      {
        EXPERIENTIAL_INGEST_URL: "https://a",
        EXPERIENTIAL_INGEST_SECRET: SECRET,
        FALLBACK_QUEUE: queue,
      },
      big,
      (async () =>
        new Response("", { status: 502 })) as unknown as typeof fetch,
      noSleep
    );
    const parked = sent[0] as { kind: "experiential-log"; log: HeliconeLog };
    expect(parked.log.bodies).toBeUndefined();
    expect(parked.log.storage_note).toBe("too_large");
  });
});

describe("drainFallbackBatch", () => {
  function batch(messages: FallbackMessage[]) {
    const acked = { all: false, retried: false };
    return {
      acked,
      batch: {
        queue: "fallback-queue-dev",
        messages: messages.map((body) => ({ body })),
        ackAll: () => (acked.all = true),
        retryAll: () => (acked.retried = true),
      } as unknown as MessageBatch<FallbackMessage>,
    };
  }

  it("re-posts parked logs in one batch and deletes the KV copies", async () => {
    const { store, kv } = fakeKv();
    store.set("experiential-log:r2", JSON.stringify(log({ request_id: "r2" })));
    const posted: HeliconeLog[][] = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)).logs);
      return Response.json({ accepted: 2 });
    });
    const { acked, batch: b } = batch([
      { kind: "experiential-log", log: log({ request_id: "r1" }) },
      {
        kind: "experiential-log-ref",
        key: "experiential-log:r2",
        request_id: "r2",
      },
    ]);
    await drainFallbackBatch(
      {
        EXPERIENTIAL_INGEST_URL: "https://a",
        EXPERIENTIAL_INGEST_SECRET: SECRET,
        REQUEST_AND_RESPONSE_QUEUE_KV: kv,
      },
      b,
      fetcher as unknown as typeof fetch
    );
    expect(posted[0].map((l) => l.request_id)).toEqual(["r1", "r2"]);
    expect(acked.all).toBe(true);
    expect(store.size).toBe(0);
  });

  it("retries the whole batch while the platform is down", async () => {
    const { acked, batch: b } = batch([
      { kind: "experiential-log", log: log() },
    ]);
    await drainFallbackBatch(
      {
        EXPERIENTIAL_INGEST_URL: "https://a",
        EXPERIENTIAL_INGEST_SECRET: SECRET,
      },
      b,
      (async () => new Response("", { status: 503 })) as unknown as typeof fetch
    );
    expect(acked.retried).toBe(true);
    expect(acked.all).toBe(false);
  });
});
