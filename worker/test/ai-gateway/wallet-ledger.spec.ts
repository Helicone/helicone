import { describe, it, expect } from "vitest";
import "../setup";
import {
  LeasePool,
  LEASE_DRAW_MS,
  LEASE_WORST_CASES,
  WalletAnswer,
  walletCaller,
  walletSignature,
} from "@worker/lib/experiential/walletLedger";

// A moved wallet admits, settles and tops off on Experiential's ledger; the
// isolate's lease keeps the hot path local.
const ORG = "11111111-1111-4111-8111-111111111111";

class FakeLedger {
  calls: Array<Record<string, unknown>> = [];
  balance = 1_000_000;
  held = 0;
  status: string | null = null;

  call = async (_org: string, op: Record<string, unknown>): Promise<WalletAnswer> => {
    this.calls.push(op);
    switch (op.op) {
      case "lease": {
        if (this.status) {
          return { status: this.status, available_nano: 7 * 10_000_000, deny_reason: "banned" };
        }
        const available = this.balance - this.held;
        const grant = Math.min(Number(op.want_nano), available);
        if (grant < Number(op.min_nano)) {
          return { status: "insufficient", available_nano: available };
        }
        this.held += grant;
        return { status: "granted", granted_nano: grant };
      }
      case "lines":
        return { status: "granted", balance_nano: 123, lines: [] };
      default:
        return { status: "granted" };
    }
  };

  ops(name: string) {
    return this.calls.filter((c) => c.op === name);
  }
}

describe("wallet ledger client", () => {
  it("signs the same golden vector as Experiential", () => {
    expect(walletSignature("k".repeat(40), ORG, 1796644860, '{"op":"balance"}')).toBe(
      "0f7915dd0d6a8afe9a411c39e05dfd9202e60b0501a445f6d90b31b0426af35c"
    );
  });

  it("admits from one lease without a round trip per request", async () => {
    const ledger = new FakeLedger();
    const pool = new LeasePool(ledger.call);
    // Requests one after another (each finished before the next) stay local.
    for (let i = 0; i < 20; i++) {
      const outcome = await pool.reserve(ORG, 1000);
      if (outcome.kind !== "reserved") throw new Error("not reserved");
      await pool.cancel(outcome.reservation.escrowId);
    }
    expect(ledger.ops("lease")).toHaveLength(1);
    expect(ledger.ops("lease")[0]).toMatchObject({ want_nano: 8000, min_nano: 1000 });
  });

  it("shares one lease request between concurrent misses", async () => {
    const ledger = new FakeLedger();
    const pool = new LeasePool(ledger.call);
    const outcomes = await Promise.all(
      Array.from({ length: 6 }, () => pool.reserve(ORG, 1000))
    );
    expect(outcomes.every((o) => o.kind === "reserved")).toBe(true);
    expect(ledger.ops("lease")).toHaveLength(1);
  });

  it("never admits more than its leases hold", async () => {
    const ledger = new FakeLedger();
    ledger.balance = 3500;
    const pool = new LeasePool(ledger.call);
    const outcomes = [];
    for (let i = 0; i < 6; i++) {
      outcomes.push(await pool.reserve(ORG, 1000));
    }
    expect(outcomes.filter((o) => o.kind === "reserved")).toHaveLength(3);
    const refused = outcomes.find((o) => o.kind === "refused");
    expect(refused).toMatchObject({ kind: "refused", statusCode: 429 });
    expect(ledger.held).toBeLessThanOrEqual(ledger.balance);
  });

  it("answers today's refusals: 429 insufficient, 403 denied, and not_here", async () => {
    const ledger = new FakeLedger();
    ledger.balance = 0;
    const pool = new LeasePool(ledger.call);
    const insufficient = await pool.reserve(ORG, 5 * 10_000_000);
    expect(insufficient).toEqual({
      kind: "refused",
      statusCode: 429,
      message: "Insufficient balance for escrow. Available: 0 cents, needed: 5 cents",
    });
    ledger.status = "denied";
    expect(await pool.reserve(ORG, 1)).toMatchObject({ kind: "refused", statusCode: 403 });
    ledger.status = "not_here";
    expect(await pool.reserve(ORG, 1)).toEqual({ kind: "not_here" });
  });

  it("posts a finished request's line with its start time and closes a retired lease", async () => {
    const ledger = new FakeLedger();
    let now = 1_000;
    const pool = new LeasePool(ledger.call, () => now);
    const outcome = await pool.reserve(ORG, 1000);
    if (outcome.kind !== "reserved") throw new Error("not reserved");
    now += LEASE_DRAW_MS + 1;
    const balance = await pool.finish(outcome.reservation.escrowId, "req-1", 1_700_000, 400);
    expect(balance).toBe(123);
    expect(ledger.ops("lines")[0]).toEqual({
      op: "lines",
      lines: [
        {
          request_id: "req-1",
          requested_ms: 1_700_000,
          cost_nano: 400,
          lease_id: outcome.reservation.leaseId,
        },
      ],
    });
    expect(ledger.ops("close")).toEqual([
      { op: "close", lease_id: outcome.reservation.leaseId },
    ]);
    // A finished escrow is gone: finishing it again posts nothing.
    expect(await pool.finish(outcome.reservation.escrowId, "req-1", 1_700_000, 400)).toBeNull();
    expect(ledger.ops("lines")).toHaveLength(1);
  });

  it("gives a cancelled request's worst case back to its lease", async () => {
    const ledger = new FakeLedger();
    const pool = new LeasePool(ledger.call);
    const outcome = await pool.reserve(ORG, 1000);
    if (outcome.kind !== "reserved") throw new Error("not reserved");
    const before = pool.leaseState(ORG)[0].remainingNano;
    await pool.cancel(outcome.reservation.escrowId);
    expect(pool.leaseState(ORG)[0]).toMatchObject({
      remainingNano: before + 1000,
      inflight: 0,
    });
    expect(ledger.ops("lines")).toHaveLength(0);
  });

  it("refuses to call without configuration", async () => {
    const call = walletCaller({});
    await expect(call(ORG, { op: "balance" })).rejects.toThrow("not configured");
  });
});

describe("lease sizing", () => {
  it("grows the next lease with the requests in flight", async () => {
    const ledger = new FakeLedger();
    const pool = new LeasePool(ledger.call);
    const held = [];
    for (let i = 0; i < 12; i++) {
      held.push(await pool.reserve(ORG, 1000));
    }
    expect(held.every((o) => o.kind === "reserved")).toBe(true);
    const asks = ledger.ops("lease").map((op) => Number(op.want_nano));
    expect(asks[0]).toBe(LEASE_WORST_CASES * 1000);
    expect(Math.max(...asks)).toBeGreaterThan(LEASE_WORST_CASES * 1000);
  });
});

describe("lease turnover", () => {
  it("closes a retired lease with nothing in flight at once", async () => {
    const ledger = new FakeLedger();
    const pool = new LeasePool(ledger.call);
    const first = await pool.reserve(ORG, 1000);
    if (first.kind !== "reserved") throw new Error("not reserved");
    await pool.cancel(first.reservation.escrowId);
    // A bigger request misses: a new lease takes over and the idle one closes.
    expect((await pool.reserve(ORG, 9000)).kind).toBe("reserved");
    await new Promise((r) => setTimeout(r, 0));
    const closed = ledger.ops("close").map((c) => c.lease_id);
    expect(closed).toContain(first.reservation.leaseId);
    // Every lease still open has something in flight or is the live one.
    const open = pool.leaseState(ORG);
    expect(open.filter((l) => l.retired && l.inflight === 0)).toHaveLength(0);
  });
});
