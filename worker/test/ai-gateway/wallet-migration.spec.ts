import { describe, it, beforeEach, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import "../setup";
import { randomUUID } from "crypto";
import { SCALE_FACTOR, WALLET_MOVED } from "@worker/lib/durable-objects/Wallet";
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

describe("wallet move onto Experiential's ledger", () => {
  let wallet: ReturnType<typeof stub>;

  beforeEach(async () => {
    wallet = stub();
    await runInDurableObject(wallet, async (w: any) => {
      await w.setCredits(10_000, `test-credits-${randomUUID()}`); // $100
      await settle(w);
    });
  });

  it("opens with the balance less every open escrow and then holds only those escrows", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      const open = w.reserveCostInEscrow(ORG_ID, "r1", 500, CREDIT_LINE); // $5 open
      const state = w.handoffToExperiential(ORG_ID, false, NO_LINE).data;
      expect(state.handoffBalanceUnits).toBe(9_500 * SCALE_FACTOR);
      expect(w.getWalletState(ORG_ID).balance).toBe(500);
      expect(w.nextForwardBatch(100)[0]).toMatchObject({ movement_id: "opening", kind: "opening" });
      // Idempotent: a second handoff changes nothing.
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      expect(w.nextForwardBatch(100)).toHaveLength(1);
      // The escrow open at the move finishes here: $2 spent, $3 goes back.
      w.finalizeEscrow(ORG_ID, open.data.escrowId, 200);
      const batch = w.nextForwardBatch(100);
      expect(batch.map((m: any) => [m.kind, m.units])).toEqual([
        ["opening", 9_500 * SCALE_FACTOR],
        ["escrow_return", 300 * SCALE_FACTOR],
      ]);
      expect(w.getWalletState(ORG_ID).balance).toBe(0);
      expect(w.getWalletState(ORG_ID).totalEscrow).toBe(0);
      await settle(w);
    });
  });

  it("answers wallet_moved to every escrow request after the move", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      const refused = w.reserveCostInEscrow(ORG_ID, "r2", 1, CREDIT_LINE);
      expect(refused.error).toEqual({ statusCode: 409, message: WALLET_MOVED });
      await settle(w);
    });
  });

  it("charges an open escrow's overrun and returns a cancelled one whole", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      const over = w.reserveCostInEscrow(ORG_ID, "r1", 100, CREDIT_LINE);
      const cancelled = w.reserveCostInEscrow(ORG_ID, "r2", 50, CREDIT_LINE);
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.finalizeEscrow(ORG_ID, over.data.escrowId, 130);
      w.cancelEscrow(cancelled.data.escrowId);
      const batch = w.nextForwardBatch(100).slice(1);
      expect(batch.map((m: any) => [m.kind, m.units])).toEqual([
        ["debit", 30 * SCALE_FACTOR],
        ["escrow_return", 50 * SCALE_FACTOR],
      ]);
      expect(w.getWalletState(ORG_ID).balance).toBe(0);
      await settle(w);
    });
  });

  it("forwards purchases, refunds and disputes after the move and keeps none of them", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.addCredits(500, `evt_${randomUUID()}`);
      // Experiential caps a refund at what is left; this wallet never refuses it.
      expect(w.deductCredits(99_999, `re_${randomUUID()}`, ORG_ID).error).toBeNull();
      w.addDispute("dp_1", "ch_1", 200, "usd", "fraudulent", "needs_response", "evt_d1");
      w.updateDispute("dp_1", "won", "evt_d2");
      w.updateDispute("dp_1", "won", "evt_d3");
      const kinds = w.nextForwardBatch(100).map((m: any) => m.kind);
      expect(kinds).toEqual(["opening", "purchase", "refund", "dispute", "dispute_won"]);
      expect(w.getWalletState(ORG_ID).balance).toBe(0);
      await settle(w);
    });
  });

  it("sends a dispute open at the move once; won releases it once, lost keeps it", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.addDispute("dp_won", "ch_1", 200, "usd", "fraudulent", "needs_response", "e1");
      w.addDispute("dp_lost", "ch_2", 300, "usd", "fraudulent", "under_review", "e2");
      w.addDispute("dp_done", "ch_3", 50, "usd", "fraudulent", "lost", "e3");
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.updateDispute("dp_won", "won", "e4");
      w.updateDispute("dp_won", "won", "e5");
      w.updateDispute("dp_lost", "lost", "e6");
      const moves = w.nextForwardBatch(100).map((m: any) => [m.kind, m.units / SCALE_FACTOR]);
      expect(moves).toEqual([
        ["opening", 10_000],
        ["dispute", 200],
        ["dispute", 300],
        ["dispute_won", 200],
      ]);
      await settle(w);
    });
  });

  it("refuses a below-zero move without carryDebt, and carries the debt with it", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.directDebit(ORG_ID, 10_380); // $3.80 below zero
      expect(w.handoffToExperiential(ORG_ID, false, NO_LINE).error).toContain("below zero");
      expect(w.getWalletState(ORG_ID).migration.handoffAt).toBeNull();
      const moved = w.handoffToExperiential(ORG_ID, true, NO_LINE).data;
      expect(moved.handoffBalanceUnits).toBe(-380 * SCALE_FACTOR);
      expect(w.getWalletState(ORG_ID).balance).toBe(0);
      await settle(w);
    });
  });

  it("moves past a dead letter", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      w.addCredits(100, "evt_a");
      w.addCredits(200, "evt_b");
      const batch = w.nextForwardBatch(100);
      w.recordForwardResult([batch[0].movement_id, batch[2].movement_id], null, [
        batch[1].movement_id,
      ]);
      const state = w.getWalletState(ORG_ID).migration;
      expect([state.pendingMovements, state.deadLetterMovements]).toEqual([0, 1]);
      await settle(w);
    });
  });

  it("undoes a move: waits for the escrows and the queue, admits on the partial, then takes the rest", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      const open = w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      // An open dispute suspends new escrows on this wallet, so it comes second.
      w.addDispute("dp_open", "ch_1", 200, "usd", "fraudulent", "needs_response", "e1");
      w.handoffToExperiential(ORG_ID, false, NO_LINE);
      expect(w.prepareUndo().error).toContain("waiting");
      w.recordForwardResult(
        w.nextForwardBatch(100).map((m: any) => m.movement_id),
        null
      );
      expect(w.prepareUndo().error).toContain("Escrows");
      w.finalizeEscrow(ORG_ID, open.data.escrowId, 5);
      expect(w.getWalletState(ORG_ID).balance).toBe(0);
      const prepared = w.prepareUndo();
      expect(prepared.error).toBeNull();
      expect(w.prepareUndo().data.undoId).toBe(prepared.data.undoId);
      expect(w.isMoved()).toBe(false);
      // Nothing handed back yet: the wallet refuses (it holds nothing; the open
      // dispute also suspends it, as it always did on this wallet).
      expect(w.reserveCostInEscrow(ORG_ID, "r2", 1, CREDIT_LINE).error).not.toBeNull();
      // Experiential hands back the free $60 now; a repeat changes nothing.
      w.ctx.storage.transactionSync(() => w.creditHandBack(prepared.data.undoId, "c:part", 60e9));
      w.ctx.storage.transactionSync(() => w.creditHandBack(prepared.data.undoId, "c:part", 60e9));
      expect(w.getWalletState(ORG_ID).balance).toBe(6_000);
      // A purchase during the undo is the wallet's own again.
      w.addCredits(100, "evt_undo");
      expect(w.nextForwardBatch(100)).toHaveLength(0);
      // The final closing: $20 more once Experiential's leases drained, plus
      // the dispute it took out (this wallet suspends instead of deducting).
      const state = w.finishUndo(prepared.data.undoId, "c", 20e9);
      expect(state.handoffAt).toBeNull();
      expect(state.returning).toBe(false);
      expect(w.getWalletState(ORG_ID).balance).toBe(6_000 + 100 + 2_000 + 200);
      await settle(w);
    });
  });

  // Owner decision 2026-12-10: credit-line wallets are paused, never moved.
  it("never moves a wallet whose org has a credit line", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      const refused = w.handoffToExperiential(ORG_ID, true, {
        allowNegativeBalance: true,
        creditLimit: 500_000,
      });
      expect(refused.error).toContain(CREDIT_LINE_PAUSED);
      expect(w.getWalletState(ORG_ID).migration.handoffAt).toBeNull();
      expect(w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE).error).toBeNull();
      expect(w.nextForwardBatch(100)).toHaveLength(0);
      await settle(w);
    });
  });

  it("is a no-op for a wallet that never moves", async () => {
    await runInDurableObject(wallet, async (w: any) => {
      w.directDebit(ORG_ID, 3);
      w.addCredits(100, "evt_x");
      expect(w.nextForwardBatch(100)).toHaveLength(0);
      expect(w.getWalletState(ORG_ID).balance).toBe(10_000 - 3 + 100);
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
