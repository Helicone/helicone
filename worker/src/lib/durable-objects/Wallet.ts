import { DurableObject } from "cloudflare:workers";
import { err, ok, Result } from "../util/results";
import Stripe from "stripe";
import { AutoTopoffManager } from "../managers/AutoTopoffManager";
import {
  forwardToExperiential,
  forwarderEnv,
} from "../experiential/walletForwarder";
import {
  CREDIT_LINE_PAUSED,
  CREDIT_LINE_PAUSED_MESSAGE,
  OrgCreditLine,
  hasCreditLine,
} from "../experiential/creditLinePause";

export const MS_BETWEEN_ALARMS = 5 * 1000 * 60; // 5 minutes

// 10^10 is the scale factor for the balance
// (which is sent to us by stripe in cents)
// NOTE:  this is off by 10x what our `COST_PRECISION_MULTIPLIER` is in JAWN
export const SCALE_FACTOR = 10_000_000_000;

// minimum wallet balance to start an escrow: 1 cent, scaled
const MINIMUM_RESERVE = 1 * SCALE_FACTOR;

// After the handoff, queued movements leave every few seconds, 100 at a time.
const FORWARD_INTERVAL_MS = 5 * 1000;
const FORWARD_BATCH = 100;
// Experiential reports nano-USD; the wallet counts scaled cents (10^10 per cent).
const NANO_TO_UNITS = 1000;
// 500 units is half a nano-USD: the smallest debit Experiential books as 1 nano.
const HALF_NANO_UNITS = 500;
// A handed-off wallet re-reads Experiential's balance at least this often.
const REFRESH_INTERVAL_MS = 15 * 1000;
const TOPOFF_DUE_KEY = "topoff_due_at";
const DISPUTE_RELEASE_STATUSES = ["won", "warning_closed", "charge_refunded"];
export const SYNC_STALENESS_THRESHOLD = 60_000; // 1min
export const ALERT_THRESHOLD = 10; // $0.10, 10cents
export const ALERT_ID = "total_spend_delta_alert";

// Alert state constants
export const ALERT_STATE_ON = "on";
export const ALERT_STATE_OFF = "off";

// Stripe dispute status values that indicate an unresolved/active dispute
// These are the official Stripe dispute status values for active disputes
const UNRESOLVED_DISPUTE_STATUSES: Stripe.Dispute.Status[] = [
  "needs_response",
  "under_review",
  "warning_needs_response",
  "warning_under_review",
];

export interface WalletState {
  // totalCredits - totalDebits
  balance: number;
  // balance - totalEscrow
  effectiveBalance: number;
  // sum of escrows for in-flight requests
  totalEscrow: number;
  // totalDebits, ie all the token usage from aggregated_debits table
  totalDebits: number;
  // totalCredits, ie all the purchases from stripe
  totalCredits: number;
  // list of requests that we were unable to parse the cost from and therefore were unable to record token usage for
  disallowList: (DisallowListEntry & { helicone_request_id: string })[];
  // wallet dispute status
  disputeStatus: DisputeStatus;
  // active disputes
  activeDisputes: Dispute[];
  // the handoff to Experiential (null until it happens)
  migration: WalletMigrationState;
}

// The handoff of this wallet to Experiential's credit ledger, with no
// interruption: nothing is frozen and no request is refused. At handoffAt the
// wallet records its balance (credits minus debits; open escrows are not spent
// yet) and queues it as the opening. From then on every money movement is ALSO
// queued (forward_queue) and forwarded to Experiential in order, exactly once,
// by the alarm: Experiential's ledger is the authority, this wallet a mirror
// that keeps serving and caps its admissions by the balance Experiential last
// reported (remoteAvailableUnits). All *Units fields are scaled cents
// (SCALE_FACTOR); balance and the other WalletState fields are cents.
export interface WalletMigrationState {
  handoffAt: number | null;
  handoffBalanceUnits: number | null;
  pendingMovements: number;
  pendingDebitUnits: number;
  forwardedMovements: number;
  deadLetterMovements: number;
  remoteAvailableUnits: number | null;
  lastForwardError: string | null;
}

export type MovementKind =
  | "opening"
  | "debit"
  | "purchase"
  | "refund"
  | "dispute"
  | "dispute_won"
  | "closing";

export interface PurchasedCredits {
  id: string;
  createdAt: number;
  credits: number;
  // ie the stripe_payment_intent_id
  referenceId: string;
}

export interface PaginatedPurchasedCredits {
  purchases: PurchasedCredits[];
  total: number;
  page: number;
  pageSize: number;
}

export interface DisallowListEntry {
  provider: string;
  model: string;
}

export interface Dispute {
  id: string;
  chargeId: string;
  amount: number;
  currency: string;
  reason: string;
  status: Stripe.Dispute.Status;
  createdAt: number;
  eventId: string;
}

export enum DisputeStatus {
  ACTIVE = "active",
  SUSPENDED = "suspended",
  RESOLVED = "resolved",
}

export interface Escrow {
  id: string;
  // amount in USD unit amounts (cents)
  amount: number;
  createdAt: number;
  requestId: string;
}

export interface TotalCreditsPurchased {
  totalCredits: number;
}

