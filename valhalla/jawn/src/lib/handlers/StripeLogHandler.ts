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
import { jawnMetersRequest, meterWindows } from "../experiential/meterWindows";

const DEFAULT_CACHE_REFERENCE_ID = "00000000-0000-0000-0000-000000000000";

// Who meters a request is decided by the runtime meter windows shared with
// Experiential (../experiential/meterWindows.ts), by its creation time.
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

    // Created inside a meter window: Experiential meters it.
    if (
      !jawnMetersRequest(
        context.message.log.request.requestCreatedAt,
        meterWindows()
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
