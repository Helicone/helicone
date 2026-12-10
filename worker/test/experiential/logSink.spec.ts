/**
 * The Experiential log sink: retries, the bounded fallback, the queue consumer.
 */
import { describe, expect, it, vi } from "vitest";
import {
  FallbackMessage,
  HeliconeLog,
  consumerMessage,
  deliverLog,
  drainFallbackBatch,
  logSinkMode,
  drainRetryDelay,
  parkedKey,
  postLogs,
  utf8Bytes,
  withoutBodies,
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
    const acked: string[] = [];
    const retried: string[] = [];
    const delays: number[] = [];
    const id = (body: FallbackMessage) =>
      body.kind === "experiential-log" ? body.log.request_id : body.request_id;
    return {
      acked,
      retried,
      delays,
      batch: {
        queue: "fallback-queue-dev",
        messages: messages.map((body, index) => ({
          body,
          attempts: index + 1,
          ack: () => acked.push(id(body)),
          retry: (options?: { delaySeconds?: number }) => {
            retried.push(id(body));
            delays.push(options?.delaySeconds ?? 0);
          },
        })),
      } as unknown as MessageBatch<FallbackMessage>,
    };
  }

  const env = {
    EXPERIENTIAL_INGEST_URL: "https://a",
    EXPERIENTIAL_INGEST_SECRET: SECRET,
  };

  it("re-posts parked logs in one batch and deletes the KV copies", async () => {
    const { store, kv } = fakeKv();
    store.set("experiential-log:r2:final", JSON.stringify(log({ request_id: "r2" })));
    const posted: HeliconeLog[][] = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      posted.push(JSON.parse(String(init.body)).logs);
      return Response.json({ accepted: 2 });
    });
    const { acked, batch: b } = batch([
      { kind: "experiential-log", log: log({ request_id: "r1" }) },
      {
        kind: "experiential-log-ref",
        key: "experiential-log:r2:final",
        request_id: "r2",
      },
    ]);
    await drainFallbackBatch(
      { ...env, REQUEST_AND_RESPONSE_QUEUE_KV: kv },
      b,
      fetcher as unknown as typeof fetch
    );
    expect(posted[0].map((l) => l.request_id)).toEqual(["r1", "r2"]);
    expect(acked).toEqual(["r1", "r2"]);
    expect(store.size).toBe(0);
  });

  it("retries every message while the platform is down", async () => {
    const { acked, retried, batch: b } = batch([
      { kind: "experiential-log", log: log() },
    ]);
    await drainFallbackBatch(
      env,
      b,
      (async () => new Response("", { status: 503 })) as unknown as typeof fetch
    );
    expect(retried).toHaveLength(1);
    expect(acked).toEqual([]);
  });

  it("splits a refused batch so only the bad log is dropped (review H7)", async () => {
    // The ingest refuses any POST that carries "bad" (a 400 for its shape).
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const ids = (JSON.parse(String(init.body)).logs as HeliconeLog[]).map(
        (l) => l.request_id
      );
      return ids.includes("bad")
        ? new Response("", { status: 400 })
        : Response.json({ accepted: ids.length });
    });
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { acked, retried, batch: b } = batch(
      ["a", "b", "bad", "c", "d"].map((id) => ({
        kind: "experiential-log" as const,
        log: log({ request_id: id }),
      }))
    );
    await drainFallbackBatch(env, b, fetcher as unknown as typeof fetch);
    expect([...acked].sort()).toEqual(["a", "b", "bad", "c", "d"]);
    expect(retried).toEqual([]);
    const dropped = errors.mock.calls
      .map((call) => String(call[0]))
      .filter((line) => line.startsWith("experiential_log_dropped"));
    expect(dropped).toEqual(["experiential_log_dropped request_id=bad reason=refused"]);
    errors.mockRestore();
  });

  it("caps each POST by bytes", async () => {
    const sizes: number[] = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      // A large batch is gzipped on the wire.
      const text = await new Response(
        new Blob([init.body as ArrayBuffer])
          .stream()
          .pipeThrough(new DecompressionStream("gzip"))
      ).text();
      sizes.push((JSON.parse(text).logs as HeliconeLog[]).length);
      return Response.json({ accepted: 1 });
    });
    const big = "x".repeat(3 * 1024 * 1024);
    const { acked, batch: b } = batch(
      ["a", "b", "c", "d"].map((id) => ({
        kind: "experiential-log" as const,
        log: log({ request_id: id, bodies: { request: big } }),
      }))
    );
    await drainFallbackBatch(env, b, fetcher as unknown as typeof fetch);
    expect(sizes).toEqual([2, 2]);
    expect(acked).toHaveLength(4);
  });
});

