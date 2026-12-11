import { modelCost } from "@helicone-package/cost/costCalc";
import {
  HeliconeRequestResponseToPosthog,
  PostHogEvent,
  PosthogUserClient,
} from "../clients/PosthogUserClient";
import { PromiseGenericResult, ok } from "../../packages/common/result";
import { AbstractLogHandler } from "./AbstractLogHandler";
import { HandlerContext } from "./HandlerContext";
import crypto from "crypto";
import * as Sentry from "@sentry/node";
import { HOST_UNRESOLVED, validateExternalUrl } from "../../utils/ssrfGuard";
import {
  DeliveryOutcome,
  destinationHost,
  SideEffectReport,
  stableEventUuid,
} from "../experiential/sideEffects";

const DEFAULT_POSTHOG_HOST = "https://app.posthog.com";

/** posthog-node's flush() refusal: an HTTP status is PostHog's answer, anything else is not. */
export function posthogDeliveryOutcome(error: unknown): DeliveryOutcome {
  const status = (error as { name?: string; status?: unknown } | null)?.status;
  if (
    (error as { name?: string } | null)?.name === "PostHogFetchHttpError" &&
    typeof status === "number"
  ) {
    return { status: "answered", detail: `PostHog answered ${status}` };
  }
  return {
    status: "retry",
    detail: error instanceof Error ? error.message : String(error),
  };
}

export class PostHogHandler extends AbstractLogHandler {
  private posthogEvents: PostHogEvent[] = [];
  // Experiential's consumer (lib/experiential/sideEffects.ts): send each event
  // before handleResults resolves, under an id stable across redeliveries.
  private readonly awaitDelivery: boolean;
  /** One per event on Experiential's consumer (lib/experiential/sideEffects.ts). */
  public readonly reports: SideEffectReport[] = [];

  constructor(options: { awaitDelivery?: boolean } = {}) {
    super();
    this.awaitDelivery = options.awaitDelivery === true;
  }

  public async handle(context: HandlerContext): PromiseGenericResult<string> {
    const start = performance.now();
    context.timingMetrics.push({
      constructor: this.constructor.name,
      start,
    });
    if (!context.message.heliconeMeta.posthogApiKey) {
      return await super.handle(context);
    }

    const posthogProperties = this.mapPostHogLog(context);

    this.posthogEvents.push({
      apiKey: context.message.heliconeMeta.posthogApiKey,
      requestId: context.message.log.request.id,
      host: context.message.heliconeMeta.posthogHost,
      properties: posthogProperties,
      createdAt: context.message.log.request.requestCreatedAt,
    });

    return await super.handle(context);
  }

  public async handleResults(): PromiseGenericResult<string> {
    for (const event of this.posthogEvents) {
      const report = (outcome: DeliveryOutcome) => {
        if (this.awaitDelivery) {
          this.reports.push({
            effect: "posthog",
            requestId: event.requestId ?? "",
            destination: destinationHost(event.host ?? DEFAULT_POSTHOG_HOST),
            outcome,
          });
        }
      };
      // The host is customer-supplied: refuse internal addresses.
      if (event.host) {
        const allowed = await validateExternalUrl(event.host);
        if (allowed.error !== null) {
          // A name that did not resolve is no verdict on the host: retried.
          report(
            allowed.error === HOST_UNRESOLVED
              ? { status: "retry", detail: allowed.error }
              : { status: "skipped", detail: allowed.error }
          );
          continue;
        }
      }
      try {
        const posthogClient = new PosthogUserClient(event.apiKey, event.host);

        // Use Helicone-User-Id as distinct_id if available, else fallback to random UUID
        // (on Experiential's consumer the request id, so a redelivered event
        // has the same distinct_id and uuid and PostHog merges the copies).
        const stable = this.awaitDelivery && event.requestId !== undefined;
        const distinctId =
          event.properties.userId && event.properties.userId.trim() !== ""
            ? event.properties.userId
            : stable
              ? event.requestId!
              : crypto.randomUUID();

        posthogClient.captureEvent(
          "helicone_request_response",
          event.properties,
          event.createdAt,
          distinctId,
          stable
            ? stableEventUuid("helicone_request_response", event.requestId!)
            : undefined
        );
        if (this.awaitDelivery) {
          try {
            await posthogClient.deliver();
            report({ status: "delivered" });
          } catch (error) {
            report(posthogDeliveryOutcome(error));
          }
        }
      } catch (error: any) {
        report({
          status: "retry",
          detail: error instanceof Error ? error.message : String(error),
        });
        Sentry.captureException(new Error(JSON.stringify(error)), {
          tags: {
            type: "WebhookError",
            topic: "request-response-logs-prod",
          },
        });
      }
    }

    return ok("Posthog events sent");
  }

  mapPostHogLog(context: HandlerContext): HeliconeRequestResponseToPosthog {
    const request = context.message.log.request;
    const response = context.message.log.response;
    const model = context.processedLog.model;
    const reqBody = context.processedLog.request.body;
    const legacyUsage = context.legacyUsage;
    const modelUsage = context.usage;

    const promptTokens = modelUsage?.input ?? legacyUsage.promptTokens ?? 0;
    const completionTokens =
      modelUsage?.output ?? legacyUsage.completionTokens ?? 0;
    const totalTokens = promptTokens + completionTokens;

    const posthogLog: HeliconeRequestResponseToPosthog = {
      model: model ?? "",
      temperature: reqBody.temperature ?? 0.0,
      n: reqBody.n ?? 0,
      promptId: request.promptId ?? "",
      timeToFirstToken: response.timeToFirstToken ?? 0,
      cost: context.costBreakdown?.totalCost ?? legacyUsage.cost ?? 0,
      provider: request.provider ?? "",
      path: request.path ?? "",
      completetionTokens: completionTokens,
      promptTokens,
      totalTokens,
      userId: request.userId ?? "",
      countryCode: request.countryCode ?? "",
      requestBodySize: request.bodySize ?? 0,
      responseBodySize: response.bodySize ?? 0,
      delayMs: response.delayMs ?? 0,
      heliconeBackLink: `https://www.helicone.ai/requests?requestId=${request.id}`,
      customProperties: Object.entries(request.properties).reduce(
        (acc, [key, value]) => {
          if (key.toLowerCase() === "Helicone-Sent-To-Posthog".toLowerCase()) {
            return acc;
          }

          acc[key] = value;

          return acc;
        },
        {} as Record<string, string>
      ),
    };

    return posthogLog;
  }
}
