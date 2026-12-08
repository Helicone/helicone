/**
 * Prepaid credit balances from Experiential's credit ledger, for organizations
 * whose Helicone wallet has moved there.
 *
 * With HELICONE_BILLING_BACKEND=experiential, jawn's Billing reads (the
 * credits balance and the admin wallet details) first ask Experiential's
 * control plane, server to server, for the organization's balance. The answer
 * covers that one organization only:
 *
 * - `moved: false` while its wallet Durable Object has not been sealed and
 *   moved: jawn keeps reading the Durable Object, exactly as before;
 * - otherwise Experiential's balance, in integer nano-USD ($1 = 10^9).
 *
 * The request is signed with HMAC-SHA256 (hex) under the key shared with
 * Experiential (EXPERIENTIAL_BILLING_KEY, at least 32 bytes) over
 * `helicone-billing.v1\n<org uuid, lower case>\n<expires>`, valid for at most
 * five minutes. Experiential's side is explabs/helicone/billing_links.py; both
 * pin one golden vector in their tests. Unset (the default, and the rollback),
 * every balance comes from the Durable Object.
 */
import { createHmac } from "crypto";
import { err, ok, Result } from "../../../packages/common/result";

export const BILLING_PATH = "/api/helicone/billing/balance";
const LABEL = "helicone-billing.v1";
const SIGNED_SECONDS = 120;
const TIMEOUT_MS = 5000;
export const NANO_PER_USD = 1_000_000_000;

export function isExperientialBilling(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.HELICONE_BILLING_BACKEND ?? "worker";
  if (value !== "worker" && value !== "experiential") {
    throw new Error(`Unknown HELICONE_BILLING_BACKEND: ${value}`);
  }
  return value === "experiential";
}

export function billingSignature(
  key: string,
  orgId: string,
  expires: number,
): string {
  return createHmac("sha256", key)
    .update(`${LABEL}\n${orgId.toLowerCase()}\n${expires}`)
    .digest("hex");
}

export interface ExperientialLedgerEntry {
  id: string;
  created_at: string;
  entry_type: string;
  source: string;
  reason: string | null;
  amount_nano: number;
}

export type ExperientialBalance =
  | { moved: false }
  | {
      moved: true;
      availableNano: number;
      balanceNano: number;
      transferNano: number;
      transferredAt: string;
      history: ExperientialLedgerEntry[];
    };

export function experientialBillingUrl(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): string {
  const base = env.EXPERIENTIAL_BILLING_BASE_URL;
  const key = env.EXPERIENTIAL_BILLING_KEY ?? "";
  if (!base || !base.startsWith("https://")) {
    throw new Error("EXPERIENTIAL_BILLING_BASE_URL must be an https URL");
  }
  if (Buffer.byteLength(key, "utf8") < 32) {
    throw new Error("EXPERIENTIAL_BILLING_KEY must be at least 32 bytes");
  }
  const expires = Math.floor(now.getTime() / 1000) + SIGNED_SECONDS;
  const params = new URLSearchParams({
    org: orgId.toLowerCase(),
    expires: String(expires),
    signature: billingSignature(key, orgId, expires),
  });
  return `${base.replace(/\/+$/, "")}${BILLING_PATH}?${params.toString()}`;
}

function asInteger(value: unknown, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value)) {
    throw new Error(`Experiential billing answer has no integer ${field}`);
  }
  return value;
}

/** Parse Experiential's answer at the boundary; anything unexpected is an error. */
export function parseExperientialBalance(body: unknown): ExperientialBalance {
  if (typeof body !== "object" || body === null) {
    throw new Error("Experiential billing answer is not an object");
  }
  const data = body as Record<string, unknown>;
  if (data.moved === false) {
    return { moved: false };
  }
  if (data.moved !== true) {
    throw new Error("Experiential billing answer has no moved flag");
  }
  const transfer = data.transfer as Record<string, unknown> | null;
  if (typeof transfer !== "object" || transfer === null) {
    throw new Error("Experiential billing answer has no transfer");
  }
  const history = Array.isArray(data.history) ? data.history : [];
  return {
    moved: true,
    availableNano: asInteger(data.available_nano, "available_nano"),
    balanceNano: asInteger(data.balance_nano, "balance_nano"),
    transferNano: asInteger(transfer.amount_nano, "transfer.amount_nano"),
    transferredAt: String(transfer.transferred_at),
    history: history.map((row) => {
      const entry = row as Record<string, unknown>;
      return {
        id: String(entry.id),
        created_at: String(entry.created_at),
        entry_type: String(entry.entry_type),
        source: String(entry.source),
        reason: entry.reason == null ? null : String(entry.reason),
        amount_nano: asInteger(entry.amount_nano, "history.amount_nano"),
      };
    }),
  };
}

export async function fetchExperientialBalance(
  orgId: string,
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
): Promise<Result<ExperientialBalance, string>> {
  try {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    const response = await fetchImpl(experientialBillingUrl(orgId, env), {
      method: "GET",
      signal: controller.signal,
    });
    clearTimeout(timeout);
    if (!response.ok) {
      return err(`Experiential billing answered ${response.status}`);
    }
    return ok(parseExperientialBalance(await response.json()));
  } catch (error) {
    return err(`Experiential billing read failed: ${error}`);
  }
}
