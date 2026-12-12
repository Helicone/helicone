/**
 * A moved wallet's money on Experiential's balance ledger.
 *
 * After a wallet's move (Wallet.handoffToExperiential) the spend check,
 * settlement and the top-off decision for that organization run on
 * Experiential's ledger through `POST /api/helicone/wallet` (signed like the
 * movements: HMAC-SHA256 hex under EXPERIENTIAL_BILLING_KEY over
 * `helicone-wallet.v1\n<org uuid, lower case>\n<expires>\n<sha256 hex of the body>`;
 * Experiential's side is explabs/helicone/billing_links.py `wallet_signature`,
 * one golden vector pins both). The Durable Object holds nothing.
 *
 * The hot path stays local: each isolate keeps one LEASE per organization, a
 * real hold on Experiential's ledger, and admits a request when the lease has
 * its worst case left, with no network call. A lease is drawn on for
 * LEASE_DRAW_MS, then retired and closed once its requests have posted their
 * lines; a new one is opened ahead of need. When no lease covers a request,
 * one round trip opens a lease that does (or answers insufficient, exactly
 * as the wallet's escrow did). Each finished request's actual cost is posted
 * as a LINE, keyed by its request id and start time, after the response
 * (ctx.waitUntil): Experiential applies a line once, out of its lease first.
 */
import { createHash, createHmac } from "crypto";
import { forwarderEnv, ForwarderEnv } from "./walletForwarder";

export const WALLET_PATH = "/api/helicone/wallet";
const LABEL = "helicone-wallet.v1";
const SIGNED_SECONDS = 120;
const TIMEOUT_MS = 5_000;
// How long an isolate draws on one lease (Experiential's sweep releases a
// lease nobody closed after this plus a 30-minute grace).
export const LEASE_DRAW_MS = 55_000;
// A lease asks for this many worst cases of the request in hand (or twice
// the organization's requests in flight in this isolate, when more), so the
// next requests of a busy isolate are admitted locally.
export const LEASE_WORST_CASES = 8;
// Refill in the background once a lease has less than this share left.
const REFILL_SHARE = 0.5;
export const WALLET_HOME_KEY = (orgId: string) => `wallet_home:${orgId}`;
export const HOME_EXPERIENTIAL = "experiential";
const HOME_TTL_MS = 30_000;
const TOPOFF_CHECK_MS = 60_000;
// Wallet units per nano-USD: units are cents x 10^10, nano-USD are dollars x 10^9.
export const UNITS_PER_NANO = 1000;
export const NANO_PER_CENT = 10_000_000;

export const ESCROW_PREFIX = "xl:";

export function walletSignature(
  key: string,
  orgId: string,
  expires: number,
  body: string
): string {
  const digest = createHash("sha256").update(body, "utf8").digest("hex");
  return createHmac("sha256", key)
    .update(`${LABEL}\n${orgId.toLowerCase()}\n${expires}\n${digest}`)
    .digest("hex");
}

export interface WalletAnswer {
  status: string;
  lease_id?: string | null;
  granted_nano?: number | null;
  balance_nano?: number | null;
  available_nano?: number | null;
  deny_reason?: string | null;
  lines?: Array<{ request_id: string; applied: boolean; uncovered_nano: number }>;
  claimed?: boolean | null;
}

export type WalletCall = (
  orgId: string,
  op: Record<string, unknown>
) => Promise<WalletAnswer>;

