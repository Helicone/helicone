import { describe, it, beforeEach, expect } from "vitest";
import { env, runInDurableObject } from "cloudflare:test";
import "../setup";
import { randomUUID } from "crypto";
import { SCALE_FACTOR } from "@worker/lib/durable-objects/Wallet";

// The move of a prepaid wallet to Experiential: freeze stops new escrows,
// seal drops stale escrows and fixes the balance that moves, and every money
// movement after the seal is tracked so it is settled once on the other side.
const ORG_ID = "wallet-migration-org";
const CREDIT_LINE = { limit: 0, enabled: false };

function stub() {
  // A fresh object per test: the migration state is one-way by design.
  return env.WALLET.get(env.WALLET.idFromName(`${ORG_ID}-${randomUUID()}`));
}

describe("wallet migration freeze and seal", () => {
  let wallet: ReturnType<typeof stub>;

  beforeEach(async () => {
    wallet = stub();
    await runInDurableObject(wallet, async (w: any) => {
      await w.setCredits(10_000, `test-credits-${randomUUID()}`); // $100
    });
  });

  it("refuses new escrows once frozen, with a retryable status", async () => {
    await runInDurableObject(wallet, (w: any) => {
      expect(w.reserveCostInEscrow(ORG_ID, "r1", 1, CREDIT_LINE).error).toBeNull();
      const frozen = w.freezeForMigration();
      expect(frozen.frozenAt).not.toBeNull();
      const refused = w.reserveCostInEscrow(ORG_ID, "r2", 1, CREDIT_LINE);
      expect(refused.error?.statusCode).toBe(503);
    });
  });

  it("seals only after the freeze and only when no young escrow is open", async () => {
    await runInDurableObject(wallet, (w: any) => {
      expect(w.sealForMigration(0).error).toContain("Freeze");
      const escrow = w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      w.freezeForMigration();
      const hour = 60 * 60 * 1000;
      w.ctx.storage.sql.exec("UPDATE migration_state SET frozen_at = ?", Date.now() - 2 * hour);
      // The escrow is younger than the drain window: it may still settle.
      expect(w.sealForMigration(hour).error).toContain("still open");
      w.finalizeEscrow(ORG_ID, escrow.data.escrowId, 2); // 2 cents used
      const sealed = w.sealForMigration(hour);
      expect(sealed.error).toBeNull();
      expect(sealed.data.sealedAt).not.toBeNull();
      expect(sealed.data.lateDebitUnits).toBe(0);
    });
  });

  it("drops a stale escrow at the seal without debiting it", async () => {
    await runInDurableObject(wallet, (w: any) => {
      w.reserveCostInEscrow(ORG_ID, "r1", 5, CREDIT_LINE);
      const storage = w.ctx.storage;
      storage.sql.exec("UPDATE escrows SET created_at = ?", Date.now() - 2 * 60 * 60 * 1000);
      w.freezeForMigration();
      // Sealing waits out the drain window after the freeze.
      expect(w.sealForMigration(60 * 60 * 1000).error).toContain("older than the freeze");
      storage.sql.exec("UPDATE migration_state SET frozen_at = ?", Date.now() - 2 * 60 * 60 * 1000);
      expect(w.sealForMigration(60 * 60 * 1000).error).toBeNull();
      const state = w.getWalletState(ORG_ID);
      expect(state.totalEscrow).toBe(0);
      expect(state.balance).toBe(10_000);
    });
  });

  it("tracks debits and credits after the seal as late movements", async () => {
    await runInDurableObject(wallet, (w: any) => {
      w.freezeForMigration();
      w.sealForMigration(0);
      w.directDebit(ORG_ID, 3); // a request that outlived the drain
      w.addCredits(500, `evt_${randomUUID()}`); // a purchase after the seal
      const state = w.getWalletState(ORG_ID);
      expect(state.migration.lateDebitUnits).toBe(3 * SCALE_FACTOR);
      expect(state.migration.lateCreditUnits).toBe(500 * SCALE_FACTOR);
      // The live balance keeps moving; the sealed balance is still $100.
      expect(state.balance).toBe(10_000 + 500 - 3);
    });
  });

  it("is a no-op for a wallet that never moves", async () => {
    await runInDurableObject(wallet, (w: any) => {
      const state = w.getWalletState(ORG_ID);
      expect(state.migration).toEqual({
        frozenAt: null,
        sealedAt: null,
        lateDebitUnits: 0,
        lateCreditUnits: 0,
      });
      expect(w.reserveCostInEscrow(ORG_ID, "r1", 1, CREDIT_LINE).error).toBeNull();
    });
  });
});