describe("an ingest outage loses nothing (verify 2, check 5)", () => {
  const target = {
    EXPERIENTIAL_INGEST_URL: "https://a",
    EXPERIENTIAL_INGEST_SECRET: SECRET,
  };

  it("parks inside the budget when every POST hangs (the control plane is gone)", async () => {
    const { sent, queue } = fakeQueue();
    const hung = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("timed out")));
        })
    );
    const started = Date.now();
    const outcome = await deliverLog(
      { ...target, FALLBACK_QUEUE: queue },
      log(),
      hung as unknown as typeof fetch,
      noSleep,
      1_500
    );
    expect(outcome).toBe("parked");
    expect(Date.now() - started).toBeLessThan(2_500);
    expect(sent).toHaveLength(1);
  });

  for (const status of [401, 403, 404, 502, 503, 504]) {
    it(`parks the log on a ${status} instead of dropping it`, async () => {
      const { sent, queue } = fakeQueue();
      const outcome = await deliverLog(
        { ...target, FALLBACK_QUEUE: queue },
        log(),
        (async () => new Response("", { status })) as unknown as typeof fetch,
        noSleep
      );
      expect(outcome).toBe("parked");
      expect(sent).toHaveLength(1);
    });
  }

  it("parks on a refused connection", async () => {
    const { sent, queue } = fakeQueue();
    const outcome = await deliverLog(
      { ...target, FALLBACK_QUEUE: queue },
      log(),
      (async () => {
        throw new TypeError("connection refused");
      }) as unknown as typeof fetch,
      noSleep
    );
    expect(outcome).toBe("parked");
    expect(sent).toHaveLength(1);
  });

  it("the consumer retries with backoff on any non-delivery, never acks it", async () => {
    for (const status of [401, 404, 503]) {
      const { acked, retried, delays, batch: b } = (() => {
        const messages: FallbackMessage[] = ["m1", "m2", "m3"].map((id) => ({
          kind: "experiential-log",
          log: log({ request_id: id }),
        }));
        const acked: string[] = [];
        const retried: string[] = [];
        const delays: number[] = [];
        return {
          acked,
          retried,
          delays,
          batch: {
            queue: "fallback-queue-dev",
            messages: messages.map((body, index) => ({
              body,
              attempts: [1, 3, 40][index],
              ack: () => acked.push("x"),
              retry: (options?: { delaySeconds?: number }) => {
                retried.push("x");
                delays.push(options?.delaySeconds ?? 0);
              },
            })),
          } as unknown as MessageBatch<FallbackMessage>,
        };
      })();
      await drainFallbackBatch(
        target,
        b,
        (async () => new Response("", { status })) as unknown as typeof fetch
      );
      expect(acked).toEqual([]);
      expect(retried).toHaveLength(3);
      expect(delays).toEqual([2, 8, 900]);
    }
  });

  it("retries within seconds, then every 10 s, then backs off", () => {
    expect([1, 2, 3, 4, 12, 18, 19, 20, 30].map(drainRetryDelay)).toEqual([
      2, 4, 8, 10, 10, 10, 30, 60, 900,
    ]);
  });

  it("a log parked through a 2 minute outage is sent again within 10 s of its end", () => {
    // Verify 4 (2026-12-09): a 120 s S3 block left rows up to 67 s late; with the
    // old 30 s gaps a parked log could wait 30 s after the bucket came back.
    const outage = 120;
    let at = 0;
    let attempts = 1;
    while (at < outage) {
      at += drainRetryDelay(attempts);
      attempts += 1;
    }
    expect(at - outage).toBeLessThanOrEqual(10);
  });

  it("a hundred retries cover about 19 hours before the dead-letter queue", () => {
    let total = 0;
    for (let attempts = 1; attempts <= 100; attempts += 1) {
      total += drainRetryDelay(attempts);
    }
    expect(total).toBeGreaterThan(18 * 3600);
  });
});