/** One signed call; throws on a transport failure or a non-200 answer. */
export function walletCaller(
  env: ForwarderEnv,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now
): WalletCall {
  return async (orgId, op) => {
    const base = env.EXPERIENTIAL_BILLING_BASE_URL ?? "";
    const key = env.EXPERIENTIAL_BILLING_KEY ?? "";
    if (!base.startsWith("https://") || Buffer.byteLength(key, "utf8") < 32) {
      throw new Error("Experiential billing is not configured on this worker");
    }
    const body = JSON.stringify(op);
    const expires = Math.floor(now() / 1000) + SIGNED_SECONDS;
    const params = new URLSearchParams({
      org: orgId.toLowerCase(),
      expires: String(expires),
      signature: walletSignature(key, orgId, expires, body),
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetchImpl(
        `${base.replace(/\/+$/, "")}${WALLET_PATH}?${params.toString()}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body,
          signal: controller.signal,
        }
      );
      if (!response.ok) {
        throw new Error(`Experiential wallet answered ${response.status}`);
      }
      return (await response.json()) as WalletAnswer;
    } finally {
      clearTimeout(timeout);
    }
  };
}

interface Lease {
  id: string;
  remainingNano: number;
  openedAt: number;
  inflight: number;
  retired: boolean;
  closed: boolean;
}

export interface Reservation {
  escrowId: string;
  orgId: string;
  leaseId: string;
  heldNano: number;
}

export type ReserveOutcome =
  | { kind: "reserved"; reservation: Reservation }
  | { kind: "not_here" }
  | { kind: "refused"; statusCode: number; message: string };

/**
 * One isolate's leases and reservations (module-level: shared by every
 * request this isolate serves).
 */
export class LeasePool {
  private leases = new Map<string, Lease[]>();
  private reservations = new Map<string, Reservation>();
  private opening = new Map<string, Promise<Lease | ReserveOutcome>>();

  constructor(
    private readonly call: WalletCall,
    private readonly now: () => number = Date.now
  ) {}

  private live(orgId: string): Lease | undefined {
    const now = this.now();
    for (const lease of this.leases.get(orgId) ?? []) {
      if (!lease.retired && now - lease.openedAt > LEASE_DRAW_MS) {
        lease.retired = true;
      }
    }
    return (this.leases.get(orgId) ?? []).find((l) => !l.retired);
  }

  private take(orgId: string, lease: Lease, worstNano: number): Reservation {
    lease.remainingNano -= worstNano;
    lease.inflight += 1;
    const reservation: Reservation = {
      escrowId: `${ESCROW_PREFIX}${crypto.randomUUID()}`,
      orgId,
      leaseId: lease.id,
      heldNano: worstNano,
    };
    this.reservations.set(reservation.escrowId, reservation);
    return reservation;
  }

  private async open(
    orgId: string,
    wantNano: number,
    minNano: number
  ): Promise<Lease | ReserveOutcome> {
    const id = crypto.randomUUID();
    const answer = await this.call(orgId, {
      op: "lease",
      lease_id: id,
      want_nano: Math.max(wantNano, minNano),
      min_nano: minNano,
    });
    switch (answer.status) {
      case "granted": {
        const lease: Lease = {
          id,
          remainingNano: answer.granted_nano ?? 0,
          openedAt: this.now(),
          inflight: 0,
          retired: false,
          closed: false,
        };
        // A newer lease takes over: the older ones drain and close. One with
        // nothing in flight closes now, or its money would stay held until
        // Experiential's sweep (a refill under load retires leases often).
        const older = this.leases.get(orgId) ?? [];
        this.leases.set(orgId, [...older, lease]);
        for (const old of older) {
          old.retired = true;
          void this.closeIfDone(orgId, old).catch((error) =>
            console.warn(`wallet lease close failed for ${orgId}:`, error)
          );
        }
        return lease;
      }
      case "not_here":
        return { kind: "not_here" };
      case "denied":
        return {
          kind: "refused",
          statusCode: 403,
          message: `Wallet is not allowed to spend (${answer.deny_reason ?? "denied"}). Please contact support.`,
        };
      default: {
        const available = (answer.available_nano ?? 0) / NANO_PER_CENT;
        const needed = minNano / NANO_PER_CENT;
        return {
          kind: "refused",
          statusCode: 429,
          message: `Insufficient balance for escrow. Available: ${available} cents, needed: ${needed} cents`,
        };
      }
    }
  }

  // What a lease asks for: enough for the organization's demand in this isolate.
  private wantFor(orgId: string, worstNano: number): number {
    let inflight = 0;
    for (const lease of this.leases.get(orgId) ?? []) {
      inflight += lease.inflight;
    }
    return worstNano * Math.max(LEASE_WORST_CASES, 2 * (inflight + 1));
  }

  /** Admit a request against its worst case, locally when a lease covers it. */
  async reserve(orgId: string, worstNano: number): Promise<ReserveOutcome> {
    const lease = this.live(orgId);
    if (lease && lease.remainingNano >= worstNano) {
      const reservation = this.take(orgId, lease, worstNano);
      if (lease.remainingNano < this.wantFor(orgId, worstNano) * REFILL_SHARE) {
        void this.refill(orgId, worstNano);
      }
      return { kind: "reserved", reservation };
    }
    const opened = await this.openOnce(orgId, worstNano);
    if ("kind" in opened) {
      return opened;
    }
    if (opened.remainingNano < worstNano) {
      // Another request of this isolate drew the lease first: one more round trip.
      const again = await this.open(orgId, this.wantFor(orgId, worstNano), worstNano);
      if ("kind" in again) {
        return again;
      }
      return { kind: "reserved", reservation: this.take(orgId, again, worstNano) };
    }
    return { kind: "reserved", reservation: this.take(orgId, opened, worstNano) };
  }

  // Concurrent misses of one organization share one lease request.
  private openOnce(orgId: string, worstNano: number): Promise<Lease | ReserveOutcome> {
    const pending = this.opening.get(orgId);
    if (pending) {
      return pending;
    }
    const started = this.open(orgId, this.wantFor(orgId, worstNano), worstNano).finally(() =>
      this.opening.delete(orgId)
    );
    this.opening.set(orgId, started);
    return started;
  }

  private async refill(orgId: string, worstNano: number): Promise<void> {
    try {
      await this.openOnce(orgId, worstNano);
    } catch (error) {
      console.warn(`wallet lease refill failed for ${orgId}:`, error);
    }
  }

  isOurs(escrowId: string): boolean {
    return escrowId.startsWith(ESCROW_PREFIX);
  }

  /**
   * Post a finished request's actual cost (await inside ctx.waitUntil), then
   * close its lease if it is retired and idle. Returns the balance after, in
   * nano-USD, or null.
   */
  async finish(
    escrowId: string,
    requestId: string,
    requestedMs: number,
    costNano: number
  ): Promise<number | null> {
    const reservation = this.reservations.get(escrowId);
    if (!reservation) {
      return null;
    }
    this.reservations.delete(escrowId);
    const lease = this.findLease(reservation);
    const answer = await this.call(reservation.orgId, {
      op: "lines",
      lines: [
        {
          request_id: requestId,
          requested_ms: Math.floor(requestedMs),
          cost_nano: Math.max(0, Math.round(costNano)),
          lease_id: reservation.leaseId,
        },
      ],
    });
    if (lease) {
      lease.remainingNano += reservation.heldNano - Math.max(0, Math.round(costNano));
      lease.inflight -= 1;
      await this.closeIfDone(reservation.orgId, lease);
    }
    return answer.balance_nano ?? null;
  }

  /** A request that never ran gives its worst case back to its lease. */
  async cancel(escrowId: string): Promise<void> {
    const reservation = this.reservations.get(escrowId);
    if (!reservation) {
      return;
    }
    this.reservations.delete(escrowId);
    const lease = this.findLease(reservation);
    if (lease) {
      lease.remainingNano += reservation.heldNano;
      lease.inflight -= 1;
      await this.closeIfDone(reservation.orgId, lease);
    }
  }

  private findLease(reservation: Reservation): Lease | undefined {
    return (this.leases.get(reservation.orgId) ?? []).find(
      (l) => l.id === reservation.leaseId
    );
  }

  private async closeIfDone(orgId: string, lease: Lease): Promise<void> {
    if (!lease.retired && this.now() - lease.openedAt > LEASE_DRAW_MS) {
      lease.retired = true;
    }
    if (!lease.retired || lease.inflight > 0 || lease.closed) {
      return;
    }
    lease.closed = true;
    this.leases.set(
      orgId,
      (this.leases.get(orgId) ?? []).filter((l) => l !== lease)
    );
    await this.call(orgId, { op: "close", lease_id: lease.id });
  }

  /** Close every retired, idle lease (called after a response, off the hot path). */
  async closeRetired(): Promise<void> {
    const work: Promise<void>[] = [];
    for (const [orgId, leases] of this.leases) {
      for (const lease of leases) {
        work.push(this.closeIfDone(orgId, lease));
      }
    }
    await Promise.allSettled(work);
  }

  /** Test hook: what an organization's leases hold right now. */
  leaseState(orgId: string): Array<{ remainingNano: number; inflight: number; retired: boolean }> {
    return (this.leases.get(orgId) ?? []).map((l) => ({
      remainingNano: l.remainingNano,
      inflight: l.inflight,
      retired: l.retired,
    }));
  }
}

let pool: LeasePool | null = null;

/** This isolate's pool over the worker's billing secrets. */
export function leasePool(env: object): LeasePool {
  if (pool === null) {
    pool = new LeasePool(walletCaller(forwarderEnv(env)));
  }
  return pool;
}

const homes = new Map<string, { experiential: boolean; at: number }>();

/**
 * Whether the organization's wallet lives on Experiential's ledger: the
 * WALLET_KV home key, cached in the isolate for HOME_TTL_MS. A wallet that
 * moved while the cache said otherwise answers wallet_moved from its Durable
 * Object, and the caller switches (see `markHome`).
 */
export async function walletOnExperiential(
  kv: KVNamespace,
  orgId: string,
  now: number = Date.now()
): Promise<boolean> {
  const hit = homes.get(orgId);
  if (hit && now - hit.at < HOME_TTL_MS) {
    return hit.experiential;
  }
  const value = await kv.get(WALLET_HOME_KEY(orgId), { cacheTtl: 60 });
  const experiential = value === HOME_EXPERIENTIAL;
  homes.set(orgId, { experiential, at: now });
  return experiential;
}

export function markHome(orgId: string, experiential: boolean, now: number = Date.now()): void {
  homes.set(orgId, { experiential, at: now });
}

const topoffChecked = new Map<string, number>();

/** At most one top-off check per organization per minute in this isolate. */
export function topoffCheckDue(orgId: string, now: number = Date.now()): boolean {
  const last = topoffChecked.get(orgId);
  if (last !== undefined && now - last < TOPOFF_CHECK_MS) {
    return false;
  }
  topoffChecked.set(orgId, now);
  return true;
}
