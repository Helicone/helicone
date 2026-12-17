import { afterEach, describe, expect, it, jest } from "@jest/globals";
import {
  buildExperientialLog,
  drainExperientialOutbox,
  logSinkMode,
  outboxBackoffSeconds,
  routeAsyncLog,
  sendExperientialLog,
  settleBackgroundSends,
} from "../experientialLogs";
import { KafkaMessageContents } from "../../handlers/HandlerContext";

const ORG = "22222222-2222-4222-8222-222222222222";

function message(
  overrides: Partial<KafkaMessageContents["heliconeMeta"]> = {},
): KafkaMessageContents {
  const start = new Date("2026-12-07T12:00:00Z");
  return {
    authorization: "Bearer sk-helicone-secret",
    heliconeMeta: {
      omitRequestLog: false,
      omitResponseLog: false,
      webhookEnabled: false,
      posthogApiKey: "phc_secret",
      ...overrides,
    },
    log: {
      request: {
        id: "req-1",
        userId: "user-1",
        properties: { "Helicone-Session-Id": "s1" },
        heliconeApiKeyId: 42,
        targetUrl: "",
        provider: "OPENAI",
        bodySize: 2,
        path: "async-unknown-path",
        requestCreatedAt: start,
        isStream: false,
      },
      response: {
        id: "req-1",
        status: 200,
        bodySize: 2,
        responseCreatedAt: new Date(start.getTime() + 500),
        delayMs: 500,
        promptTokens: 9,
        completionTokens: 4,
      },
    },
  };
}

describe("buildExperientialLog", () => {
  it("maps the async log and never carries a caller secret", async () => {
    const log = await buildExperientialLog(message(), ORG, {
      request: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      response: JSON.stringify({
        model: "gpt-4o-mini",
        usage: { prompt_tokens: 9, completion_tokens: 4 },
      }),
    });
    expect(log.helicone_org_id).toBe(ORG);
    expect(log.helicone_api_key_id).toBe("42");
    expect(log.model).toBe("gpt-4o-mini");
    expect(log.usage?.prompt_tokens).toBe(9);
    expect(log.delay_ms).toBe(500);
    expect(log.properties).toEqual({ "Helicone-Session-Id": "s1" });
    const wire = JSON.stringify(log);
    expect(wire).not.toContain("sk-helicone-secret");
    expect(wire).not.toContain("phc_secret");
  });

  it("drops omitted bodies", async () => {
    const log = await buildExperientialLog(
      message({ omitRequestLog: true, omitResponseLog: true }),
      ORG,
      { request: "{}", response: "{}" },
    );
    expect(log.bodies).toBeUndefined();
    expect(log.storage_note).toBe("omitted");
  });
});