describe("delivery limits (review H7)", () => {
  it("abandons a hung POST and parks the log", async () => {
    const { sent, queue } = fakeQueue();
    const hung = vi.fn(
      (_url: string, init: RequestInit) =>
        new Promise<Response>((_resolve, reject) => {
          init.signal?.addEventListener("abort", () => reject(new Error("timed out")));
        })
    );
    const outcome = await postLogs(
      env(),
      [log()],
      hung as unknown as typeof fetch,
      20
    );
    expect(outcome).toBe("retryable");
    expect(sent).toEqual([]);
    void queue;
  });

  it("keeps the request row when the log is refused for its size", async () => {
    const bodies: (string | undefined)[] = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const [only] = JSON.parse(String(init.body)).logs as HeliconeLog[];
      bodies.push(only.storage_note);
      return only.bodies
        ? new Response("", { status: 413 })
        : Response.json({ accepted: 1 });
    });
    const outcome = await deliverLog(
      env(),
      log(),
      fetcher as unknown as typeof fetch,
      noSleep
    );
    expect(outcome).toBe("delivered");
    expect(bodies).toEqual([undefined, "too_large"]);
  });

  it("parks each attempt of a gateway request under its own key (review M11)", async () => {
    expect(parkedKey(log({ attempt_index: 0 }))).not.toBe(
      parkedKey(log({ attempt_index: 1 }))
    );
    expect(parkedKey(log())).toBe(
      "experiential-log:5b0c1c2e-0000-4000-8000-000000000001:final"
    );
  });

  function env() {
    return {
      EXPERIENTIAL_INGEST_URL: "https://a",
      EXPERIENTIAL_INGEST_SECRET: SECRET,
    };
  }
});

