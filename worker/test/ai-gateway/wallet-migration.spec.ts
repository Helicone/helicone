import { describe, it, beforeEach, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import "../setup";
import { randomUUID } from "crypto";
import { SCALE_FACTOR } from "@worker/lib/durable-objects/Wallet";
import {
  CREDIT_LINE_PAUSED,
  hasCreditLine,
} from "@worker/lib/experiential/creditLinePause";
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
const NO_LINE = { allowNegativeBalance: false, creditLimit: 0 };

function stub() {
  return env.WALLET.get(env.WALLET.idFromName(`${ORG_ID}-${randomUUID()}`));
}

// Let the wallet's own storage writes (the forwarding alarm, the org id) land
// and remove any alarm, inside the test: an alarm left behind would run after
// the test's isolated storage frame is gone.
async function settle(w: any): Promise<void> {
  await w.ctx.storage.getAlarm();
  await w.ctx.storage.deleteAlarm();
}

describe("wallet handoff to Experiential", () => {
  let wallet: ReturnType<typeof stub>;

  beforeEach(async () => {
    wallet = stub();
    await runInDurableObject(wallet, async (w: any) => {
      await w.setCredits(10_000, `test-credits-${randomUUID()}`); // $100
      await settle(w);
    });
  });

  it("never refuses a request at or after the handoff", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      const open = w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      expect(open.error).toBeNull();
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      expect(w.reserveCostInEscrow(ORG_ID, "r2", 5, CREDIT_LINE).error).toBeNull();
      // The escrow opened before the handoff settles and is forwarded as a debit.
      w.finalizeEscrow(ORG_ID, open.data.escrowId, 2);
      await settle(w);
    });
  });

  it("opens with the balance at the handoff (open escrows are not spent yet)", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      const state = w.handoffToExperiential(ORG_ID, false, NO_LINE).data;
      expect(state.handoffBalanceUnits).toBe(10_000 * SCALE_FACTOR);
      const batch = w.nextForwardBatch(100);
      expect(batch[0]).toMatchObject({ movement_id: "opening", kind: "opening" });
      // Idempotent: a second handoff changes nothing.
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      expect(w.nextForwardBatch(100)).toHaveLength(1);
      await settle(w);
    });
  });

  it("queues every later movement once, coalescing debits into a closed row", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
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
      await settle(w);
    });
  });

  it("caps admissions by Experiential's reported balance minus unsent debits", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      // Experiential reports 2 cents left (the org spent there too).
      w.recordForwardResult(["opening"], 2 * SCALE_FACTOR, null);
      const refused = w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      expect(refused.error?.statusCode).toBe(429);
      expect(w.getWalletState(ORG_ID).effectiveBalance).toBe(2);
      await settle(w);
    });
  });

  it("forwards refunds and disputes, and a won dispute once", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.deductCredits(100, `re_${randomUUID()}`, ORG_ID);
      w.addDispute("dp_1", "ch_1", 200, "usd", "fraudulent", "needs_response", "evt_d1");
      w.updateDispute("dp_1", "won", "evt_d2");
      w.updateDispute("dp_1", "won", "evt_d3");
      const kinds = w.nextForwardBatch(100).map((m: any) => m.kind);
      expect(kinds).toEqual(["opening", "refund", "dispute", "dispute_won"]);
      await settle(w);
    });
  });

  // B1: a dispute open at the handoff was inside the opening; it is held, and
  // won or lost resolve like one opened after the handoff.
  it("holds a dispute open at the handoff; won releases it once, lost keeps it", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.addDispute("dp_won", "ch_1", 200, "usd", "fraudulent", "needs_response", "e1");
      w.addDispute("dp_lost", "ch_2", 300, "usd", "fraudulent", "under_review", "e2");
      w.addDispute("dp_done", "ch_3", 50, "usd", "fraudulent", "lost", "e3");
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.updateDispute("dp_won", "won", "e4");
      w.updateDispute("dp_won", "won", "e5");
      w.updateDispute("dp_lost", "lost", "e6");
      const moves = w.nextForwardBatch(100).map((m: any) => [m.kind, m.units]);
      expect(moves).toEqual([
        ["opening", 10_000 * SCALE_FACTOR],
        ["dispute", 200 * SCALE_FACTOR],
        ["dispute", 300 * SCALE_FACTOR],
        ["dispute_won", 200 * SCALE_FACTOR],
      ]);
      await settle(w);
    });
  });

  // B6: an inquiry that closes with no chargeback gives the hold back.
  it("releases an inquiry's hold when it closes without a chargeback", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.addDispute("dp_inq", "ch_1", 100, "usd", "general", "warning_needs_response", "e1");
      w.updateDispute("dp_inq", "warning_closed", "e2");
      const kinds = w.nextForwardBatch(100).map((m: any) => m.kind);
      expect(kinds).toEqual(["opening", "dispute", "dispute_won"]);
      await settle(w);
    });
  });

  // B2: open escrows count against Experiential's figure too.
  it("subtracts open escrows from Experiential's balance in the cap", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.recordForwardResult(["opening"], 10 * SCALE_FACTOR, null);
      expect(w.reserveCostInEscrow(ORG_ID, "r1", 4, CREDIT_LINE).error).toBeNull();
      expect(w.reserveCostInEscrow(ORG_ID, "r2", 4, CREDIT_LINE).error).toBeNull();
      // 10 reported, 8 held in escrows: a third 4-cent request would overdraw.
      expect(w.reserveCostInEscrow(ORG_ID, "r3", 4, CREDIT_LINE).error?.statusCode).toBe(429);
      expect(w.getWalletState(ORG_ID).effectiveBalance).toBe(2);
      await settle(w);
    });
  });

  // B5: below-zero decided in the same transaction; dead letters do not block.
  it("refuses a below-zero handoff without carryDebt inside the wallet", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.directDebit(ORG_ID, 20_000);
      const refused = w.handoffToExperiential(ORG_ID, false, NO_LINE);
      expect(refused.error).toContain("below zero");
      expect(w.getWalletState(ORG_ID).migration.handoffAt).toBeNull();
      expect(w.handoffToExperiential(ORG_ID, true, NO_LINE).error).toBeNull();
      await settle(w);
    });
  });

  it("moves past a dead letter and never sends a debit worth under half a nano", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.directDebit(ORG_ID, 1);
      w.addCredits(100, "evt_a");
      const batch = w.nextForwardBatch(100);
      const debit = batch.find((m: any) => m.kind === "debit");
      w.recordForwardResult(["opening"], null, null, [debit.movement_id]);
      const next = w.nextForwardBatch(100).map((m: any) => m.kind);
      expect(next).toEqual(["purchase"]);
      expect(w.getWalletState(ORG_ID).migration.deadLetterMovements).toBe(1);
      // A sub-nano debit stays open and accumulates instead of being sent.
      w.directDebit(ORG_ID, 0.00000001); // 100 units
      expect(w.nextForwardBatch(100).map((m: any) => m.kind)).toEqual(["purchase"]);
      await settle(w);
    });
  });

  // B7: a refund after the handoff is checked against Experiential's balance.
  it("refuses a refund larger than Experiential's balance", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      // The org spent most of it on Experiential: 5 cents left there.
      w.recordForwardResult(["opening"], 5 * SCALE_FACTOR, null);
      expect(w.deductCredits(100, "re_1", ORG_ID).error).toContain("exceeds");
      expect(w.deductCredits(5, "re_2", ORG_ID).error).toBeNull();
      await settle(w);
    });
  });

  // B5: auto top-off runs on its own clock, even when forwarding fails.
  it("runs the due top-off check even when forwarding cannot reach Experiential", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      await w.ctx.storage.put("org_id", ORG_ID);
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      await w.ctx.storage.put("topoff_due_at", Date.now() - 1);
      await w.alarm(); // this worker has no Experiential billing settings
      expect(w.getWalletState(ORG_ID).migration.lastForwardError).toContain("not configured");
      expect(await w.ctx.storage.get("topoff_due_at")).toBeUndefined();
      // Forwarding retries soon on its own clock.
      expect(await w.ctx.storage.getAlarm()).not.toBeNull();
      await settle(w);
    });
  });

  // verify-3b F6: a settled purchase is spendable at once, forwarded or not.
  it("lets a customer spend a purchase that has not reached Experiential yet", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.recordForwardResult(["opening"], 0, null); // spent everything on Experiential
      expect(w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE).error?.statusCode).toBe(429);
      w.addCredits(500, "evt_topup"); // $5 paid; Experiential unreachable
      expect(w.reserveCostInEscrow(ORG_ID, "r2", 5, CREDIT_LINE).error).toBeNull();
      // Capped by what was paid: 500 cents less the 5 held, less the 1-cent minimum reserve.
      expect(w.reserveCostInEscrow(ORG_ID, "r3", 495, CREDIT_LINE).error?.statusCode).toBe(429);
      await settle(w);
    });
  });

  it("never starts another auto top-off while a purchase is unforwarded", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      await w.ctx.storage.put("org_id", ORG_ID);
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.addCredits(500, "evt_topup");
      expect(w.topoffBlockedByPendingPurchase()).toBe(true);
      const due = Date.now() - 1;
      await w.ctx.storage.put("topoff_due_at", due);
      await w.alarm(); // forwarding fails here (no Experiential settings)
      // The check was put off, not run: the due time moved later.
      expect(await w.ctx.storage.get("topoff_due_at")).toBeGreaterThan(due);
      await settle(w);
    });
  });

  it("undoes a handoff without losing a movement in either direction", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.addDispute("dp_open", "ch_1", 200, "usd", "fraudulent", "needs_response", "e1");
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      // Nothing may be waiting before the undo starts.
      expect(w.prepareUndo().error).toContain("waiting");
      const all = w.nextForwardBatch(100).map((m: any) => m.movement_id);
      w.recordForwardResult(all, 0, null);
      const prepared = w.prepareUndo();
      expect(prepared.error).toBeNull();
      // Resuming returns the same undo.
      expect(w.prepareUndo().data.undoId).toBe(prepared.data.undoId);
      // Here, after the prepare: a 2-cent debit stays queued and is not sent.
      w.directDebit(ORG_ID, 2);
      expect(w.nextForwardBatch(100).length).toBeGreaterThan(0);
      // Experiential booked the closing: $30 was left there (the org spent there too).
      const state = w.finishUndo(ORG_ID, prepared.data.undoId, 30 * 1_000_000_000);
      expect(state.handoffAt).toBeNull();
      expect(state.pendingMovements).toBe(0);
      // $30, minus the debit since, plus the dispute hold (this wallet never deducts disputes).
      expect(w.getWalletState(ORG_ID).balance).toBe(3_000 - 2 + 200);
      // Authoritative again: new movements are not queued.
      w.directDebit(ORG_ID, 1);
      expect(w.nextForwardBatch(100)).toHaveLength(0);
      await settle(w);
    });
  });

  it("forwards nothing while an undo is in progress", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.recordForwardResult(["opening"], 0, null);
      w.prepareUndo();
      w.directDebit(ORG_ID, 3);
      expect(await w.forwardMovements(ORG_ID)).toBe(true);
      expect(w.getWalletState(ORG_ID).migration.pendingMovements).toBe(1);
      await settle(w);
    });
  });

  // Owner decision 2026-12-10: credit-line wallets are paused, never handed off.
  it("never hands off a wallet whose org has a credit line", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      const refused = w.handoffToExperiential(ORG_ID, true, {
        allowNegativeBalance: true,
        creditLimit: 500_000,
      });
      expect(refused.error).toContain(CREDIT_LINE_PAUSED);
      expect(w.getWalletState(ORG_ID).migration.handoffAt).toBeNull();
      // It keeps running on Helicone's wallet exactly as today.
      expect(w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE).error).toBeNull();
      expect(w.nextForwardBatch(100)).toHaveLength(0);
      await settle(w);
    });
  });

  it("is a no-op for a wallet that never hands off", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.directDebit(ORG_ID, 3);
      expect(w.nextForwardBatch(100)).toHaveLength(0);
      expect(w.getWalletState(ORG_ID).migration.handoffAt).toBeNull();
      expect(w.reserveCostInEscrow(ORG_ID, "r1", 1, CREDIT_LINE).error).toBeNull();
      await settle(w);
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
    expect(result).toEqual({
      appliedIds: ["opening"],
      appliedAmountsNano: {},
      rejected: [],
      availableNano: 70,
      error: null,
    });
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

describe("credit-line pause rule", () => {
  it("matches the gateway's credit line: negative balance allowed and a limit above zero", () => {
    expect(hasCreditLine({ allowNegativeBalance: true, creditLimit: 100 })).toBe(true);
    expect(hasCreditLine({ allowNegativeBalance: true, creditLimit: 0 })).toBe(false);
    expect(hasCreditLine({ allowNegativeBalance: false, creditLimit: 100 })).toBe(false);
    expect(hasCreditLine({ allowNegativeBalance: null, creditLimit: null })).toBe(false);
  });
});