describe("sendExperientialLog", () => {
  process.env.EXPERIENTIAL_INGEST_URL = "https://ingest.example";
  process.env.EXPERIENTIAL_INGEST_SECRET = "s".repeat(40);
  const down = (async () =>
    new Response("", { status: 503 })) as unknown as typeof fetch;

  function fakeOutbox(failing = false) {
    const rows: { id: number; payload: unknown; attempts: number; due: number }[] = [];
    let next = 1;
    const sql = (async (query: string, parameters: unknown[]) => {
      if (failing) {
        return { data: null, error: "connection refused" };
      }
      if (query.includes("INSERT INTO")) {
        const id = next++;
        rows.push({
          id,
          payload: JSON.parse(String(parameters[2])),
          attempts: 0,
          due: Date.now() + Number(parameters[3]) * 1000,
        });
        return { data: [{ id: String(id) }], error: null };
      }
      if (query.startsWith("WITH due")) {
        const claimed = rows.filter((row) => row.due <= Date.now()).slice(0, Number(parameters[0]));
        for (const row of claimed) {
          row.attempts += 1;
          row.due = Date.now() + 60_000;
        }
        return {
          data: claimed.map((row) => ({ id: String(row.id), payload: row.payload, attempts: row.attempts })),
          error: null,
        };
      }
      if (query.startsWith("DELETE")) {
        const ids = new Set((parameters[0] as string[]).map(Number));
        for (let i = rows.length - 1; i >= 0; i -= 1) {
          if (ids.has(rows[i].id)) rows.splice(i, 1);
        }
        return { data: [], error: null };
      }
      if (query.trimStart().startsWith("UPDATE")) {
        const row = rows.find((r) => r.id === Number(parameters[0]));
        if (row) {
          row.due = query.includes("'infinity'")
            ? Number.POSITIVE_INFINITY
            : query.includes("next_attempt_at = now() WHERE")
              ? 0
              : Date.now() + Number(parameters[1]) * 1000;
          if (query.includes("attempts = attempts + 1")) row.attempts += 1;
          if (typeof parameters[2] === "string") row.payload = JSON.parse(parameters[2]);
        }
        return { data: [], error: null };
      }
      throw new Error(`unexpected query ${query}`);
    }) as never;
    return { rows, sql };
  }

  it("parks the log in the durable outbox when the ingest stays down (verify 3)", async () => {
    const { rows, sql } = fakeOutbox();
    await sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, sql, down);
    await settleBackgroundSends();
    expect(rows).toHaveLength(1);
    expect((rows[0].payload as { request_id: string }).request_id).toBe("req-1");
    // Handed to the drain on its first backoff.
    expect(rows[0].attempts).toBe(1);
    expect(rows[0].due).toBeLessThanOrEqual(Date.now() + 2_000);
  }, 20_000);

  it("never waits on the ingest: the log is parked first, delivered and removed after the call returns", async () => {
    const { rows, sql } = fakeOutbox();
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let posts = 0;
    const slow = (async () => {
      posts += 1;
      await gate;
      return Response.json({ accepted: 1 });
    }) as unknown as typeof fetch;
    await sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, sql, slow);
    // The call returned with the POST still open; the log is durable and leased.
    expect(rows).toHaveLength(1);
    expect(rows[0].due).toBeGreaterThan(Date.now() + 30_000);
    expect(await drainExperientialOutbox(sql, slow)).toBe(0);
    release();
    await settleBackgroundSends();
    expect(posts).toBe(1);
    expect(rows).toHaveLength(0);
  }, 20_000);

  it("fails the SDK call only when the log can be neither delivered nor parked", async () => {
    const { sql } = fakeOutbox(true);
    await expect(
      sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, sql, down),
    ).rejects.toThrow("could not be parked");
  }, 20_000);

  it("the drain delivers parked logs once the ingest is back, and keeps them while it is down", async () => {
    const { rows, sql } = fakeOutbox();
    await sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, sql, down);
    await settleBackgroundSends();
    rows[0].due = 0;
    expect(await drainExperientialOutbox(sql, down)).toBe(0);
    expect(rows).toHaveLength(1);
    expect(rows[0].due).toBeGreaterThan(Date.now());
    rows[0].due = 0; // its backoff has passed
    const up = (async () => Response.json({ accepted: 1 })) as unknown as typeof fetch;
    expect(await drainExperientialOutbox(sql, up)).toBe(1);
    expect(rows).toHaveLength(0);
  }, 20_000);

  it("W3: a log whose bodies were refused is parked without them", async () => {
    const { rows, sql } = fakeOutbox();
    const refusingBodies = (async (_url: string, init: RequestInit) => {
      const [only] = JSON.parse(String(init.body)).logs;
      return new Response("", { status: only.bodies ? 413 : 503 });
    }) as unknown as typeof fetch;
    await sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, sql, refusingBodies);
    await settleBackgroundSends();
    expect(rows).toHaveLength(1);
    const parked = rows[0].payload as { bodies?: unknown; storage_note?: string };
    expect(parked.bodies).toBeUndefined();
    expect(parked.storage_note).toBe("too_large");
  }, 20_000);

  it("W8: a row that keeps failing stops after the attempt cap, counted", async () => {
    const errors = jest.spyOn(console, "error").mockImplementation(() => {});
    const { rows, sql } = fakeOutbox();
    await sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, sql, down);
    await settleBackgroundSends();
    rows[0].attempts = 99;
    rows[0].due = 0;
    await drainExperientialOutbox(sql, down);
    expect(rows[0].due).toBe(Number.POSITIVE_INFINITY);
    expect(errors.mock.calls.map((c) => String(c[0]))).toContain(
      "experiential_log_dead request_id=req-1 attempts=100",
    );
    errors.mockRestore();
  }, 20_000);

  it("retries fast first, then backs off to 15 minutes", () => {
    expect([1, 2, 3, 4, 12, 18, 19, 30].map(outboxBackoffSeconds)).toEqual([
      2, 4, 8, 10, 10, 10, 30, 900,
    ]);
  });
});

