import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";

// Every ClickHouse write of the four dashboard operations, recorded.
const writes: string[] = [];
jest.mock("../../db/ClickhouseWrapper", () => ({
  clickhouseDb: {
    dbInsertClickhouse: jest.fn(async (table: string) => {
      writes.push(`insert:${table}`);
      return { data: "ok", error: null };
    }),
    insertRequestAnnotations: jest.fn(async (rows: { kind: string }[]) => {
      writes.push(`annotations:${rows.map((r) => r.kind).join(",")}`);
      return { data: "ok", error: null };
    }),
    dbQuery: jest.fn(async () => ({
      data: [{ request_id: REQ, provider: "OPENAI", properties: {}, organization_id: ORG, target_url: "https://api.openai.com/v1/chat/completions", model: "gpt-4o" }],
      error: null,
    })),
  },
}));
jest.mock("../../shared/db/dbExecute", () => ({
  dbExecute: jest.fn(async () => ({ data: [], error: null })),
  dbQueryClickhouse: jest.fn(async () => {
    writes.push("alter:hidden_property_keys");
    return { data: [], error: null };
  }),
}));

import {
  CANARY_ORG_HEADER,
  CANARY_SECRET_HEADER,
  CANARY_STAGE_HEADER,
  forwardHeaders,
} from "../canaryProxy";
import {
  MIRROR_PATH,
  MirrorOp,
  mirrorClickhouseWrite,
  parseMirrorOp,
  runWithCanaryStage,
} from "../canaryMirror";
import { MirrorApply, canaryMirrorRoute } from "../canaryMirrorRoute";
import { VersionedRequestStore } from "../../stores/request/VersionedRequestStore";
import { setHiddenProperty } from "../../stores/HiddenPropertyStore";

const ORG = "6f1c1f9e-1f2a-4b6e-9d0c-2b8f0f3a7e11";
const REQ = "0b7a2c55-9a43-4c1e-8f7e-3d2e1c0b9a88";
const SECRET = "s".repeat(32);
const TARGET = { url: "https://helicone-jawn.example.test", secret: SECRET };

function recordingFetch(status = 200) {
  const calls: { url: string; init: RequestInit }[] = [];
  const impl = (async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    writes.push("mirror");
    return new Response(status === 200 ? '{"ok":true}' : "no", { status });
  }) as unknown as typeof fetch;
  return { calls, impl };
}

beforeEach(() => {
  writes.length = 0;
  jest.spyOn(console, "error").mockImplementation(() => {});
});
afterEach(() => {
  jest.restoreAllMocks();
});

describe("canary mirror, receiver side", () => {
  test("mirrors nothing outside a forwarded ours_reads request", async () => {
    const { calls, impl } = recordingFetch();
    const op: MirrorOp = { op: "hidden_property", key: "k", hidden: true };
    expect(await mirrorClickhouseWrite(op, TARGET, impl)).toBeNull();
    for (const stage of [undefined, "dual", "ours", "bogus"]) {
      await runWithCanaryStage(ORG, stage, async () => {
        expect(await mirrorClickhouseWrite(op, TARGET, impl)).toBeNull();
      });
    }
    expect(calls).toHaveLength(0);
  });

  test("at ours_reads posts the operation to Helicone's jawn with the secret and the org", async () => {
    const { calls, impl } = recordingFetch();
    await runWithCanaryStage(ORG, "ours_reads", async () => {
      expect(
        await mirrorClickhouseWrite({ op: "session_tag", sessionId: "s1", tag: "t" }, TARGET, impl)
      ).toBeNull();
    });
    expect(calls[0].url).toBe(`${TARGET.url}${MIRROR_PATH}`);
    const headers = calls[0].init.headers as Record<string, string>;
    expect(headers[CANARY_SECRET_HEADER]).toBe(SECRET);
    expect(headers[CANARY_ORG_HEADER]).toBe(ORG);
    expect(JSON.parse(String(calls[0].init.body))).toEqual({ op: "session_tag", sessionId: "s1", tag: "t" });
  });

  test("a refused, failed or unconfigured mirror is an error the write returns", async () => {
    await runWithCanaryStage(ORG, "ours_reads", async () => {
      const op: MirrorOp = { op: "hidden_property", key: "k", hidden: false };
      expect(await mirrorClickhouseWrite(op, TARGET, recordingFetch(502).impl)).toContain("502");
      const throwing = (async () => {
        throw new Error("down");
      }) as unknown as typeof fetch;
      expect(await mirrorClickhouseWrite(op, TARGET, throwing)).toContain("did not take");
      expect(await mirrorClickhouseWrite(op, null)).toContain("not configured");
    });
  });

  test("the sender names the stage, and a caller cannot", () => {
    const h = forwardHeaders({ [CANARY_STAGE_HEADER]: "ours_reads" }, ORG, SECRET);
    expect(h.get(CANARY_STAGE_HEADER)).toBeNull();
    expect(forwardHeaders({}, ORG, SECRET, "ours_reads").get(CANARY_STAGE_HEADER)).toBe("ours_reads");
  });
});

