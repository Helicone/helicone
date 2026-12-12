/**
 * Stripe meter events for jawn's async logs created before the meter cutover.
 *
 * With LOG_SINK=experiential, jawn's async-log routes post the log to
 * Experiential's ingest instead of the queue, so jawn's StripeLogHandler never
 * sees it. Experiential meters live requests created at or after the shared
 * meter windows (meterWindows.ts) and records the rest as jawn's. A caller
 * stamps an async log's requestCreatedAt itself, so a log created before T can
 * arrive after the switch: jawn meters it here, with the same identifiers
 * StripeLogHandler uses, so a request both paths see is billed once (Stripe
 * deduplicates identifiers for 24 hours). Created inside a window, or no
 * window at all (before the move: the queue path meters it): nothing here.
 */
import { HeliconeLog } from "@helicone-package/cost/experiential/heliconeLog";
import { SecretManager } from "@helicone-package/secrets/SecretManager";
import { StripeManager } from "../../managers/stripe/StripeManager";
import {
  StripeMeterEvent,
  cachedStripeCustomerId,
  meterEventsFor,
} from "../handlers/StripeLogHandler";
import { MeterWindow, jawnMetersRequest, meterWindows } from "./meterWindows";

export interface AsyncLogMeterDeps {
  // null: the windows are not known (meter it, overlap-safe); [] no cutover.
  windows: MeterWindow[] | null;
  customerId: (organizationId: string) => Promise<string | null>;
  send: (events: StripeMeterEvent[]) => Promise<void>;
}

async function sendToStripe(events: StripeMeterEvent[]): Promise<void> {
  if (!SecretManager.getSecret("STRIPE_SECRET_KEY")) {
    return;
  }
  const result = await new StripeManager({ organizationId: "" }).trackStripeMeter(events);
  if (result.error) {
    throw new Error(result.error);
  }
}

export function defaultAsyncLogMeterDeps(): AsyncLogMeterDeps {
  return {
    windows: meterWindows(),
    customerId: cachedStripeCustomerId,
    send: sendToStripe,
  };
}

/** Meter one async log if it is jawn's (created before the cutover). Never throws. */
export async function meterAsyncLogBeforeCutover(
  log: HeliconeLog,
  deps: AsyncLogMeterDeps = defaultAsyncLogMeterDeps()
): Promise<"metered" | "not_jawns" | "no_customer" | "failed"> {
  const createdAt = new Date(log.request_created_at);
  if (
    (deps.windows !== null && deps.windows.length === 0) ||
    !jawnMetersRequest(createdAt, deps.windows)
  ) {
    return "not_jawns";
  }
  try {
    const customer = await deps.customerId(log.helicone_org_id);
    if (!customer) {
      return "no_customer";
    }
    await deps.send(
      meterEventsFor(log.helicone_org_id, log.request_id, createdAt, log.size_bytes ?? 0, customer)
    );
    return "metered";
  } catch (error) {
    console.error(`stripe_meter_failed request_id=${log.request_id} source=async_log: ${error}`);
    return "failed";
  }
}
