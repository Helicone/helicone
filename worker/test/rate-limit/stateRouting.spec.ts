/**
 * consumeBucket's modes against the real object and a fake Experiential.
 *
 * The fake answers bucket/consume with a fixed verdict and records bucket/set,
 * so each test sees which side decided and when the reconcile ran.
 */
import { env } from "cloudflare:test";
import { describe, expect, it } from "vitest";

import { consumeBucket } from "../../src/lib/rate-limit/bucketClient";
import { StateClient, stateEnv } from "../../src/lib/experiential/stateClient";
import type { BucketRateLimiterDO } from "../../src/lib/durable-objects/BucketRateLimiterDO";

type Namespace = DurableObjectNamespace<BucketRateLimiterDO>;

function fakeExperiential(answer: {
  allowed: boolean;
  remaining: number;
  reset: number;
  created: boolean;
}) {
  const calls: { path: string; body: unknown }[] = [];
  const fetcher = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const path = String(input).split("/api/helicone/state/")[1];
    const body = JSON.parse(String(init?.body));
    calls.push({ path, body });
    if (path === "bucket/consume") {
      return Response.json({
        allowed: answer.allowed,
        limit: body.capacity,
        remaining: answer.remaining,
        reset_seconds: answer.reset,
        state: {
          tokens: answer.remaining,
          last_refill_ms: body.now_ms,
          policy_hash: "x",
        },
        created: answer.created,
      });
    }
    return Response.json({ ok: true });
  }) as typeof fetch;
  const settings = stateEnv({
    EXPERIENTIAL_STATE_URL: "https://state.test",
    EXPERIENTIAL_STATE_SECRET: "s".repeat(40),
    EXPERIENTIAL_RATE_LIMIT_MODE: "shadow",
  });
  return { client: new StateClient(settings, fetcher), calls };
}

const namespace = () =>
  (env as unknown as { BUCKET_RATE_LIMITER: Namespace }).BUCKET_RATE_LIMITER;

const request = {
  capacity: 2,
  windowSeconds: 60,
  unit: "request" as const,
  cost: 1,
  policyString: "2;w=60",
};

describe("consumeBucket modes", () => {
  it("off: the object alone, no Experiential call", async () => {
    const { client, calls } = fakeExperiential({
      allowed: false,
      remaining: 0,
      reset: 60,
      created: false,
    });
    const outcome = await consumeBucket(
      namespace(),
      `off-${crypto.randomUUID()}`,
      request,
      {
        client,
        mode: "off",
        waitUntil: () => undefined,
      }
    );
    expect(outcome.response.allowed).toBe(true);
    expect(calls).toEqual([]);
  });

  it("shadow: the object decides; a new Experiential bucket is warm-started from it", async () => {
    const { client, calls } = fakeExperiential({
      allowed: true,
      remaining: 1,
      reset: 30,
      created: true,
    });
    const outcome = await consumeBucket(
      namespace(),
      `sh-${crypto.randomUUID()}`,
      request,
      {
        client,
        mode: "shadow",
        waitUntil: () => undefined,
        awaitShadow: true,
      }
    );
    expect(outcome.response.allowed).toBe(true);
    expect(outcome.shadow).toBe("warm");
    expect(calls.map((c) => c.path)).toEqual(["bucket/consume", "bucket/set"]);
    const consumed = calls[0].body as { now_ms: number };
    expect(typeof consumed.now_ms).toBe("number");
  });

  it("shadow: a disagreement is reported and reconciled to the object", async () => {
    const { client, calls } = fakeExperiential({
      allowed: false,
      remaining: 0,
      reset: 60,
      created: false,
    });
    const outcome = await consumeBucket(
      namespace(),
      `mm-${crypto.randomUUID()}`,
      request,
      {
        client,
        mode: "shadow",
        waitUntil: () => undefined,
        awaitShadow: true,
      }
    );
    expect(outcome.response.allowed).toBe(true);
    expect(outcome.shadow).toBe("mismatch");
    expect(calls.map((c) => c.path)).toEqual(["bucket/consume", "bucket/set"]);
  });

  it("experiential: Experiential decides; the object follows and is overwritten on disagreement", async () => {
    const { client } = fakeExperiential({
      allowed: false,
      remaining: 0,
      reset: 60,
      created: false,
    });
    const name = `ex-${crypto.randomUUID()}`;
    const outcome = await consumeBucket(namespace(), name, request, {
      client,
      mode: "experiential",
      waitUntil: () => undefined,
      awaitShadow: true,
    });
    expect(outcome.response.allowed).toBe(false);
    expect(outcome.shadow).toBe("mismatch");
    const stub = namespace().get(namespace().idFromName(name));
    expect((await stub.getState())?.tokens).toBe(0);
  });

  it("experiential: an unreachable Experiential falls back to the object", async () => {
    const failing = new StateClient(
      stateEnv({
        EXPERIENTIAL_STATE_URL: "https://state.test",
        EXPERIENTIAL_STATE_SECRET: "s".repeat(40),
        EXPERIENTIAL_RATE_LIMIT_MODE: "experiential",
      }),
      (async () => new Response("down", { status: 503 })) as typeof fetch
    );
    const outcome = await consumeBucket(
      namespace(),
      `fb-${crypto.randomUUID()}`,
      request,
      {
        client: failing,
        mode: "experiential",
        waitUntil: () => undefined,
      }
    );
    expect(outcome.response.allowed).toBe(true);
    expect(outcome.shadow).toBe("fallback");
  });
});
