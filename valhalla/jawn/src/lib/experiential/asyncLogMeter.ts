/**
 * Stripe meter events for jawn's async logs created before the meter cutover.
 *
 * With LOG_SINK=experiential, jawn's async-log routes post the log to
 * Experiential's ingest instead of the queue, so jawn's StripeLogHandler never
 * sees it. Experiential meters live requests created at or after the shared
 * cutover T (STRIPE_METER_CUTOVER_AT) and records the rest as jawn's. A
 * caller stamps an async log's requestCreatedAt itself, so a log created
 * before T can arrive after the switch: jawn meters it here, with the same
 * identifiers StripeLogHandler uses, so a request both paths see is billed
 * once (Stripe deduplicates identifiers for 24 hours). Created at or after T,
 * or no cutover set: nothing here (Experiential, or the queue path, meters it).
 */
import { HeliconeLog } from "@helicone-package/cost/experiential/heliconeLog";
import { SecretManager } from "@helicone-package/secrets/SecretManager";
import { StripeManager } from "../../managers/stripe/StripeManager";
import {
  StripeMeterEvent,
  cachedStripeCustomerId,
  jawnMetersRequest,
  meterCutoverAt,
  meterEventsFor,
} from "../handlers/StripeLogHandler";

export interface AsyncLogMeterDeps {
  cutoverAt: Date | null;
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
    cutoverAt: meterCutoverAt(),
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
  if (deps.cutoverAt === null || !jawnMetersRequest(createdAt, deps.cutoverAt)) {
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
