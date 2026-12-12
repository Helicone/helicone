import { describe, it, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import "../setup";
import { randomUUID } from "crypto";
import { WALLET_MOVED } from "@worker/lib/durable-objects/Wallet";
import {
  LeasePool,
  LEASE_DRAW_MS,
  NANO_PER_CENT,
  walletCaller,
} from "@worker/lib/experiential/walletLedger";
import { forwarderEnv } from "@worker/lib/experiential/walletForwarder";

// The move of one real wallet onto a PREVIEW of Experiential's ledger, end to
// end, with requests in flight on both sides: nothing fails, nothing is
// charged twice, the balances add up to the cent, and the undo hands every
// cent back. Runs only with EXPERIENTIAL_PREVIEW_BASE_URL, _KEY and _ORG (a
// Helicone org linked on that preview, never moved before); never production.
const base = (env as { EXPERIENTIAL_BILLING_BASE_URL?: string }).EXPERIENTIAL_BILLING_BASE_URL ?? "";
const ORG = (env as { EXPERIENTIAL_PREVIEW_ORG?: string }).EXPERIENTIAL_PREVIEW_ORG ?? "";
const run = base.includes(".preview.") && ORG !== "";
const CREDIT_LINE = { limit: 0, enabled: false };
// Requests in flight at once. The harness runs in workerd on one machine, whose
// outbound connections to one host are few: wider batches queue there, not on the ledger.
const WIDTH = Number((env as { EXPERIENTIAL_PREVIEW_WIDTH?: string }).EXPERIENTIAL_PREVIEW_WIDTH ?? "5") || 5;
const NO_LINE = { allowNegativeBalance: false, creditLimit: 0 };

async function until<T>(read: () => Promise<T>, done: (v: T) => boolean, ms = 120_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value) || Date.now() > deadline) return value;
    await new Promise((r) => setTimeout(r, 1000));
  }
}

describe.skipIf(!run)("wallet move on a preview", { retry: 0 }, () => {
  it("moves with requests in flight, adds up to the cent, and undoes", { timeout: 600_000 }, async () => {
    const call = walletCaller(forwarderEnv(env));
    let now = Date.now();
    const pool = new LeasePool(call, () => now);
    const wallet = env.WALLET.get(env.WALLET.idFromName(`preview-move-${randomUUID()}`));
    await runInDurableObject(wallet, async (w: any) => {
      await w.setCredits(5_000, `preview-${randomUUID()}`); // $50
      // Three requests in flight on the wallet when it moves.
      const before = [100, 100, 100].map(
        (c, i) => w.reserveCostInEscrow(ORG, `pre-${i}`, c, CREDIT_LINE).data.escrowId
      );
      const handed = w.handoffToExperiential(ORG, false, NO_LINE);
      expect(handed.error).toBeNull();
      await until(() => w.forwardMovements(ORG), (done: boolean) => done);
      expect(w.getMigrationState().forwardedMovements).toBe(1);

      // 200 requests, WIDTH at a time, each admitted the way the worker does: the
      // Durable Object first (an isolate that has not seen the move), which
      // answers wallet_moved, then Experiential's lease.
      let spentCents = 0;
      let failures = 0;
      const kinds: Record<string, number> = {};
      const lines: Array<{ id: string; ms: number; cents: number }> = [];
      for (let batch = 0; batch < 200 / WIDTH; batch++) {
        const outcomes = await Promise.all(
          Array.from({ length: WIDTH }, async (_, i) => {
            const cents = 1 + ((batch * WIDTH + i) % 20); // within its 20-cent worst case
            const escrow = w.reserveCostInEscrow(ORG, `post-${batch}-${i}`, 20, CREDIT_LINE);
            if (escrow.error?.message !== WALLET_MOVED) return "no-moved";
            const admitted = await pool.reserve(ORG, 21 * NANO_PER_CENT);
            if (admitted.kind !== "reserved") {
              if (admitted.kind === "refused") console.log(`preview_move_refused ${admitted.message}`);
              return admitted.kind;
            }
            const id = randomUUID();
            const ms = Date.now();
            await pool.finish(admitted.reservation.escrowId, id, ms, cents * NANO_PER_CENT);
            lines.push({ id, ms, cents });
            spentCents += cents;
            return "ok";
          })
        );
        failures += outcomes.filter((o) => o !== "ok").length;
        for (const o of outcomes) kinds[o] = (kinds[o] ?? 0) + 1;
      }
      console.log(`preview_move_outcomes ${JSON.stringify(kinds)}`);
      expect(failures).toBe(0);

      // A retried line changes nothing.
      const retry = await call(ORG, {
        op: "lines",
        lines: lines.slice(0, 20).map((l) => ({
          request_id: l.id,
          requested_ms: l.ms,
          cost_nano: l.cents * NANO_PER_CENT,
          lease_id: null,
        })),
      });
      expect(retry.lines?.every((l) => !l.applied)).toBe(true);

      // The three requests from before the move finish here: 40 and 100 spent,
      // one overran to 130.
      w.finalizeEscrow(ORG, before[0], 40);
      w.finalizeEscrow(ORG, before[1], 100);
      w.finalizeEscrow(ORG, before[2], 130);
      await until(() => w.forwardMovements(ORG), (done: boolean) => done);
      expect(w.getWalletState(ORG).balance).toBe(0);
      expect(w.getWalletState(ORG).totalEscrow).toBe(0);

      // Every lease closed: retire them and close.
      now += LEASE_DRAW_MS + 1;
      await pool.closeRetired();

      const expectedNano = (5_000 - 270 - spentCents) * NANO_PER_CENT;
      const settled = await until(
        () => call(ORG, { op: "balance" }),
        (a) => a.balance_nano === expectedNano && a.available_nano === expectedNano
      );
      console.log(
        `preview_move_balance spent_cents=${spentCents} lines=${lines.length} expected_nano=${expectedNano} got=${settled.balance_nano}`
      );
      expect(settled.balance_nano).toBe(expectedNano);
      expect(settled.available_nano).toBe(expectedNano);

      // The undo: everything comes back to the wallet, to the cent.
      const first = await w.undoHandoff(ORG);
      expect(first.error).toBeNull();
      const finished = await until(
        async () => {
          if (w.isHandedOff()) await w.undoHandoff(ORG);
          return w.getMigrationState();
        },
        (s: any) => s.handoffAt === null
      );
      expect(finished.handoffAt).toBeNull();
      expect(w.getWalletState(ORG).balance * NANO_PER_CENT).toBe(expectedNano);
      // Experiential's side forgets the wallet once its directory cache (15 s) expires.
      const gone = await until(() => call(ORG, { op: "balance" }), (a) => a.status === "not_here", 60_000);
      expect(gone.status).toBe("not_here");
      await w.ctx.storage.deleteAlarm();
    });
  });
});
