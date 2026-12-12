/**
 * The Stripe meter cutover as runtime windows, shared with Experiential.
 *
 * A window [startsAt, stopsAt) is creation time Experiential's meter bills;
 * jawn meters every request created outside every window. The windows live in
 * Experiential's Postgres and are read here every REFRESH_MS through
 * `GET /api/helicone/billing/meter-windows`, signed with HMAC-SHA256 (hex)
 * under EXPERIENTIAL_BILLING_KEY over `helicone-meter-windows.v1\n<expires>`
 * (Experiential's side: explabs/helicone/billing_links.py
 * `meter_windows_signature`; both pin one golden vector). So setting the
 * cutover, rolling it back and redoing it change NO environment and restart
 * no jawn process: a restart of Helicone's SQS consumer drops the webhooks
 * and PostHog events it has in flight.
 *
 * Exact by creation time: Experiential refuses any boundary less than 60 s
 * ahead (twice REFRESH_MS), so every pod knows a boundary before the first
 * request created past it exists. A pod that has not read the windows yet,
 * or not for STALE_MS, meters EVERY request: Experiential may bill some of
 * them too, with the identical event id, which Stripe deduplicates, so a pod
 * that does not know the windows can overlap but never leave a gap. (A
 * starting pod does NOT trust STRIPE_METER_CUTOVER_AT where it can read the
 * windows: after a rollback the environment still names the old T, and
 * trusting it would skip requests created after the stop.) Without
 * EXPERIENTIAL_BILLING_BASE_URL and _KEY nothing is read and
 * STRIPE_METER_CUTOVER_AT, if set, is the one window (never set on the EU
 * jawn).
 */
import { createHmac } from "crypto";

export const METER_WINDOWS_PATH = "/api/helicone/billing/meter-windows";
const LABEL = "helicone-meter-windows.v1";
const SIGNED_SECONDS = 120;
const TIMEOUT_MS = 5000;
export const REFRESH_MS = 30_000;
export const STALE_MS = 120_000;

export interface MeterWindow {
  startsAt: Date;
  stopsAt: Date | null;
}

/**
 * Whether jawn meters a request created at this instant. `null` windows (not
 * read for too long) meter everything; an empty list (no cutover) too.
 */
export function jawnMetersRequest(
  requestCreatedAt: Date,
  windows: MeterWindow[] | null
): boolean {
  if (windows === null) {
    return true;
  }
  const at = requestCreatedAt.getTime();
  return !windows.some(
    (w) => at >= w.startsAt.getTime() && (w.stopsAt === null || at < w.stopsAt.getTime())
  );
}

function parseInstant(value: string, name: string): Date {
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new Error(`${name} must carry a time zone`);
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    throw new Error(`${name} is not a time: ${value}`);
  }
  return at;
}

/** The windows before the first read: one opening at STRIPE_METER_CUTOVER_AT, or none. */
export function windowsFromEnv(env: NodeJS.ProcessEnv = process.env): MeterWindow[] {
  const value = env.STRIPE_METER_CUTOVER_AT?.trim();
  if (!value) {
    return [];
  }
  return [{ startsAt: parseInstant(value, "STRIPE_METER_CUTOVER_AT"), stopsAt: null }];
}

export function meterWindowsSignature(key: string, expires: number): string {
  return createHmac("sha256", key).update(`${LABEL}\n${expires}`).digest("hex");
}

/** Experiential's answer, validated. */
export function parseWindows(body: unknown): MeterWindow[] {
  const windows = (body as { windows?: unknown })?.windows;
  if (!Array.isArray(windows)) {
    throw new Error("meter windows answer has no windows");
  }
  return windows.map((w: { starts_at?: unknown; stops_at?: unknown }) => {
    if (typeof w.starts_at !== "string") {
      throw new Error("a meter window has no start");
    }
    return {
      startsAt: parseInstant(w.starts_at, "starts_at"),
      stopsAt:
        w.stops_at === null || w.stops_at === undefined
          ? null
          : parseInstant(String(w.stops_at), "stops_at"),
    };
  });
}

export type WindowsFetch = () => Promise<MeterWindow[]>;

/** A signed read of Experiential's windows, or null where this jawn is not configured. */
export function experientialWindowsFetch(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now
): WindowsFetch | null {
  const base = env.EXPERIENTIAL_BILLING_BASE_URL ?? "";
  const key = env.EXPERIENTIAL_BILLING_KEY ?? "";
  if (!base.startsWith("https://") || Buffer.byteLength(key, "utf8") < 32) {
    return null;
  }
  return async () => {
    const expires = Math.floor(now() / 1000) + SIGNED_SECONDS;
    const params = new URLSearchParams({
      expires: String(expires),
      signature: meterWindowsSignature(key, expires),
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetchImpl(
        `${base.replace(/\/+$/, "")}${METER_WINDOWS_PATH}?${params.toString()}`,
        { signal: controller.signal }
      );
      if (!response.ok) {
        throw new Error(`Experiential answered ${response.status}`);
      }
      return parseWindows(await response.json());
    } finally {
      clearTimeout(timeout);
    }
  };
}

/** The windows this process meters by, refreshed in the background. */
export class MeterWindowsSetting {
  private windows: MeterWindow[];
  private lastRead: number;
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly fetchWindows: WindowsFetch | null,
    initial: MeterWindow[],
    private readonly now: () => number = Date.now
  ) {
    this.windows = initial;
    // Not read yet: where the windows can be read, nothing is known until then.
    this.lastRead = Number.NEGATIVE_INFINITY;
  }

  /**
   * The windows, or null (meter everything) where they can be read but have
   * not been yet, or not for STALE_MS.
   */
  current(): MeterWindow[] | null {
    if (this.fetchWindows !== null && this.now() - this.lastRead > STALE_MS) {
      return null;
    }
    return this.windows;
  }

  async refresh(): Promise<void> {
    if (this.fetchWindows === null) {
      return;
    }
    try {
      this.windows = await this.fetchWindows();
      this.lastRead = this.now();
    } catch (error) {
      console.error(`stripe_meter_windows_read_failed: ${error}`);
    }
  }

  start(): void {
    if (this.fetchWindows === null || this.timer !== null) {
      return;
    }
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

let setting: MeterWindowsSetting | null = null;

/** This process's windows (started on first use). */
export function meterWindows(): MeterWindow[] | null {
  if (setting === null) {
    setting = new MeterWindowsSetting(experientialWindowsFetch(), windowsFromEnv());
    setting.start();
  }
  return setting.current();
}