describe("every dashboard ClickHouse write goes to Helicone first at ours_reads", () => {
  // The stores' own calls, with the default mirror target from the env.
  const saved = { ...process.env };
  beforeEach(() => {
    process.env.HELICONE_CANARY_MIRROR_URL = TARGET.url;
    process.env.HELICONE_CANARY_PROXY_SECRET = SECRET;
  });
  afterEach(() => {
    process.env = { ...saved };
  });

  function withFetch(status: number) {
    const { impl } = recordingFetch(status);
    jest.spyOn(globalThis, "fetch").mockImplementation(impl as never);
  }

  test("request property (PUT /v1/request/{id}/property, session feedback)", async () => {
    withFetch(200);
    await runWithCanaryStage(ORG, "ours_reads", async () => {
      const r = await new VersionedRequestStore(ORG).addPropertyToRequest(REQ, "k", "v");
      expect(r.error).toBeNull();
    });
    expect(writes[0]).toBe("mirror");
    expect(writes.length).toBeGreaterThan(1);

    writes.length = 0;
    withFetch(502);
    await runWithCanaryStage(ORG, "ours_reads", async () => {
      const r = await new VersionedRequestStore(ORG).addPropertyToRequest(REQ, "k", "v");
      expect(r.error).toContain("502");
    });
    expect(writes).toEqual(["mirror"]);
  });

  test("hidden property (POST /v1/property/hide, /restore): the store itself is unchanged", async () => {
    // Helicone's path: delete then insert.
    expect(await setHiddenProperty(ORG, "k", true)).toEqual({ data: { ok: true }, error: null });
    expect(writes).toEqual(["alter:hidden_property_keys", "insert:hidden_property_keys"]);
  });

  test("session tag (PUT /v1/session/{id}/tag)", async () => {
    const { SessionManager } = await import("../../../managers/SessionManager");
    withFetch(502);
    await runWithCanaryStage(ORG, "ours_reads", async () => {
      const r = await new SessionManager({ organizationId: ORG } as never).updateSessionTag("s1", "t");
      expect(r.error).toContain("502");
    });
    expect(writes).toEqual(["mirror"]);
    writes.length = 0;
    withFetch(200);
    await runWithCanaryStage(ORG, "ours_reads", async () => {
      const r = await new SessionManager({ organizationId: ORG } as never).updateSessionTag("s1", "t");
      expect(r.error).toBeNull();
    });
    expect(writes).toEqual(["mirror", "insert:tags"]);
  });

  test("scores (POST /v1/request/{id}/score, /feedback)", async () => {
    const { ScoreManager } = await import("../../../managers/score/ScoreManager");
    withFetch(502);
    await runWithCanaryStage(ORG, "ours_reads", async () => {
      const r = await new ScoreManager({ organizationId: ORG } as never).addScores(REQ, { accuracy: 3 } as never, 0);
      expect(r.error).toContain("502");
    });
    expect(writes).toEqual(["mirror"]);
  });
});