export class Wallet extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.initializeTable();
  }

  private initializeTable(): void {
    this.ctx.storage.sql.exec(`
      CREATE TABLE IF NOT EXISTS processed_webhook_events (
        id TEXT PRIMARY KEY,
        processed_at INTEGER NOT NULL
      );
      -- used to prevent scenarios where we are able to record
      -- token usage, eg, we are unable to parse the response body
      -- and extract the tokens used.
      CREATE TABLE IF NOT EXISTS disallow_list (
        helicone_request_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        PRIMARY KEY (provider, model)
      );
      -- Escrows for pre-authorization of requests
      CREATE TABLE IF NOT EXISTS escrows (
        id TEXT PRIMARY KEY,
        amount INTEGER NOT NULL,
        created_at INTEGER NOT NULL,
        request_id TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS credit_purchases (
        id TEXT PRIMARY KEY,
        created_at INTEGER NOT NULL,
        -- eg credits purchased from stripe
        credits INTEGER NOT NULL,
        -- ie the stripe_payment_intent_id
        reference_id TEXT NOT NULL
      );
      -- Tracks accumulated pass through billing credits spent (ie debits) per organization with reconciliation data.
      -- This table serves as the worker's working copy of total pass through billing credits spent by each org,
      -- aggregating actual token usage costs from all requests. It includes reconciliation
      -- fields to sync with ClickHouse analytics DB (the source of truth) and detect billing discrepancies.
      -- 
      -- this is basically a struct with one row that has the total amount of pass through billing credits SPENT by an org.
      -- since we need to have a primary key, we are just re-using the org id even though the wallet is already scoped to an org.
      CREATE TABLE IF NOT EXISTS aggregated_debits (
        org_id     TEXT PRIMARY KEY,
        debits INTEGER NOT NULL DEFAULT 0,           -- Total spending in scaled cents (SCALE_FACTOR)
        updated_at  INTEGER NOT NULL,                -- Last time debits were updated
        -- Reconciliation fields for ClickHouse sync (the source of truth):
        ch_last_checked_at INTEGER NOT NULL,         -- When we last fetched total from ClickHouse  
        ch_last_value INTEGER NOT NULL DEFAULT 0     -- Last known ClickHouse total for comparison
      );
      CREATE TABLE IF NOT EXISTS alert_state (
        id TEXT PRIMARY KEY,
        -- boolean would also work but sqlite uses ints for booleans and then it gets messy
        state TEXT NOT NULL DEFAULT '${ALERT_STATE_OFF}',
        created_at INTEGER NOT NULL
      );
      -- The handoff to Experiential: one row, id 'migration'.
      CREATE TABLE IF NOT EXISTS migration_state (
        id TEXT PRIMARY KEY,
        handoff_at INTEGER NOT NULL,
        balance_units INTEGER NOT NULL,
        carry_debt INTEGER NOT NULL DEFAULT 0,
        remote_available_units INTEGER,
        last_forward_error TEXT
      );
      -- Money movements after the handoff, forwarded in seq order. Debits are
      -- coalesced into the one open row (open = 1) until the alarm closes it,
      -- so a resent movement always carries the same amount. forwarded: 0
      -- pending, 1 booked by Experiential, 2 refused for good (dead letter:
      -- counted in the state, logged, and the queue moves on past it).
      CREATE TABLE IF NOT EXISTS forward_queue (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        movement_id TEXT NOT NULL UNIQUE,
        kind TEXT NOT NULL,
        units INTEGER NOT NULL,
        reference TEXT NOT NULL,
        occurred_at INTEGER NOT NULL,
        open INTEGER NOT NULL DEFAULT 0,
        forwarded INTEGER NOT NULL DEFAULT 0
      );
      -- Disputed amounts held back on Experiential's ledger (queued as a
      -- 'dispute' movement), released once ('dispute_won') when the dispute
      -- ends without the money leaving: won, warning_closed, charge_refunded.
      -- A handoff undone (the wallet is authoritative again): one row per
      -- undo, with the balance Experiential handed back. Kept as a record.
      CREATE TABLE IF NOT EXISTS handoff_undos (
        id TEXT PRIMARY KEY,
        started_at INTEGER NOT NULL,
        finished_at INTEGER,
        closing_nano INTEGER,
        adjustment_units INTEGER
      );
      CREATE TABLE IF NOT EXISTS dispute_holds (
        dispute_id TEXT PRIMARY KEY,
        units INTEGER NOT NULL,
        released INTEGER NOT NULL DEFAULT 0
      );
      -- Tracks disputes 
      CREATE TABLE IF NOT EXISTS disputes (
        id TEXT PRIMARY KEY,
        charge_id TEXT NOT NULL,
        amount INTEGER NOT NULL,
        currency TEXT NOT NULL,
        reason TEXT NOT NULL,
        status TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        event_id TEXT NOT NULL UNIQUE
      );
    `);
  }

  private migrationRow(): {
    handoff_at: number;
    balance_units: number;
    carry_debt: number;
    remote_available_units: number | null;
    last_forward_error: string | null;
  } | null {
    return (
      this.ctx.storage.sql
        .exec<{
          handoff_at: number;
          balance_units: number;
          carry_debt: number;
          remote_available_units: number | null;
          last_forward_error: string | null;
        }>(
          "SELECT handoff_at, balance_units, carry_debt, remote_available_units, last_forward_error FROM migration_state WHERE id = 'migration'"
        )
        .toArray()[0] ?? null
    );
  }

  isHandedOff(): boolean {
    return this.migrationRow() !== null;
  }

  // Queue one movement after the handoff, inside the caller's transaction.
  private queueMovement(
    kind: MovementKind,
    units: number,
    reference: string
  ): void {
    if (!this.isHandedOff() || !(units > 0)) {
      return;
    }
    const now = Date.now();
    if (kind === "debit") {
      const open = this.ctx.storage.sql
        .exec<{ seq: number }>(
          "SELECT seq FROM forward_queue WHERE open = 1 AND kind = 'debit' LIMIT 1"
        )
        .toArray()[0];
      if (open) {
        this.ctx.storage.sql.exec(
          "UPDATE forward_queue SET units = units + ? WHERE seq = ?",
          units,
          open.seq
        );
        this.scheduleForward();
        return;
      }
    }
    this.scheduleForward();
    this.ctx.storage.sql.exec(
      "INSERT INTO forward_queue (movement_id, kind, units, reference, occurred_at, open) VALUES (?, ?, ?, ?, ?, ?)",
      `${kind}-${crypto.randomUUID()}`,
      kind,
      units,
      reference,
      now,
      kind === "debit" ? 1 : 0
    );
  }

  // Bring the alarm forward to the forwarding interval (never push it back).
  // The alarm time this object last set (null: unknown since it started, or
  // the alarm ran). Kept in memory so a money path schedules forwarding with
  // one storage write and never leaves a read-then-write promise pending.
  private alarmAt: number | null = null;

  private scheduleForward(): void {
    const due = Date.now() + FORWARD_INTERVAL_MS;
    if (this.alarmAt === null || this.alarmAt > due) {
      this.alarmAt = due;
      // A storage write: the output gate holds the reply until it lands.
      void this.ctx.storage.setAlarm(due);
    }
  }

  // Movements not yet booked by Experiential, signed as they will book there:
  // purchases (settled money, already in this wallet) add at once, so a
  // customer who just topped up can spend while forwarding is down; refunds,
  // dispute holds and debits subtract. Releases (dispute_won) wait for the
  // booking. The opening is the remote figure itself, never counted here.
  private pendingSignedUnits(): number {
    return this.ctx.storage.sql
      .exec<{ total: number }>(
        `SELECT COALESCE(SUM(CASE kind
           WHEN 'purchase' THEN units
           WHEN 'debit' THEN -units
           WHEN 'refund' THEN -units
           WHEN 'dispute' THEN -units
           ELSE 0 END), 0) as total
         FROM forward_queue WHERE forwarded = 0`
      )
      .one().total;
  }

  private pendingPurchaseCount(): number {
    return this.ctx.storage.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) as n FROM forward_queue WHERE forwarded = 0 AND kind = 'purchase'"
      )
      .one().n;
  }

  // Auto top-off waits while an earlier purchase has not reached Experiential:
  // its money is real, and charging again on a stale balance double charges.
  topoffBlockedByPendingPurchase(): boolean {
    return this.isHandedOff() && this.pendingPurchaseCount() > 0;
  }

  private pendingDebitUnits(): number {
    return this.ctx.storage.sql
      .exec<{ total: number }>(
        "SELECT COALESCE(SUM(units), 0) as total FROM forward_queue WHERE forwarded = 0 AND kind = 'debit'"
      )
      .one().total;
  }

  private openEscrowUnits(): number {
    return this.ctx.storage.sql
      .exec<{ total: number }>(
        "SELECT COALESCE(SUM(amount), 0) as total FROM escrows"
      )
      .one().total;
  }

  // What this wallet may still admit, in units: its own available balance,
  // capped after the handoff by Experiential's last reported balance minus
  // the debits not forwarded yet and minus every open escrow (each will become
  // a debit there; escrows opened before the handoff were not taken out of
  // the opening). Experiential's ledger is the authority; its figure is
  // refreshed on every forward and at least every REFRESH_INTERVAL_MS.
  private capByExperiential(localAvailableUnits: number): number {
    const row = this.migrationRow();
    if (row === null || row.remote_available_units === null || row.carry_debt === 1) {
      return localAvailableUnits;
    }
    return Math.min(
      localAvailableUnits,
      row.remote_available_units + this.pendingSignedUnits() - this.openEscrowUnits()
    );
  }

  // Hold a disputed amount on Experiential's ledger (once per dispute).
  private holdDispute(disputeId: string, units: number): void {
    const held = this.ctx.storage.sql
      .exec<{ n: number }>(
        "SELECT COUNT(*) as n FROM dispute_holds WHERE dispute_id = ?",
        disputeId
      )
      .one().n;
    if (held > 0 || !this.isHandedOff()) {
      return;
    }
    this.ctx.storage.sql.exec(
      "INSERT INTO dispute_holds (dispute_id, units) VALUES (?, ?)",
      disputeId,
      units
    );
    this.queueMovement("dispute", units, disputeId);
  }

  // Give a held amount back (once) when the dispute ends without the money leaving.
  private releaseDisputeHold(disputeId: string): void {
    const hold = this.ctx.storage.sql
      .exec<{ units: number; released: number }>(
        "SELECT units, released FROM dispute_holds WHERE dispute_id = ?",
        disputeId
      )
      .toArray()[0];
    if (!hold || hold.released === 1) {
      return;
    }
    this.ctx.storage.sql.exec(
      "UPDATE dispute_holds SET released = 1 WHERE dispute_id = ?",
      disputeId
    );
    this.queueMovement("dispute_won", hold.units, disputeId);
  }

  getMigrationState(): WalletMigrationState {
    const row = this.migrationRow();
    const counts = this.ctx.storage.sql
      .exec<{ pending: number; forwarded: number; dead: number }>(
        "SELECT COALESCE(SUM(forwarded = 0), 0) as pending, COALESCE(SUM(forwarded = 1), 0) as forwarded, COALESCE(SUM(forwarded = 2), 0) as dead FROM forward_queue"
      )
      .one();
    return {
      handoffAt: row?.handoff_at ?? null,
      handoffBalanceUnits: row?.balance_units ?? null,
      pendingMovements: counts.pending,
      pendingDebitUnits: this.pendingDebitUnits(),
      forwardedMovements: counts.forwarded,
      deadLetterMovements: counts.dead,
      remoteAvailableUnits: row?.remote_available_units ?? null,
      lastForwardError: row?.last_forward_error ?? null,
    };
  }

  // The handoff, one transaction: the balance now becomes the opening, every
  // dispute still open becomes a hold, and every later movement is forwarded.
  // Idempotent. Nothing is refused to customers. A balance below zero hands
  // off only with carryDebt, decided here in the same transaction as the read.
  handoffToExperiential(
    orgId: string,
    carryDebt: boolean,
    creditLine: OrgCreditLine
  ): Result<WalletMigrationState, string> {
    // Credit-line wallets are paused (owner decision): never handed off.
    if (hasCreditLine(creditLine) && !this.isHandedOff()) {
      return err(`${CREDIT_LINE_PAUSED}: ${CREDIT_LINE_PAUSED_MESSAGE}`);
    }
    void this.ctx.storage.put("org_id", orgId);
    const refused = this.ctx.storage.transactionSync((): string | null => {
      if (this.isHandedOff()) {
        return null;
      }
      const credits = this.ctx.storage.sql
        .exec<{ total: number }>(
          "SELECT COALESCE(SUM(credits), 0) as total FROM credit_purchases"
        )
        .one().total;
      const debits = this.ctx.storage.sql
        .exec<{ total: number }>(
          "SELECT COALESCE(SUM(debits), 0) as total FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one().total;
      if (credits - debits < 0 && !carryDebt) {
        return "This wallet is below zero: hand it off with carryDebt only after an owner decision";
      }
      const now = Date.now();
      this.ctx.storage.sql.exec(
        "INSERT INTO migration_state (id, handoff_at, balance_units, carry_debt) VALUES ('migration', ?, ?, ?)",
        now,
        credits - debits,
        carryDebt ? 1 : 0
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO forward_queue (movement_id, kind, units, reference, occurred_at, open) VALUES ('opening', 'opening', ?, 'handoff', ?, 0)",
        credits - debits,
        now
      );
      // The opening includes every purchase, disputed ones too: hold each
      // unresolved dispute so won and lost resolve the same way as one
      // opened after the handoff (won or warning_closed releases it).
      const open = this.ctx.storage.sql
        .exec<{ id: string; amount: number }>(
          `SELECT id, amount FROM disputes WHERE status IN (${UNRESOLVED_DISPUTE_STATUSES.map(() => "?").join(", ")}) ORDER BY created_at`,
          ...UNRESOLVED_DISPUTE_STATUSES
        )
        .toArray();
      for (const dispute of open) {
        this.holdDispute(dispute.id, dispute.amount);
      }
      return null;
    });
    if (refused !== null) {
      return err(refused);
    }
    this.scheduleForward();
    return ok(this.getMigrationState());
  }

  // The movements to send next, in order (the open debit row is closed first
  // so its amount is fixed before it ever leaves).
  nextForwardBatch(limit: number): Array<{
    movement_id: string;
    kind: MovementKind;
    units: number;
    occurred_at: number;
  }> {
    return this.ctx.storage.transactionSync(() => {
      // A debit row closes once it is worth at least half a nano-USD (500
      // units round to 1 nano); a smaller one keeps accumulating, so nothing
      // Experiential would refuse as zero is ever sent.
      this.ctx.storage.sql.exec(
        "UPDATE forward_queue SET open = 0 WHERE open = 1 AND units >= ?",
        HALF_NANO_UNITS
      );
      return this.ctx.storage.sql
        .exec<{
          movement_id: string;
          kind: MovementKind;
          units: number;
          occurred_at: number;
        }>(
          "SELECT movement_id, kind, units, occurred_at FROM forward_queue WHERE forwarded = 0 AND open = 0 ORDER BY seq LIMIT ?",
          limit
        )
        .toArray();
    });
  }

  // Experiential's answer: what it booked, and its balance after.
  recordForwardResult(
    appliedIds: string[],
    remoteAvailableUnits: number | null,
    error: string | null,
    rejectedIds: string[] = []
  ): void {
    this.ctx.storage.transactionSync(() => {
      for (const id of appliedIds) {
        this.ctx.storage.sql.exec(
          "UPDATE forward_queue SET forwarded = 1 WHERE movement_id = ?",
          id
        );
      }
      for (const id of rejectedIds) {
        this.ctx.storage.sql.exec(
          "UPDATE forward_queue SET forwarded = 2 WHERE movement_id = ?",
          id
        );
      }
      this.ctx.storage.sql.exec(
        "UPDATE migration_state SET remote_available_units = COALESCE(?, remote_available_units), last_forward_error = ? WHERE id = 'migration'",
        remoteAvailableUnits,
        error
      );
    });
  }

  private undoInProgress(): boolean {
    return (
      this.ctx.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) as n FROM handoff_undos WHERE finished_at IS NULL"
        )
        .one().n > 0
    );
  }

  // Undoing a handoff, step 1: only once every earlier movement is booked
  // (a debit row still under half a nano-USD is not waited for), so the
  // closing Experiential books reflects everything this wallet sent.
  // Idempotent: an unfinished undo is resumed.
  prepareUndo(): Result<{ undoId: string }, string> {
    return this.ctx.storage.transactionSync(() => {
      if (!this.isHandedOff()) {
        return err("This wallet is not handed off");
      }
      const open = this.ctx.storage.sql
        .exec<{ id: string }>(
          "SELECT id FROM handoff_undos WHERE finished_at IS NULL LIMIT 1"
        )
        .toArray()[0];
      if (open) {
        return ok({ undoId: open.id });
      }
      const waiting = this.ctx.storage.sql
        .exec<{ n: number }>(
          "SELECT COUNT(*) as n FROM forward_queue WHERE forwarded = 0 AND NOT (open = 1 AND units < ?)",
          HALF_NANO_UNITS
        )
        .one().n;
      if (waiting > 0) {
        return err(
          `${waiting} movement(s) still waiting to reach Experiential; retry once forwarding catches up`
        );
      }
      const undoId = crypto.randomUUID();
      this.ctx.storage.sql.exec(
        "INSERT INTO handoff_undos (id, started_at) VALUES (?, ?)",
        undoId,
        Date.now()
      );
      return ok({ undoId });
    });
  }

  // Step 2, once Experiential booked the closing and answered closingNano:
  // this wallet's balance becomes exactly Experiential's balance at the
  // closing, plus what happened here since (movements still queued), plus the
  // dispute holds not released (this wallet never deducts a dispute). The
  // difference is one credit row; then the handoff state is cleared and the
  // wallet is authoritative again. Nothing is lost in either direction.
  finishUndo(orgId: string, undoId: string, closingNano: number): WalletMigrationState {
    this.ctx.storage.transactionSync(() => {
      const credits = this.ctx.storage.sql
        .exec<{ total: number }>(
          "SELECT COALESCE(SUM(credits), 0) as total FROM credit_purchases"
        )
        .one().total;
      const debits = this.ctx.storage.sql
        .exec<{ total: number }>(
          "SELECT COALESCE(SUM(debits), 0) as total FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one().total;
      const sinceClosing = this.ctx.storage.sql
        .exec<{ total: number }>(
          `SELECT COALESCE(SUM(CASE kind
             WHEN 'purchase' THEN units
             WHEN 'dispute_won' THEN units
             WHEN 'debit' THEN -units
             WHEN 'refund' THEN -units
             WHEN 'dispute' THEN -units
             ELSE 0 END), 0) as total
           FROM forward_queue WHERE forwarded = 0`
        )
        .one().total;
      const heldDisputes = this.ctx.storage.sql
        .exec<{ total: number }>(
          "SELECT COALESCE(SUM(units), 0) as total FROM dispute_holds WHERE released = 0"
        )
        .one().total;
      const target = closingNano * NANO_TO_UNITS + sinceClosing + heldDisputes;
      const adjustment = target - (credits - debits);
      if (adjustment !== 0) {
        this.ctx.storage.sql.exec(
          "INSERT INTO credit_purchases (id, created_at, credits, reference_id) VALUES (?, ?, ?, ?)",
          crypto.randomUUID(),
          Date.now(),
          adjustment,
          `handoff-undo:${undoId}`
        );
      }
      this.ctx.storage.sql.exec(
        "UPDATE handoff_undos SET finished_at = ?, closing_nano = ?, adjustment_units = ? WHERE id = ?",
        Date.now(),
        closingNano,
        adjustment,
        undoId
      );
      this.ctx.storage.sql.exec("DELETE FROM forward_queue");
      this.ctx.storage.sql.exec("DELETE FROM dispute_holds");
      this.ctx.storage.sql.exec("DELETE FROM migration_state");
    });
    return this.getMigrationState();
  }

  // The whole undo: prepare, forward the one closing, finish. Retrying after a
  // failure at any step is safe (the closing is idempotent per org).
  async undoHandoff(orgId: string): Promise<Result<WalletMigrationState, string>> {
    const prepared = this.prepareUndo();
    if (prepared.error !== null) {
      return err(prepared.error);
    }
    const closingId = `closing-${prepared.data.undoId}`;
    const result = await forwardToExperiential(forwarderEnv(this.env), orgId, [
      { id: closingId, kind: "closing", units: 0, occurredAtMs: Date.now() },
    ]);
    const closingNano = result.appliedAmountsNano[closingId];
    if (!result.appliedIds.includes(closingId) || closingNano === undefined) {
      return err(
        `Experiential did not book the closing: ${result.error ?? result.rejected.map((r) => r.reason).join(", ")}`
      );
    }
    return ok(this.finishUndo(orgId, prepared.data.undoId, closingNano));
  }

  carriesDebt(): boolean {
    return (this.migrationRow()?.carry_debt ?? 0) === 1;
  }

  addToDisallowList(
    heliconeRequestId: string,
    provider: string,
    model: string
  ): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO disallow_list (helicone_request_id, created_at, provider, model) VALUES (?, ?, ?, ?)",
      heliconeRequestId,
      Date.now(),
      provider,
      model
    );
  }

  removeFromDisallowList(provider: string, model: string): void {
    this.ctx.storage.sql.exec(
      "DELETE FROM disallow_list WHERE provider = ? AND model = ?",
      provider,
      model
    );
  }

  getDisallowList(): DisallowListEntry[] {
    const result = this.ctx.storage.sql
      .exec<{
        provider: string;
        model: string;
      }>("SELECT provider, model FROM disallow_list")
      .toArray();

    return result;
  }

  isEventProcessed(eventId: string): boolean {
    const count = this.ctx.storage.sql
      .exec<{
        count: number;
      }>(
        "SELECT COALESCE(count(*), 0) as count FROM processed_webhook_events WHERE id = ?",
        eventId
      )
      .one().count;
    return count > 0;
  }

  // amount is in cents
  addCredits(amount: number, eventId: string): void {
    const scaledAmount = amount * SCALE_FACTOR;
    this.ctx.storage.transactionSync(() => {
      this.queueMovement("purchase", scaledAmount, eventId);
      this.ctx.storage.sql.exec(
        "INSERT INTO credit_purchases (id, created_at, credits, reference_id) VALUES (?, ?, ?, ?)",
        crypto.randomUUID(),
        Date.now(),
        scaledAmount,
        eventId
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO processed_webhook_events (id, processed_at) VALUES (?, ?)",
        eventId,
        Date.now()
      );
    });
  }

  // amount is in cents
  setCredits(amount: number, eventId: string): void {
    if (this.env.ENVIRONMENT !== "development") {
      return;
    }
    const scaledAmount = amount * SCALE_FACTOR;
    this.ctx.storage.transactionSync(() => {
      this.ctx.storage.sql.exec("DELETE FROM credit_purchases");
      this.ctx.storage.sql.exec(
        "INSERT INTO credit_purchases (id, created_at, credits, reference_id) VALUES (?, ?, ?, ?)",
        crypto.randomUUID(),
        Date.now(),
        scaledAmount,
        eventId
      );
      this.ctx.storage.sql.exec(
        "INSERT INTO processed_webhook_events (id, processed_at) VALUES (?, ?)",
        eventId,
        Date.now()
      );
    });
  }

  // amount is in cents
  deductCredits(
    amount: number,
    eventId: string,
    orgId: string
  ): Result<void, string> {
    const scaledAmount = amount * SCALE_FACTOR;
    return this.ctx.storage.transactionSync(() => {
      // Get current balance and escrow
      const totalCreditsPurchased = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(credits), 0) as total FROM credit_purchases")
        .one().total;

      const totalDebits = this.ctx.storage.sql
        .exec<{
          total: number;
        }>(
          "SELECT COALESCE(SUM(debits), 0) as total FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one().total;

      const escrowSum = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(amount), 0) as total FROM escrows")
        .one().total;

      const currentBalance = totalCreditsPurchased - totalDebits;
      const effectiveBalance = currentBalance - escrowSum;

      // Check if refund amount exceeds effective balance (after the handoff,
      // Experiential's balance: spend there is invisible to this wallet).
      if (scaledAmount > this.capByExperiential(effectiveBalance)) {
        const refundInCents = amount;
        const effectiveBalanceInCents = effectiveBalance / SCALE_FACTOR;
        console.error(
          `Refund amount (${refundInCents} cents) exceeds effective balance (${effectiveBalanceInCents} cents) for org ${orgId}. Rejecting refund.`
        );
        return err(
          `Refund amount exceeds effective balance. Refund: ${refundInCents} cents, Available: ${effectiveBalanceInCents} cents`
        );
      }

      this.queueMovement("refund", scaledAmount, eventId);
      // Process the refund by adding a negative credit purchase
      this.ctx.storage.sql.exec(
        "INSERT INTO credit_purchases (id, created_at, credits, reference_id) VALUES (?, ?, ?, ?)",
        crypto.randomUUID(),
        Date.now(),
        -scaledAmount, // Negative amount for refund
        eventId
      );

      this.ctx.storage.sql.exec(
        "INSERT INTO processed_webhook_events (id, processed_at) VALUES (?, ?)",
        eventId,
        Date.now()
      );

      return ok(undefined);
    });
  }

  getTotalCreditsPurchased(): TotalCreditsPurchased {
    const result = this.ctx.storage.sql
      .exec<{
        totalCredits: number;
      }>(
        "SELECT COALESCE(SUM(credits), 0) as totalCredits FROM credit_purchases"
      )
      .one().totalCredits;
    return { totalCredits: result / SCALE_FACTOR };
  }

  getTotalDebits(orgId: string): { totalDebits: number; alertState: boolean } {
    return this.ctx.storage.transactionSync(() => {
      const debits = this.ctx.storage.sql
        .exec<{
          total: number;
        }>(
          "SELECT COALESCE(SUM(debits), 0) as total FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one().total;

      const alertState =
        this.ctx.storage.sql
          .exec<{
            state: string;
          }>("SELECT state FROM alert_state WHERE id = ?", ALERT_ID)
          .next()?.value?.state === ALERT_STATE_ON;

      return {
        totalDebits: debits / SCALE_FACTOR,
        alertState,
      } as { totalDebits: number; alertState: boolean };
    });
  }

  setAlertState(id: string, state: boolean): void {
    this.ctx.storage.sql.exec(
      "INSERT INTO alert_state (id, state, created_at) VALUES (?, ?, ?)",
      id,
      state ? ALERT_STATE_ON : ALERT_STATE_OFF,
      Date.now()
    );
  }

  getWalletState(orgId: string): WalletState {
    return this.ctx.storage.transactionSync(() => {
      const disallowList = this.ctx.storage.sql
        .exec<{
          helicone_request_id: string;
          provider: string;
          model: string;
        }>("SELECT helicone_request_id, provider, model FROM disallow_list")
        .toArray();

      const escrowSum = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(amount), 0) as total FROM escrows")
        .one().total;

      const debits = this.ctx.storage.sql
        .exec<{
          total: number;
        }>(
          "SELECT COALESCE(SUM(debits), 0) as total FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one().total;

      const totalCreditsPurchased = this.ctx.storage.sql
        .exec<{
          totalCreditsPurchased: number;
        }>(
          "SELECT COALESCE(SUM(credits), 0) as totalCreditsPurchased FROM credit_purchases"
        )
        .one().totalCreditsPurchased;

      const activeDisputesCount = this.ctx.storage.sql
        .exec<{
          count: number;
        }>(
          `SELECT COUNT(*) as count FROM disputes WHERE status IN (${UNRESOLVED_DISPUTE_STATUSES.map(() => "?").join(", ")})`,
          ...UNRESOLVED_DISPUTE_STATUSES
        )
        .one().count;

      const disputeStatus =
        activeDisputesCount > 0
          ? DisputeStatus.SUSPENDED
          : DisputeStatus.ACTIVE;
      const activeDisputes = this.ctx.storage.sql
        .exec<{
          id: string;
          charge_id: string;
          amount: number;
          currency: string;
          reason: string;
          status: Stripe.Dispute.Status;
          created_at: number;
          event_id: string;
        }>(
          `SELECT id, charge_id, amount, currency, reason, status, created_at, event_id FROM disputes WHERE status IN (${UNRESOLVED_DISPUTE_STATUSES.map(() => "?").join(", ")})`,
          ...UNRESOLVED_DISPUTE_STATUSES
        )
        .toArray()
        .map((dispute) => ({
          id: dispute.id,
          chargeId: dispute.charge_id,
          amount: dispute.amount / SCALE_FACTOR,
          currency: dispute.currency,
          reason: dispute.reason,
          status: dispute.status,
          createdAt: dispute.created_at,
          eventId: dispute.event_id,
        }));

      const balance = totalCreditsPurchased - debits;
      return {
        migration: this.getMigrationState(),
        balance: balance / SCALE_FACTOR,
        effectiveBalance: this.capByExperiential(balance - escrowSum) / SCALE_FACTOR,
        totalEscrow: escrowSum / SCALE_FACTOR,
        totalDebits: debits / SCALE_FACTOR,
        totalCredits: totalCreditsPurchased / SCALE_FACTOR,
        disallowList,
        disputeStatus,
        activeDisputes,
      } as WalletState;
    });
  }

  reserveCostInEscrow(
    orgId: string,
    requestId: string,
    amountToReserve: number,
    creditLine: {
      limit: number; // in cents
      enabled: boolean;
    }
  ): Result<{ escrowId: string }, { statusCode: number; message: string }> {
    const amountToReserveScaled = amountToReserve * SCALE_FACTOR;
    return this.ctx.storage.transactionSync(() => {
      // Check if wallet is suspended due to disputes
      const activeDisputesCount = this.ctx.storage.sql
        .exec<{
          count: number;
        }>(
          `SELECT COUNT(*) as count FROM disputes WHERE status IN (${UNRESOLVED_DISPUTE_STATUSES.map(() => "?").join(", ")})`,
          ...UNRESOLVED_DISPUTE_STATUSES
        )
        .one().count;

      if (activeDisputesCount > 0) {
        return err({
          statusCode: 403,
          message:
            "Wallet is suspended due to payment disputes. Please contact support.",
        } as { statusCode: number; message: string });
      }
      const totalCreditsPurchased = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(credits), 0) as total FROM credit_purchases")
        .one().total;

      const totalEscrow = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(amount), 0) as total FROM escrows")
        .one().total;

      const totalDebits = this.ctx.storage.sql
        .exec<{
          total: number;
        }>(
          "SELECT COALESCE(SUM(debits), 0) as total FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one().total;
      let availableBalance = totalCreditsPurchased - totalEscrow - totalDebits;

      if (creditLine.enabled) {
        availableBalance += creditLine.limit * SCALE_FACTOR;
      }
      // After the handoff Experiential's balance caps admissions, except for a
      // credit-line org whose handoff carried its debt (Helicone keeps honoring
      // the credit line; Experiential books every debit).
      if (!this.carriesDebt()) {
        availableBalance = this.capByExperiential(availableBalance);
      }

      if (availableBalance - amountToReserveScaled < MINIMUM_RESERVE) {
        const availableScaled = availableBalance / SCALE_FACTOR;
        const neededScaled = amountToReserve + MINIMUM_RESERVE / SCALE_FACTOR;
        return err({
          statusCode: 429,
          message: `Insufficient balance for escrow. Available: ${availableScaled} cents, needed: ${neededScaled} cents`,
        } as { statusCode: number; message: string });
      }

      // we don't want to re-use the official Helicone request id (at least, not by itself),
      // since we also support users specifying that id, which would allow them to circumvent
      // escrow if they re-supply old request ids.
      const escrowId = crypto.randomUUID();
      this.ctx.storage.sql.exec(
        "INSERT INTO escrows (id, amount, created_at, request_id) VALUES (?, ?, ?, ?)",
        escrowId,
        amountToReserveScaled,
        Date.now(),
        requestId
      );

      return ok({ escrowId });
    });
  }

  finalizeEscrow(
    orgId: string,
    escrowId: string,
    actualCost: number
  ): {
    clickhouseLastCheckedAt: number;
    remainingBalance: number;
    staleEscrowsCleared?: number;
  } {
    const actualCostScaled = actualCost * SCALE_FACTOR;
    if (actualCostScaled < 0) {
      throw new Error("actualCost cannot be negative");
    }

    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();

      // This does an upsert update and += the debits... it's confusing but I am writing a comment here so now you know, you're welcome and i love you.
      this.ctx.storage.sql.exec(
        `INSERT INTO aggregated_debits (org_id, debits, updated_at, ch_last_checked_at, ch_last_value)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(org_id) DO UPDATE
          SET debits = aggregated_debits.debits + excluded.debits, updated_at = ?`,
        orgId,
        actualCostScaled,
        now,
        now,
        0,
        now
      );
      this.ctx.storage.sql.exec("DELETE FROM escrows WHERE id = ?", escrowId);
      this.queueMovement("debit", actualCostScaled, escrowId);

      // Get clickhouse last checked timestamp
      const result = this.ctx.storage.sql
        .exec<{
          checked_at: number;
        }>(
          "SELECT ch_last_checked_at as checked_at FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one();

      // Calculate remaining balance (totalCredits - totalDebits - totalEscrow)
      const totalCreditsPurchased = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(credits), 0) as total FROM credit_purchases")
        .one().total;

      const totalDebits = this.ctx.storage.sql
        .exec<{
          total: number;
        }>(
          "SELECT COALESCE(SUM(debits), 0) as total FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one().total;

      const totalEscrow = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(amount), 0) as total FROM escrows")
        .one().total;

      const remainingBalance =
        this.capByExperiential(
          totalCreditsPurchased - totalDebits - totalEscrow
        ) / SCALE_FACTOR;

      // Probabilistic cleanup: 1% chance to clean stale escrows
      let staleEscrowsCleared: number | undefined;
      if (Math.random() < 0.01) {
        const oneHourAgo = Date.now() - 60 * 60 * 1000;
        // Count before delete
        const countBefore = this.ctx.storage.sql
          .exec<{ count: number }>(
            "SELECT COUNT(*) as count FROM escrows WHERE created_at < ?",
            oneHourAgo
          )
          .one().count;

        if (countBefore > 0) {
          this.ctx.storage.sql.exec(
            "DELETE FROM escrows WHERE created_at < ?",
            oneHourAgo
          );
          staleEscrowsCleared = countBefore;
        }
      }

      return {
        clickhouseLastCheckedAt: result.checked_at,
        remainingBalance,
        staleEscrowsCleared,
      };
    });
  }

  cancelEscrow(escrowId: string): void {
    this.ctx.storage.sql.exec("DELETE FROM escrows WHERE id = ?", escrowId);
  }

  /**
   * Directly debit the wallet without going through escrow.
   * Used as a fallback when escrow reservation fails but we've already
   * made the LLM request optimistically (based on cached balance).
   */
  directDebit(
    orgId: string,
    actualCost: number
  ): {
    clickhouseLastCheckedAt: number;
    remainingBalance: number;
  } {
    const actualCostScaled = actualCost * SCALE_FACTOR;
    if (actualCostScaled < 0) {
      throw new Error("actualCost cannot be negative");
    }

    return this.ctx.storage.transactionSync(() => {
      const now = Date.now();

      this.queueMovement("debit", actualCostScaled, "direct-debit");
      // Upsert to add the debit directly (same pattern as finalizeEscrow but without escrow deletion)
      this.ctx.storage.sql.exec(
        `INSERT INTO aggregated_debits (org_id, debits, updated_at, ch_last_checked_at, ch_last_value)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(org_id) DO UPDATE
          SET debits = aggregated_debits.debits + excluded.debits, updated_at = ?`,
        orgId,
        actualCostScaled,
        now,
        now,
        0,
        now
      );

      // Get clickhouse last checked timestamp
      const result = this.ctx.storage.sql
        .exec<{
          checked_at: number;
        }>(
          "SELECT ch_last_checked_at as checked_at FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one();

      // Calculate remaining balance (totalCredits - totalDebits - totalEscrow)
      const totalCreditsPurchased = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(credits), 0) as total FROM credit_purchases")
        .one().total;

      const totalDebits = this.ctx.storage.sql
        .exec<{
          total: number;
        }>(
          "SELECT COALESCE(SUM(debits), 0) as total FROM aggregated_debits WHERE org_id = ?",
          orgId
        )
        .one().total;

      const totalEscrow = this.ctx.storage.sql
        .exec<{
          total: number;
        }>("SELECT COALESCE(SUM(amount), 0) as total FROM escrows")
        .one().total;

      const remainingBalance =
        this.capByExperiential(
          totalCreditsPurchased - totalDebits - totalEscrow
        ) / SCALE_FACTOR;

      return {
        clickhouseLastCheckedAt: result.checked_at,
        remainingBalance,
      };
    });
  }

  updateClickhouseValues(orgId: string, clickhouseValue: number): void {
    const scaledValue = clickhouseValue * SCALE_FACTOR;
    const now = Date.now();
    this.ctx.storage.sql.exec(
      `UPDATE aggregated_debits 
       SET ch_last_checked_at = ?, ch_last_value = ?
       WHERE org_id = ?`,
      now,
      scaledValue,
      orgId
    );
  }

  getTableData(
    tableName: string,
    page: number,
    pageSize: number
  ): { data: any[]; total: number } {
    return this.ctx.storage.transactionSync(() => {
      const offset = page * pageSize;

      // Use hardcoded queries to prevent SQL injection
      switch (tableName) {
        case "processed_webhook_events": {
          const webhookCountResult = this.ctx.storage.sql
            .exec<{
              count: number;
            }>("SELECT COUNT(*) as count FROM processed_webhook_events")
            .one();
          const webhookRows = this.ctx.storage.sql
            .exec(
              "SELECT * FROM processed_webhook_events LIMIT ? OFFSET ?",
              pageSize,
              offset
            )
            .toArray();
          return { data: webhookRows, total: webhookCountResult.count };
        }

        case "disallow_list": {
          const disallowCountResult = this.ctx.storage.sql
            .exec<{
              count: number;
            }>("SELECT COUNT(*) as count FROM disallow_list")
            .one();
          const disallowRows = this.ctx.storage.sql
            .exec(
              "SELECT * FROM disallow_list LIMIT ? OFFSET ?",
              pageSize,
              offset
            )
            .toArray();
          return { data: disallowRows, total: disallowCountResult.count };
        }
        case "escrows": {
          const escrowCountResult = this.ctx.storage.sql
            .exec<{ count: number }>("SELECT COUNT(*) as count FROM escrows")
            .one();
          const escrowRows = this.ctx.storage.sql
            .exec("SELECT * FROM escrows LIMIT ? OFFSET ?", pageSize, offset)
            .toArray();
          return { data: escrowRows, total: escrowCountResult.count };
        }

        case "credit_purchases": {
          const creditCountResult = this.ctx.storage.sql
            .exec<{
              count: number;
            }>("SELECT COUNT(*) as count FROM credit_purchases")
            .one();
          const creditRows = this.ctx.storage.sql
            .exec(
              "SELECT * FROM credit_purchases LIMIT ? OFFSET ?",
              pageSize,
              offset
            )
            .toArray();
          return { data: creditRows, total: creditCountResult.count };
        }

        case "aggregated_debits": {
          const debitCountResult = this.ctx.storage.sql
            .exec<{
              count: number;
            }>("SELECT COUNT(*) as count FROM aggregated_debits")
            .one();
          const debitRows = this.ctx.storage.sql
            .exec(
              "SELECT * FROM aggregated_debits LIMIT ? OFFSET ?",
              pageSize,
              offset
            )
            .toArray();
          return { data: debitRows, total: debitCountResult.count };
        }

        case "alert_state": {
          const alertCountResult = this.ctx.storage.sql
            .exec<{
              count: number;
            }>("SELECT COUNT(*) as count FROM alert_state")
            .one();
          const alertRows = this.ctx.storage.sql
            .exec(
              "SELECT * FROM alert_state LIMIT ? OFFSET ?",
              pageSize,
              offset
            )
            .toArray();
          return { data: alertRows, total: alertCountResult.count };
        }

        case "disputes": {
          const disputeCountResult = this.ctx.storage.sql
            .exec<{ count: number }>("SELECT COUNT(*) as count FROM disputes")
            .one();
          const disputeRows = this.ctx.storage.sql
            .exec("SELECT * FROM disputes LIMIT ? OFFSET ?", pageSize, offset)
            .toArray();
          return { data: disputeRows, total: disputeCountResult.count };
        }

        default:
          throw new Error(`Invalid table name: ${tableName}`);
      }
    });
  }

  addDispute(
    disputeId: string,
    chargeId: string,
    amount: number,
    currency: string,
    reason: string,
    status: string,
    eventId: string
  ): Result<void, string> {
    const scaledAmount = amount * SCALE_FACTOR;

    return this.ctx.storage.transactionSync(() => {
      try {
        // Check if dispute already exists
        const existingDispute = this.ctx.storage.sql
          .exec<{
            count: number;
          }>("SELECT COUNT(*) as count FROM disputes WHERE id = ?", disputeId)
          .one();

        if (existingDispute.count > 0) {
          return err(`Dispute ${disputeId} already exists`);
        }

        // After the handoff the disputed amount is held back on Experiential too.
        this.holdDispute(disputeId, scaledAmount);
        // Insert the dispute
        this.ctx.storage.sql.exec(
          "INSERT INTO disputes (id, charge_id, amount, currency, reason, status, created_at, event_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
          disputeId,
          chargeId,
          scaledAmount,
          currency,
          reason,
          status,
          Date.now(),
          eventId
        );

        return ok(undefined);
      } catch (error) {
        return err(`Failed to add dispute: ${error}`);
      }
    });
  }

  updateDispute(
    disputeId: string,
    status: string,
    eventId: string
  ): Result<void, string> {
    return this.ctx.storage.transactionSync(() => {
      try {
        // Check if dispute exists
        const existingDispute = this.ctx.storage.sql
          .exec<{
            count: number;
          }>("SELECT COUNT(*) as count FROM disputes WHERE id = ?", disputeId)
          .one();

        if (existingDispute.count === 0) {
          return err(`Dispute ${disputeId} not found`);
        }

        // A dispute that ends without the money leaving (won, an inquiry
        // closed with no chargeback, or the charge refunded, which the refund
        // event books on its own) releases its hold on Experiential, once.
        if (DISPUTE_RELEASE_STATUSES.includes(status)) {
          this.releaseDisputeHold(disputeId);
        }

        // Update the dispute status
        this.ctx.storage.sql.exec(
          "UPDATE disputes SET status = ?, event_id = ? WHERE id = ?",
          status,
          eventId,
          disputeId
        );

        return ok(undefined);
      } catch (error) {
        return err(`Failed to update dispute: ${error}`);
      }
    });
  }

  // One alarm serves two jobs on their own clocks: forwarding (every few
  // seconds while movements wait, every REFRESH_INTERVAL_MS after the handoff
  // to re-read Experiential's balance) and the auto top-off check, due five
  // minutes after it was asked for (TOPOFF_DUE_KEY). Neither waits on the other.
  private async scheduleAlarmAt(at: number): Promise<void> {
    const current = await this.ctx.storage.getAlarm();
    if (current === null || current > at) {
      this.alarmAt = at;
      await this.ctx.storage.setAlarm(at);
    }
  }

  async checkAndScheduleAutoTopoffAlarm(orgId: string): Promise<void> {
    await this.ctx.storage.put("org_id", orgId);
    if (this.getMigrationState().pendingMovements > 0) {
      await this.scheduleAlarmAt(Date.now() + FORWARD_INTERVAL_MS);
    }
    if ((await this.ctx.storage.get<number>(TOPOFF_DUE_KEY)) !== undefined) {
      return;
    }

    try {
      const autoTopoffManager = new AutoTopoffManager(this.env);

      const walletState = this.getWalletState(orgId);
      const effectiveBalanceCents = walletState.effectiveBalance;

      if (
        await autoTopoffManager.shouldTriggerTopoff(
          orgId,
          effectiveBalanceCents
        )
      ) {
        const due = Date.now() + MS_BETWEEN_ALARMS; // 5 minutes from now
        await this.ctx.storage.put(TOPOFF_DUE_KEY, due);
        await this.scheduleAlarmAt(due);
      }
    } catch (error) {
      console.error(
        `Error checking/scheduling auto topoff alarm for org ${orgId}:`,
        error
      );
    }
  }

  // Send the queued movements to Experiential (one signed batch), in order,
  // or just re-read its balance when nothing waits. A movement Experiential
  // refuses for good becomes a dead letter (logged, counted in the state) and
  // the rest keep flowing. Returns true when nothing is left to send.
  async forwardMovements(orgId: string): Promise<boolean> {
    // While an undo is in progress nothing else leaves: the closing must be
    // booked on exactly what was booked before it (movements queued since
    // stay here and are counted into this wallet when the undo finishes).
    if (this.undoInProgress()) {
      return true;
    }
    const batch = this.nextForwardBatch(FORWARD_BATCH);
    const result = await forwardToExperiential(
      forwarderEnv(this.env),
      orgId,
      batch.map((m) => ({
        id: m.movement_id,
        kind: m.kind,
        units: m.units,
        occurredAtMs: m.occurred_at,
        carryDebt: m.kind === "opening" ? this.carriesDebt() : undefined,
      }))
    );
    for (const rejected of result.rejected) {
      console.error(
        `wallet_movement_dead_letter org=${orgId} movement=${rejected.id} reason=${rejected.reason}`
      );
    }
    this.recordForwardResult(
      result.appliedIds,
      result.availableNano === null ? null : result.availableNano * NANO_TO_UNITS,
      result.error,
      result.rejected.map((r) => r.id)
    );
    return this.getMigrationState().pendingMovements === 0;
  }

  async alarm(): Promise<void> {
    this.alarmAt = null;
    const orgId = await this.ctx.storage.get<string>("org_id");
    const now = Date.now();
    if (orgId && this.isHandedOff()) {
      let drained = false;
      try {
        drained = await this.forwardMovements(orgId);
      } catch (error) {
        console.error(`Forwarding wallet movements failed for ${orgId}:`, error);
      }
      await this.scheduleAlarmAt(
        now + (drained ? REFRESH_INTERVAL_MS : FORWARD_INTERVAL_MS)
      );
    }
    const topoffDue = await this.ctx.storage.get<number>(TOPOFF_DUE_KEY);
    // An alarm a build before this one scheduled carries no due key: it was a
    // top-off alarm, so it still runs the check.
    const legacyTopoff = topoffDue === undefined && !this.isHandedOff();
    if (!orgId || (topoffDue === undefined && !legacyTopoff)) {
      return;
    }
    if (topoffDue !== undefined && topoffDue > now) {
      await this.scheduleAlarmAt(topoffDue);
      return;
    }
    if (this.topoffBlockedByPendingPurchase()) {
      // An earlier purchase (a top-off included) has not reached Experiential
      // yet: its money already counts here, so wait instead of charging again.
      console.warn(`auto_topoff_waits_for_forwarding org=${orgId}`);
      const later = now + MS_BETWEEN_ALARMS;
      await this.ctx.storage.put(TOPOFF_DUE_KEY, later);
      await this.scheduleAlarmAt(later);
      return;
    }
    await this.ctx.storage.delete(TOPOFF_DUE_KEY);
    try {
      const autoTopoffManager = new AutoTopoffManager(this.env);

      const walletState = this.getWalletState(orgId);
      const effectiveBalanceCents = walletState.effectiveBalance;

      // double check before initiating topoff
      if (
        await autoTopoffManager.shouldTriggerTopoff(
          orgId,
          effectiveBalanceCents
        )
      ) {
        await autoTopoffManager.initiateTopoff(orgId);
      }
    } catch (error) {
      console.error(`Unexpected error in auto topoff alarm handler:`, error);
    }
  }
}