describe("LOG_SINK for async logs (verify-3b F4)", () => {
  it("reads sqs, both and experiential, and refuses anything else", () => {
    expect(logSinkMode({})).toBe("sqs");
    expect(logSinkMode({ LOG_SINK: "SQS" })).toBe("sqs");
    expect(logSinkMode({ LOG_SINK: "both" })).toBe("both");
    expect(logSinkMode({ LOG_SINK: " experiential " })).toBe("experiential");
    expect(() => logSinkMode({ LOG_SINK: "kafka" })).toThrow("Unknown LOG_SINK");
  });

  function recorder() {
    const calls: string[] = [];
    const send = (async (
      _message: KafkaMessageContents,
      _org: string,
      _bodies: unknown,
      _sql?: unknown,
      _fetcher?: unknown,
      _meter?: unknown,
      options?: { shadow?: boolean },
    ) => {
      calls.push(options?.shadow ? "ours-shadow" : "ours");
    }) as unknown as typeof sendExperientialLog;
    return { calls, send };
  }

  it("sqs: the queue path only", async () => {
    const { calls, send } = recorder();
    await routeAsyncLog("sqs", message(), ORG, { request: "{}", response: "{}" }, async () => {
      calls.push("queue");
    }, send);
    expect(calls).toEqual(["queue"]);
  });

  it("experiential: ours only, as the log of record", async () => {
    const { calls, send } = recorder();
    await routeAsyncLog("experiential", message(), ORG, { request: "{}", response: "{}" }, async () => {
      calls.push("queue");
    }, send);
    expect(calls).toEqual(["ours"]);
  });

  it("both: the queue path and a shadow copy; only the queue path fails the call", async () => {
    const { calls, send } = recorder();
    await routeAsyncLog("both", message(), ORG, { request: "{}", response: "{}" }, async () => {
      calls.push("queue");
    }, send);
    expect(calls.sort()).toEqual(["ours-shadow", "queue"]);

    const failingShadow = (async () => {
      throw new Error("ingest down");
    }) as unknown as typeof sendExperientialLog;
    await expect(
      routeAsyncLog("both", message(), ORG, { request: "{}", response: "{}" }, async () => {}, failingShadow),
    ).resolves.toBeUndefined();
    await expect(
      routeAsyncLog("both", message(), ORG, { request: "{}", response: "{}" }, async () => {
        throw new Error("sqs refused");
      }, send),
    ).rejects.toThrow("sqs refused");
  });

  it("a shadow copy is not metered, carries no consumer message and never fails the call", async () => {
    const posted: { consumer_message?: unknown }[] = [];
    const ok = (async (_url: string, init: { body: Uint8Array | string }) => {
      const { gunzipSync } = await import("zlib");
      const raw = typeof init.body === "string" ? init.body : gunzipSync(Buffer.from(init.body)).toString();
      posted.push(...(JSON.parse(raw).logs ?? JSON.parse(raw)));
      return new Response("{}", { status: 200 });
    }) as unknown as typeof fetch;
    const metered: string[] = [];
    const meter = async (log: { request_id: string }) => {
      metered.push(log.request_id);
    };
    const failingSql = (async () => ({ data: null, error: "down" })) as never;
    await sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, failingSql, ok, meter as never, { shadow: true });
    expect(metered).toEqual([]);
    expect(posted[0]?.consumer_message).toBeUndefined();

    await sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, failingSql, ok, meter as never);
    expect(metered).toEqual(["req-1"]);
    expect(posted[1]?.consumer_message).toBeDefined();

    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    await expect(
      sendExperientialLog(message(), ORG, { request: "{}", response: "{}" }, failingSql, down, meter as never, { shadow: true }),
    ).resolves.toBeUndefined();
  }, 30_000);
});

describe("consumer message (verify-3b F1)", () => {
  it("is Helicone's queue message without the caller's credentials", async () => {
    const log = await buildExperientialLog(
      message({ heliconeManualAccessKey: "manual-secret" } as never),
      ORG,
      { request: "{}", response: "{}" },
      true,
    );
    const consumer = log.consumer_message!;
    expect(consumer.log.request.id).toBe("req-1");
    expect(consumer.heliconeMeta.posthogApiKey).toBe("phc_secret");
    const wire = JSON.stringify(consumer);
    expect(wire).not.toContain("sk-helicone-secret");
    expect(wire).not.toContain("manual-secret");
    const plain = await buildExperientialLog(message(), ORG, { request: "{}", response: "{}" });
    expect(plain.consumer_message).toBeUndefined();
  });
});
