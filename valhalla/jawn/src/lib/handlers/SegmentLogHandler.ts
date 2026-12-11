import * as Sentry from "@sentry/node";
import {
  SideEffectReport,
  segmentMessageId,
} from "../experiential/sideEffects";
import {
  PromiseGenericResult,
  Result,
  err,
  ok,
} from "../../packages/common/result";
import { AbstractLogHandler } from "./AbstractLogHandler";
import {
  getCompletionTokens,
  getPromptTokens,
  HandlerContext,
} from "./HandlerContext";
import { formatTimeString } from "../stores/request/VersionedRequestStore";
import { KVCache } from "../cache/kvCache";
import { cacheResultCustom } from "../../utils/cacheResult";
import { dbExecute } from "../shared/db/dbExecute";

const kvCache = new KVCache(60 * 1000); // 5 minute
const SEGMENT_PROVIDER_NAME = "HELICONE_SEGMENT_KEY";

async function getSegmentConfig(
  organizationId: string
): Promise<Result<{ writeKey: string } | null, string>> {
  try {
    // Get active segment integration
    const integrationResult = await dbExecute<{
      id: string;
      integration_name: string;
    }>(
      `SELECT id, integration_name
       FROM integrations
       WHERE integration_name = $1
       AND organization_id = $2
       AND active = true
       LIMIT 1`,
      ["segment", organizationId]
    );

    if (integrationResult.error) {
      // The lookup failed: no verdict on whether Segment is configured.
      return err(`Segment integration lookup failed: ${integrationResult.error}`);
    }
    if (!integrationResult.data || integrationResult.data.length === 0) {
      return ok(null);
    }

    // Get the decrypted provider key
    const writeKeyResult = await dbExecute<{ decrypted_provider_key: string }>(
      `SELECT decrypted_provider_key
       FROM decrypted_provider_keys_v2
       WHERE provider_name = $1
       AND org_id = $2
       LIMIT 1`,
      [SEGMENT_PROVIDER_NAME, organizationId]
    );

    if (writeKeyResult.error) {
      console.error("Error fetching segment write key:", writeKeyResult.error);
      return err("Failed to fetch segment write key");
    }
    if (!writeKeyResult.data || writeKeyResult.data.length === 0) {
      // An active integration without a write key: nothing to send.
      return ok(null);
    }

    const writeKey = writeKeyResult.data[0].decrypted_provider_key;
    return ok({ writeKey });
  } catch (error) {
    console.error("Error getting segment config:", error);
    return err(String(error));
  }
}

async function sendSegmentEvent(segmentEvent: SegmentEvent) {
  return fetch("https://api.segment.io/v1/track", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
    },
    body: JSON.stringify(segmentEvent),
  });
}

interface SegmentEvent {
  event: "helicone-request";
  // Segment drops a repeated messageId; set on Experiential's consumer only.
  messageId?: string;
  userId: string;
  writeKey: string;
  properties: {
    status: number;
    properties: Record<string, string>;
    model: string;
    provider: string;
    promptTokens: number;
    completionTokens: number;
    latencyMs: number;
    costUSD: number; // in cents
    countryCode: string;
    heliconeUrl: string;
    requestId: string;
    timestamp: string;

    timeToFirstTokenMs: number;
  };
}
export class SegmentLogHandler extends AbstractLogHandler {
  private segmentEvents: SegmentEvent[] = [];
  // Experiential's consumer (lib/experiential/sideEffects.ts): an id stable
  // across redeliveries.
  private readonly stableMessageIds: boolean;
  /** One per request on Experiential's consumer (lib/experiential/sideEffects.ts). */
  public readonly reports: SideEffectReport[] = [];
  constructor(options: { stableMessageIds?: boolean } = {}) {
    super();
    this.stableMessageIds = options.stableMessageIds === true;
  }

  public async handle(context: HandlerContext): PromiseGenericResult<string> {
    const start = performance.now();
    context.timingMetrics.push({
      constructor: this.constructor.name,
      start,
    });
    const segmentConfig = await cacheResultCustom(
      `segment-config-${context.authParams?.organizationId}`,
      async () => getSegmentConfig(context.authParams?.organizationId ?? ""),
      kvCache
    );

    if (segmentConfig.error) {
      // console.error(segmentConfig.error);
      if (this.stableMessageIds) {
        // Our lookup failed, not Segment: the message comes back for it.
        this.reports.push({
          effect: "segment",
          requestId: context.message.log.request.id,
          destination: "api.segment.io",
          outcome: { status: "retry", detail: segmentConfig.error },
        });
      }
      return await super.handle(context);
    }
    if (!segmentConfig.data) {
      // This organization has no Segment integration.
      return await super.handle(context);
    }

    const segmentEvent = this.mapSegmentEvent(
      context,
      segmentConfig.data.writeKey
    );

    this.segmentEvents.push(segmentEvent);

    return await super.handle(context);
  }

  public async handleResults(): PromiseGenericResult<string> {
    for (const segmentEvent of this.segmentEvents) {
      const requestId = segmentEvent.properties.requestId;
      try {
        const response = await sendSegmentEvent(segmentEvent);
        if (!response.ok) {
          console.error("Failed to send segment event", await response.text());
        }
        this.report(
          requestId,
          response.ok
            ? { status: "delivered" }
            : { status: "answered", detail: `Segment answered ${response.status}` }
        );
      } catch (error) {
        console.error(error);
        // No answer from Segment: retried.
        this.report(requestId, {
          status: "retry",
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    return ok("Successfully handled segment logs");
  }

  private report(
    requestId: string,
    outcome: SideEffectReport["outcome"]
  ): void {
    if (this.stableMessageIds) {
      this.reports.push({
        effect: "segment",
        requestId,
        destination: "api.segment.io",
        outcome,
      });
    }
  }

  private mapSegmentEvent(
    context: HandlerContext,
    writeKey: string
  ): SegmentEvent {
    const request = context.message.log.request;
    const response = context.message.log.response;
    const legacyUsage = context.legacyUsage;
    const modelUsage = context.usage;

    const promptTokens = getPromptTokens(modelUsage, legacyUsage) ?? 0;
    const completionTokens = getCompletionTokens(modelUsage, legacyUsage) ?? 0;

    return {
      event: "helicone-request",
      ...(this.stableMessageIds
        ? { messageId: segmentMessageId(request.id) }
        : {}),
      properties: {
        requestId: request.id,
        completionTokens,
        latencyMs: response.delayMs ?? 0,
        model: context.processedLog.model ?? "",
        promptTokens,
        timestamp: formatTimeString(request.requestCreatedAt.toISOString()),
        status: response.status ?? 0,
        timeToFirstTokenMs: response.timeToFirstToken ?? 0,
        provider: request.provider ?? "",
        countryCode: request.countryCode ?? "",
        properties: context.processedLog.request.properties ?? {},
        costUSD: context.costBreakdown?.totalCost ?? legacyUsage.cost ?? 0,
        heliconeUrl: `${process.env.APP_URL || "https://us.helicone.ai"}/requests?requestId=${request.id}`,
      },
      userId: request.userId,
      writeKey,
    };
  }
}
