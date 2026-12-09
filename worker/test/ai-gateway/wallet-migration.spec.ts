import { describe, it, beforeEach, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import "../setup";
import { randomUUID } from "crypto";
import { SCALE_FACTOR } from "@worker/lib/durable-objects/Wallet";
import {
  movementsBody,
  movementsSignature,
  unitsString,
} from "@worker/lib/experiential/walletForwarder";

// The handoff of a prepaid wallet to Experiential with no interruption: nothing
// is frozen or refused; the balance at the handoff is the opening, and every
// later movement is queued and forwarded once, in order.
const ORG_ID = "wallet-handoff-org";
const CREDIT_LINE = { limit: 0, enabled: false };

function stub() {
  return env.WALLET.get(env.WALLET.idFromName(`${ORG_ID}-${randomUUID()}`));
}

describe("wallet handoff to Experiential", () => {
  let wallet: ReturnType<typeof stub>;

  beforeEach(async () => {
    wallet = stub();
    await runInDurableObject(wallet, async (w: any) => {
      await w.setCredits(10_000, `test-credits-${randomUUID()}`); // $100
    });
  });

  it("never refuses a request at or after the handoff", async () => {
    await runInDurableObject(wallet, (w: any) => {
      const open = w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      expect(open.error).toBeNull();
      w.handoffToExperiential(ORG_ID, false);
      expect(w.reserveCostInEscrow(ORG_ID, "r2", 5, CREDIT_LINE).error).toBeNull();
      // The escrow opened before the handoff settles and is forwarded as a debit.
      w.finalizeEscrow(ORG_ID, open.data.escrowId, 2);
    });
  });

  it("opens with the balance at the handoff (open escrows are not spent yet)", async () => {
    await runInDurableObject(wallet, (w: any) => {
      w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      const state = w.handoffToExperiential(ORG_ID, false);
      expect(state.handoffBalanceUnits).toBe(10_000 * SCALE_FACTOR);
      const batch = w.nextForwardBatch(100);
      expect(batch[0]).toMatchObject({ movement_id: "opening", kind: "opening" });
      // Idempotent: a second handoff changes nothing.
      w.handoffToExperiential(ORG_ID, false);
      expect(w.nextForwardBatch(100)).toHaveLength(1);
    });
  });

  it("queues every later movement once, coalescing debits into a closed row", async () => {
    await runInDurableObject(wallet, (w: any) => {
      w.handoffToExperiential(ORG_ID, false);
      w.directDebit(ORG_ID, 3);
      w.directDebit(ORG_ID, 4);
      w.addCredits(500, `evt_${randomUUID()}`);
      const first = w.nextForwardBatch(100);
      expect(first.map((m: any) => m.kind)).toEqual(["opening", "debit", "purchase"]);
      expect(first[1].units).toBe(7 * SCALE_FACTOR);
      // A debit after the batch was taken goes to a NEW row: the sent row's
      // amount never changes, so a resend books the same thing.
      w.directDebit(ORG_ID, 1);
      const again = w.nextForwardBatch(100);
      expect(again[1].units).toBe(7 * SCALE_FACTOR);
      expect(again).toHaveLength(4);
      w.recordForwardResult(
        first.map((m: any) => m.movement_id),
        50 * SCALE_FACTOR,
        null
      );
      const left = w.nextForwardBatch(100);
      expect(left).toHaveLength(1);
      expect(left[0].units).toBe(1 * SCALE_FACTOR);
    });
  });

  it("caps admissions by Experiential's reported balance minus unsent debits", async () => {
    await runInDurableObject(wallet, (w: any) => {
      w.handoffToExperiential(ORG_ID, false);
      // Experiential reports 2 cents left (the org spent there too).
      w.recordForwardResult(["opening"], 2 * SCALE_FACTOR, null);
      const refused = w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      expect(refused.error?.statusCode).toBe(429);
      expect(w.getWalletState(ORG_ID).effectiveBalance).toBe(2);
    });
  });

  it("forwards refunds and disputes, and a won dispute once", async () => {
    await runInDurableObject(wallet, (w: any) => {
      w.handoffToExperiential(ORG_ID, false);
      w.deductCredits(100, `re_${randomUUID()}`, ORG_ID);
      w.addDispute("dp_1", "ch_1", 200, "usd", "fraudulent", "needs_response", "evt_d1");
      w.updateDispute("dp_1", "won", "evt_d2");
      w.updateDispute("dp_1", "won", "evt_d3");
      const kinds = w.nextForwardBatch(100).map((m: any) => m.kind);
      expect(kinds).toEqual(["opening", "refund", "dispute", "dispute_won"]);
    });
  });

  it("is a no-op for a wallet that never hands off", async () => {
    await runInDurableObject(wallet, (w: any) => {
      w.directDebit(ORG_ID, 3);
      expect(w.nextForwardBatch(100)).toHaveLength(0);
      expect(w.getWalletState(ORG_ID).migration.handoffAt).toBeNull();
      expect(w.reserveCostInEscrow(ORG_ID, "r1", 1, CREDIT_LINE).error).toBeNull();
    });
  });
});

describe("wallet forwarder signing", () => {
  it("signs the same golden vector as Experiential", () => {
    // explabs/helicone/billing_links_test.py pins the same vector.
    expect(
      movementsSignature(
        "k".repeat(40),
        "11111111-1111-4111-8111-111111111111",
        1796644860,
        '{"movements":[]}'
      )
    ).toBe("9c2033c10391dccebb44976115137da3533e3409f9e2675720731fdb0ddd1fcb");
  });

  it("sends units as exact decimal strings, never floats", () => {
    expect(unitsString(12345678912345.4)).toBe("12345678912345.4");
    expect(unitsString(1e21)).toBe("1e+21");
    expect(() => unitsString(Number.NaN)).toThrow();
    const body = JSON.parse(
      movementsBody([
        { id: "opening", kind: "opening", units: 5, occurredAtMs: 1, carryDebt: false },
        { id: "d", kind: "debit", units: 3, occurredAtMs: 2 },
      ])
    );
    expect(body.movements[0]).toEqual({
      id: "opening",
      kind: "opening",
      units: "5",
      occurred_at_ms: 1,
      carry_debt: false,
    });
    expect(body.movements[1].carry_debt).toBeUndefined();
  });
});

describe("wallet forwarder transport", () => {
  const ENV = {
    EXPERIENTIAL_BILLING_BASE_URL: "https://api.experiential.test",
    EXPERIENTIAL_BILLING_KEY: "k".repeat(40),
  };
  const MOVES = [{ id: "opening", kind: "opening", units: 5, occurredAtMs: 1 }];

  it("returns what Experiential booked and its balance after", async () => {
    const { forwardToExperiential } = await import(
      "@worker/lib/experiential/walletForwarder"
    );
    let seen: Request | undefined;
    const fake = (async (input: RequestInfo, init?: RequestInit) => {
      seen = new Request(input, init);
      return new Response(
        JSON.stringify({ applied: [{ id: "opening", status: "applied" }], available_nano: 70 }),
        { status: 200 }
      );
    }) as typeof fetch;
    const result = await forwardToExperiential(ENV, "ORG-ID", MOVES, fake);
    expect(result).toEqual({ appliedIds: ["opening"], availableNano: 70, error: null });
    const url = new URL(seen!.url);
    expect(url.pathname).toBe("/api/helicone/billing/movements");
    expect(url.searchParams.get("org")).toBe("org-id");
  });

  it("keeps the queue on a refusal, an outage, or missing configuration", async () => {
    const { forwardToExperiential } = await import(
      "@worker/lib/experiential/walletForwarder"
    );
    const stopped = (async () =>
      new Response(
        JSON.stringify({ applied: [], stopped_at: "opening", stop_reason: "55000" }),
        { status: 200 }
      )) as unknown as typeof fetch;
    expect((await forwardToExperiential(ENV, "o", MOVES, stopped)).error).toContain("55000");
    const down = (async () => new Response("", { status: 503 })) as unknown as typeof fetch;
    const result = await forwardToExperiential(ENV, "o", MOVES, down);
    expect(result.appliedIds).toEqual([]);
    expect(result.error).toContain("503");
    const unset = await forwardToExperiential({}, "o", MOVES, down);
    expect(unset.error).toContain("not configured");
  });
});
