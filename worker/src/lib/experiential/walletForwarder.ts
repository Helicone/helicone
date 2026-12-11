/**
 * Forward a handed-off wallet's money movements to Experiential's credit ledger.
 *
 * After its handoff (Wallet.handoffToExperiential) a prepaid wallet keeps
 * serving with no interruption and sends every movement, in order, to
 * Experiential's `POST /api/helicone/billing/movements`, which books each one
 * exactly once (idempotent on its movement id) and answers what it booked and
 * the organization's spendable balance after it. The request is signed with
 * HMAC-SHA256 (hex) under the key shared with Experiential
 * (EXPERIENTIAL_BILLING_KEY, at least 32 bytes) over
 * `helicone-billing-movements.v1\n<org uuid, lower case>\n<expires>\n<sha256 hex of the body>`
 * and expires within two minutes. Experiential's side is
 * explabs/helicone/billing_links.py (`movements_signature`); both pin one
 * golden vector. Amounts travel as decimal strings in wallet units (cents x
 * 10^10), never as floats Experiential would have to round.
 */
import { createHash, createHmac } from "crypto";

export const MOVEMENTS_PATH = "/api/helicone/billing/movements";
const LABEL = "helicone-billing-movements.v1";
const SIGNED_SECONDS = 120;
const TIMEOUT_MS = 10_000;

export interface ForwardMovement {
  id: string;
  kind: string;
  units: number;
  occurredAtMs: number;
  carryDebt?: boolean;
}

export interface ForwardResult {
  appliedIds: string[];
  // What each booked movement booked, in nano-USD (a closing: what the wallet takes back).
  appliedAmountsNano: Record<string, number>;
  // Refused for good by Experiential (a dead letter); the queue moves past them.
  rejected: Array<{ id: string; reason: string }>;
  availableNano: number | null;
  error: string | null;
}

export interface ForwarderEnv {
  EXPERIENTIAL_BILLING_BASE_URL?: string;
  EXPERIENTIAL_BILLING_KEY?: string;
}

// The two worker secrets, read by name from the worker env (set with
// `wrangler secret put`; unset means the wallet keeps its queue and retries).
export function forwarderEnv(env: object): ForwarderEnv {
  const read = (name: string): string | undefined => {
    const value: unknown = Reflect.get(env, name);
    return typeof value === "string" ? value : undefined;
  };
  return {
    EXPERIENTIAL_BILLING_BASE_URL: read("EXPERIENTIAL_BILLING_BASE_URL"),
    EXPERIENTIAL_BILLING_KEY: read("EXPERIENTIAL_BILLING_KEY"),
  };
}

export function movementsSignature(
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

// Wallet units are float scaled cents; send the shortest decimal that is
// exactly the double JavaScript holds (Experiential parses it as a Decimal,
// exponent form included).
export function unitsString(units: number): string {
  if (!Number.isFinite(units)) {
    throw new Error("wallet units must be finite");
  }
  return String(units);
}

export function movementsBody(movements: ForwardMovement[]): string {
  return JSON.stringify({
    movements: movements.map((m) => ({
      id: m.id,
      kind: m.kind,
      units: unitsString(m.units),
      occurred_at_ms: Math.floor(m.occurredAtMs),
      ...(m.kind === "opening" ? { carry_debt: m.carryDebt === true } : {}),
    })),
  });
}

export async function forwardToExperiential(
  env: ForwarderEnv,
  orgId: string,
  movements: ForwardMovement[],
  fetchImpl: typeof fetch = fetch,
  now: Date = new Date()
): Promise<ForwardResult> {
  const base = env.EXPERIENTIAL_BILLING_BASE_URL ?? "";
  const key = env.EXPERIENTIAL_BILLING_KEY ?? "";
  if (!base.startsWith("https://") || Buffer.byteLength(key, "utf8") < 32) {
    return {
      appliedIds: [],
      appliedAmountsNano: {},
      rejected: [],
      availableNano: null,
      error: "Experiential billing is not configured on this worker",
    };
  }
  const body = movementsBody(movements);
  const expires = Math.floor(now.getTime() / 1000) + SIGNED_SECONDS;
  const params = new URLSearchParams({
    org: orgId.toLowerCase(),
    expires: String(expires),
    signature: movementsSignature(key, orgId, expires, body),
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const response = await fetchImpl(
      `${base.replace(/\/+$/, "")}${MOVEMENTS_PATH}?${params.toString()}`,
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body,
        signal: controller.signal,
      }
    );
    if (!response.ok) {
      return {
        appliedIds: [],
        appliedAmountsNano: {},
        rejected: [],
        availableNano: null,
        error: `Experiential answered ${response.status}`,
      };
    }
    const answer = (await response.json()) as {
      applied?: Array<{ id?: unknown; amount_nano?: unknown }>;
      rejected?: Array<{ id?: unknown; reason?: unknown }>;
      stopped_at?: unknown;
      stop_reason?: unknown;
      available_nano?: unknown;
    };
    const appliedIds = (answer.applied ?? [])
      .map((a) => a.id)
      .filter((id): id is string => typeof id === "string");
    const available =
      typeof answer.available_nano === "number" &&
      Number.isSafeInteger(answer.available_nano)
        ? answer.available_nano
        : null;
    const stopped =
      typeof answer.stopped_at === "string"
        ? `stopped at ${answer.stopped_at} (${String(answer.stop_reason ?? "refused")})`
        : null;
    const rejected = (answer.rejected ?? [])
      .filter((r): r is { id: string; reason?: unknown } => typeof r.id === "string")
      .map((r) => ({ id: r.id, reason: String(r.reason ?? "refused") }));
    const appliedAmountsNano: Record<string, number> = {};
    for (const a of answer.applied ?? []) {
      if (
        typeof a.id === "string" &&
        typeof a.amount_nano === "number" &&
        Number.isSafeInteger(a.amount_nano)
      ) {
        appliedAmountsNano[a.id] = a.amount_nano;
      }
    }
    return {
      appliedIds,
      appliedAmountsNano,
      rejected,
      availableNano: available,
      error: stopped,
    };
  } catch (error) {
    return {
      appliedIds: [],
      appliedAmountsNano: {},
      rejected: [],
      availableNano: null,
      error: `forward failed: ${error}`,
    };
  } finally {
    clearTimeout(timeout);
  }
}