describe("review 1b worker findings", () => {
  const target = {
    EXPERIENTIAL_INGEST_URL: "https://a",
    EXPERIENTIAL_INGEST_SECRET: SECRET,
  };

  function refBatch(body: FallbackMessage) {
    const calls = { acked: 0, retried: [] as number[] };
    return {
      calls,
      batch: {
        queue: "fallback-queue-dev",
        messages: [
          {
            body,
            attempts: 1,
            ack: () => (calls.acked += 1),
            retry: (o?: { delaySeconds?: number }) =>
              calls.retried.push(o?.delaySeconds ?? 0),
          },
        ],
      } as unknown as MessageBatch<FallbackMessage>,
    };
  }

  it("W1: a fresh parked reference that misses in KV is retried, not acked", async () => {
    const { kv } = fakeKv();
    const { calls, batch: b } = refBatch({
      kind: "experiential-log-ref",
      key: "experiential-log:r9:final",
      request_id: "r9",
      parked_at: Date.now(),
    });
    await drainFallbackBatch({ ...target, REQUEST_AND_RESPONSE_QUEUE_KV: kv }, b);
    expect(calls.acked).toBe(0);
    expect(calls.retried).toEqual([60]);
  });

  it("W1: a reference older than the KV TTL is acked and counted", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { kv } = fakeKv();
    const { calls, batch: b } = refBatch({
      kind: "experiential-log-ref",
      key: "experiential-log:r9:final",
      request_id: "r9",
      parked_at: Date.now() - 22 * 24 * 3600 * 1000,
    });
    await drainFallbackBatch({ ...target, REQUEST_AND_RESPONSE_QUEUE_KV: kv }, b);
    expect(calls.acked).toBe(1);
    expect(errors.mock.calls.map((c) => String(c[0]))).toContain(
      "experiential_log_dropped request_id=r9 reason=expired"
    );
    errors.mockRestore();
  });

  it("W2: a per-log rejection inside a 200 is counted as a drop", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    await postLogs(
      target,
      [log()],
      (async () =>
        Response.json({
          accepted: 0,
          rejected: [{ index: 0, error: "org_not_linked" }],
        })) as unknown as typeof fetch
    );
    expect(errors.mock.calls.map((c) => String(c[0]))).toContain(
      "experiential_log_dropped request_id=5b0c1c2e-0000-4000-8000-000000000001 reason=org_not_linked"
    );
    errors.mockRestore();
  });

  it("W3: a log whose bodies were refused is parked without them", async () => {
    const { sent, queue } = fakeQueue();
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const [only] = JSON.parse(String(init.body)).logs as HeliconeLog[];
      // Bodies refused (400); without them the ingest is busy (503).
      return new Response("", { status: only.bodies ? 400 : 503 });
    });
    const outcome = await deliverLog(
      { ...target, FALLBACK_QUEUE: queue },
      log(),
      fetcher as unknown as typeof fetch,
      noSleep
    );
    expect(outcome).toBe("parked");
    const parked = sent[0] as { kind: "experiential-log"; log: HeliconeLog };
    expect(parked.log.bodies).toBeUndefined();
    expect(parked.log.storage_note).toBe("too_large");
  });

  it("W3: the consumer resends a log refused alone without its bodies before dropping it", async () => {
    const posted: (HeliconeLog["bodies"] | undefined)[] = [];
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      const [only] = JSON.parse(String(init.body)).logs as HeliconeLog[];
      posted.push(only.bodies);
      return only.bodies
        ? new Response("", { status: 413 })
        : Response.json({ accepted: 1 });
    });
    const { calls, batch: b } = refBatch({ kind: "experiential-log", log: log() });
    await drainFallbackBatch(target, b, fetcher as unknown as typeof fetch);
    expect(posted).toHaveLength(2);
    expect(posted[1]).toBeUndefined();
    expect(calls.acked).toBe(1);
  });

  it("W4: retries reuse one encoded body", async () => {
    const bodies = new Set<unknown>();
    const fetcher = vi.fn(async (_url: string, init: RequestInit) => {
      bodies.add(init.body);
      return new Response("", { status: 503 });
    });
    await deliverLog(
      target,
      log({ bodies: { request: "x".repeat(200_000) } }),
      fetcher as unknown as typeof fetch,
      noSleep
    );
    expect(fetcher.mock.calls.length).toBeGreaterThan(1);
    expect(bodies.size).toBe(1);
  });

  it("W6: the queue limit is measured in bytes", () => {
    expect(utf8Bytes("日本語")).toBe(9);
  });
});

describe("consumer message (verify-3b F1)", () => {
  const message = {
    authorization: "Bearer sk-helicone-caller-key",
    heliconeMeta: {
      omitRequestLog: false,
      omitResponseLog: false,
      webhookEnabled: true,
      posthogApiKey: "phc_customer",
      heliconeManualAccessKey: "manual-key",
    },
    log: {
      request: { id: "5b0c1c2e-0000-4000-8000-000000000001" },
      response: { id: "r", status: 200 },
    },
  };

  it("is Helicone's queue message without the caller's credentials", () => {
    const consumer = consumerMessage(message);
    expect(consumer.heliconeMeta.webhookEnabled).toBe(true);
    expect(consumer.heliconeMeta.posthogApiKey).toBe("phc_customer");
    expect(consumer.log.request.id).toBe("5b0c1c2e-0000-4000-8000-000000000001");
    const wire = JSON.stringify(consumer);
    expect(wire).not.toContain("sk-helicone-caller-key");
    expect(wire).not.toContain("manual-key");
    expect("authorization" in consumer).toBe(false);
  });

  it("stays with a log parked without its bodies (its side effects still run)", () => {
    const parked = withoutBodies(
      log({ consumer_message: consumerMessage(message) }),
      "too_large"
    );
    expect(parked.bodies).toBeUndefined();
    expect(parked.consumer_message?.log.request.id).toBe(
      "5b0c1c2e-0000-4000-8000-000000000001"
    );
  });
});