describe("canary mirror, Helicone side (POST /v1/internal/canary/clickhouse-op)", () => {
  const ENV = { HELICONE_CANARY_PROXY_SECRET: SECRET } as NodeJS.ProcessEnv;

  function fakeApply(error: string | null = null) {
    const seen: unknown[] = [];
    const apply: MirrorApply = {
      requestProperty: async (...a) => (seen.push(["request_property", ...a]), { error }),
      scores: async (...a) => (seen.push(["scores", ...a]), { error }),
      sessionTag: async (...a) => (seen.push(["session_tag", ...a]), { error }),
      hiddenProperty: async (...a) => (seen.push(["hidden_property", ...a]), { error }),
    };
    return { seen, apply: async () => apply };
  }

  async function call(headers: Record<string, string>, body: unknown, env = ENV, apply = fakeApply()) {
    const res: any = { statusCode: 200 };
    res.status = (c: number) => ((res.statusCode = c), res);
    res.json = (b: unknown) => ((res.body = b), res);
    await canaryMirrorRoute({ headers, body } as any, res, env, apply.apply);
    return { res, seen: apply.seen };
  }

  const auth = { [CANARY_SECRET_HEADER]: SECRET, [CANARY_ORG_HEADER]: ORG };

  test("refuses without the secret, unconfigured, on the receiver, or on Experiential's ClickHouse", async () => {
    const op = { op: "hidden_property", key: "k", hidden: true };
    expect((await call({ [CANARY_ORG_HEADER]: ORG }, op)).res.statusCode).toBe(403);
    expect((await call({ ...auth, [CANARY_SECRET_HEADER]: "x".repeat(32) }, op)).res.statusCode).toBe(403);
    expect((await call(auth, op, {} as NodeJS.ProcessEnv)).res.statusCode).toBe(403);
    expect((await call(auth, op, { ...ENV, HELICONE_CANARY_RECEIVER: "true" })).res.statusCode).toBe(403);
    expect((await call(auth, op, { ...ENV, CLICKHOUSE_BACKEND: "experiential" })).res.statusCode).toBe(403);
    const r = await call({ [CANARY_SECRET_HEADER]: SECRET }, op);
    expect(r.res.statusCode).toBe(400);
    expect(r.seen).toHaveLength(0);
  });

  test("applies each operation for the named org only", async () => {
    const createdAt = "2026-12-17T00:00:00.000Z";
    const ops = [
      { op: "request_property", requestId: REQ, key: "k", value: "v" },
      { op: "session_tag", sessionId: "s1", tag: "t" },
      { op: "hidden_property", key: "k", hidden: false },
      {
        op: "scores",
        messages: [{ requestId: REQ, createdAt, scores: [{ score_attribute_key: "a", score_attribute_type: "number", score_attribute_value: 3 }] }],
        delayMs: 0,
      },
    ];
    for (const op of ops) {
      const r = await call({ ...auth, [CANARY_ORG_HEADER]: ORG.toUpperCase() }, op);
      expect(r.res.statusCode).toBe(200);
      expect((r.seen[0] as unknown[])[0]).toBe(op.op);
      expect((r.seen[0] as unknown[])[1]).toBe(ORG);
    }
  });

  test("answers 502 when Helicone's store did not take it, 400 on a malformed operation", async () => {
    const failed = await call(auth, { op: "session_tag", sessionId: "s1", tag: "t" }, ENV, fakeApply("ch down"));
    expect(failed.res.statusCode).toBe(502);
    for (const bad of [
      { op: "drop_table" },
      { op: "request_property", requestId: "not-a-uuid", key: "k", value: "v" },
      { op: "scores", messages: [] },
      { op: "scores", messages: [{ requestId: REQ, createdAt: "x", scores: [] }] },
      { op: "hidden_property", key: "k", hidden: "yes" },
    ]) {
      expect(parseMirrorOp(bad)).toBeNull();
      expect((await call(auth, bad)).res.statusCode).toBe(400);
    }
  });
});
