import Stripe from "stripe";
import { StripeManager } from "../../managers/stripe/StripeManager";
import {
  PromiseGenericResult,
  Result,
  err,
  ok,
} from "../../packages/common/result";
import { KVCache } from "../cache/kvCache";
import { dbExecute } from "../shared/db/dbExecute";
import { AbstractLogHandler } from "./AbstractLogHandler";
import { HandlerContext } from "./HandlerContext";
import { cacheResultCustom } from "../../utils/cacheResult";

const DEFAULT_CACHE_REFERENCE_ID = "00000000-0000-0000-0000-000000000000";

/**
 * The one cutover instant T shared with Experiential's meter sync
 * (STRIPE_METER_CUTOVER_AT here, HELICONE_STRIPE_METER_CUTOVER_AT there, the
 * same ISO 8601 instant). jawn meters requests CREATED before T and never
 * after; Experiential meters live requests created at or after T. The rule is
 * the request's creation time, never when a process or a flag flips, so a
 * request still queued across the switch is metered by exactly one side, and
 * one both sides see is billed once through the identical event id. Unset:
 * jawn meters everything, as before the move.
 */
export function meterCutoverAt(
  env: NodeJS.ProcessEnv = process.env
): Date | null {
  const value = env.STRIPE_METER_CUTOVER_AT?.trim();
  if (!value) {
    return null;
  }
  if (!/(Z|[+-]\d{2}:\d{2})$/.test(value)) {
    throw new Error("STRIPE_METER_CUTOVER_AT must carry a time zone");
  }
  const at = new Date(value);
  if (Number.isNaN(at.getTime())) {
    throw new Error(`STRIPE_METER_CUTOVER_AT is not a time: ${value}`);
  }
  return at;
}

export function jawnMetersRequest(
  requestCreatedAt: Date,
  cutoverAt: Date | null
): boolean {
  return cutoverAt === null || requestCreatedAt.getTime() < cutoverAt.getTime();
}
export type StripeMeterEvent = Stripe.V2.Billing.MeterEventStreamCreateParams.Event;

const cache = new KVCache(60 * 1000); // 1 hour

const getStripeCustomerId = async (
  organizationId: string
): Promise<Result<string, string>> => {
  const result = await dbExecute<{ stripe_customer_id: string }>(
    `SELECT stripe_customer_id FROM organization where id = $1 limit 1`,
    [organizationId]
  );

  if (result.error) {
    return err(`Error fetching stripe customer id: ${result.error}`);
  }

  if (!result.data?.[0]?.stripe_customer_id) {
    return err("Stripe customer id not found");
  }

  return ok(result.data[0].stripe_customer_id);
};

/** jawn's two meter events for one request (the identifiers Experiential reproduces). */
export function meterEventsFor(
  organizationId: string,
  requestId: string,
  requestCreatedAt: Date,
  sizeBytes: number,
  stripeCustomerId: string
): StripeMeterEvent[] {
  const timestamp = requestCreatedAt.toISOString();
  return [
    {
      identifier: `org_${organizationId}_request_${requestId}`,
      event_name: "requests_sum",
      timestamp,
      payload: { stripe_customer_id: stripeCustomerId, value: "1" },
    },
    {
      identifier: `org_${organizationId}_byte_${requestId}`,
      event_name: "bytes_sum",
      timestamp,
      payload: { stripe_customer_id: stripeCustomerId, value: sizeBytes.toString() },
    },
  ];
}

/** The org's Stripe customer id, cached a minute (the same cache the handler uses). */
export async function cachedStripeCustomerId(
  organizationId: string
): Promise<string | null> {
  const result = await cacheResultCustom(
    "stripe_customer_id_" + organizationId,
    async () => getStripeCustomerId(organizationId),
    cache
  );
  return result.error || !result.data ? null : result.data;
}

export class StripeLogHandler extends AbstractLogHandler {
  private stripeTraceUsages: StripeMeterEvent[] = [];
  constructor() {
    super();
  }

  public async handle(context: HandlerContext): PromiseGenericResult<string> {
    const start = performance.now();
    context.timingMetrics.push({
      constructor: this.constructor.name,
      start,
    });
    const organizationId = context.authParams?.organizationId;
    if (!organizationId) {
      return await super.handle(context);
    }

    // Created at or after the shared cutover: Experiential meters it.
    if (
      !jawnMetersRequest(
        context.message.log.request.requestCreatedAt,
        meterCutoverAt()
      )
    ) {
      return await super.handle(context);
    }

    if (
      context.message.log.request.cacheReferenceId &&
      context.message.log.request.cacheReferenceId !==
        DEFAULT_CACHE_REFERENCE_ID
    ) {
      return await super.handle(context);
    }

    const stripe_customer_id = await cacheResultCustom(
      "stripe_customer_id_" + organizationId,
      async () => getStripeCustomerId(organizationId),
      cache
    );

    if (stripe_customer_id.error || !stripe_customer_id.data) {
      return await super.handle(context);
    }

    this.stripeTraceUsages.push(
      ...meterEventsFor(
        organizationId,
        context.message.log.request.id,
        context.message.log.request.requestCreatedAt,
        context.sizeBytes ?? 0,
        stripe_customer_id.data
      )
    );

    return await super.handle(context);
  }

  public async handleResults(): PromiseGenericResult<string> {
    const stripeManager = new StripeManager({
      organizationId: "",
    });

    const result = await stripeManager.trackStripeMeter(this.stripeTraceUsages);

    if (result.error) {
      return err(`Error tracking stripe meter: ${result.error}`);
    }

    return ok("Successfully handled segment logs");
  }
}
