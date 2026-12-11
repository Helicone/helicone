import * as Sentry from "@sentry/node";
import { PromiseGenericResult, err, ok } from "../../packages/common/result";
import { AbstractLogHandler } from "./AbstractLogHandler";
import { HandlerContext } from "./HandlerContext";
import { HOST_UNRESOLVED, validateExternalUrl } from "../../utils/ssrfGuard";
import {
  DeliveryOutcome,
  destinationHost,
  SideEffectReport,
} from "../experiential/sideEffects";

interface LytixModelIO {
  lytixHost?: string;
  apiKey: string;
  modelName: string;
  modelInput: string;
  modelOutput: string;
  metaData: Record<string, string>;
  session: string;
  sessionPath: string;
  sessionName: string;
  userIdentifier: string;
  logId: string;
}

export class LytixHandler extends AbstractLogHandler {
  private lytixModelIO: LytixModelIO[] = [];
  // Experiential's consumer (lib/experiential/sideEffects.ts): every event is
  // tried and reported; Helicone's own consumer stops at the first failure.
  private readonly reportOutcomes: boolean;
  /** One per event when reportOutcomes is on. */
  public readonly reports: SideEffectReport[] = [];
  constructor(options: { reportOutcomes?: boolean } = {}) {
    super();
    this.reportOutcomes = options.reportOutcomes === true;
  }

  public async handle(context: HandlerContext): PromiseGenericResult<string> {
    const start = performance.now();
    context.timingMetrics.push({
      constructor: this.constructor.name,
      start,
    });
    if (!context.message.heliconeMeta.lytixKey) {
      return await super.handle(context);
    }

    this.lytixModelIO.push({
      lytixHost: context.message.heliconeMeta.lytixHost,
      apiKey: context.message.heliconeMeta.lytixKey,
      modelName: context.processedLog.model ?? "",
      modelInput: JSON.stringify(context.processedLog.request.body) ?? "",
      modelOutput: JSON.stringify(context.processedLog.response.body) ?? "",
      metaData: context.processedLog.request.properties ?? {},
      session:
        context.message.log.request.properties?.["Helicone-Session-Id"] ?? "",
      sessionPath:
        context.message.log.request.properties?.["Helicone-Session-Path"] ?? "",
      sessionName:
        context.message.log.request.properties?.["Helicone-Session-Name"] ?? "",
      userIdentifier: context.message.log.request.userId,
      logId: context.message.log.request.id ?? "",
    });

    return await super.handle(context);
  }

  public async handleResults(): PromiseGenericResult<string> {
    for (const lytixModelIO of this.lytixModelIO) {
      // send lytix logs to lytix
      const lytixHost = lytixModelIO.lytixHost ?? "https://api.lytix.co";
      const report = (outcome: DeliveryOutcome) => {
        if (this.reportOutcomes) {
          this.reports.push({
            effect: "lytix",
            requestId: lytixModelIO.logId,
            destination: destinationHost(lytixHost),
            outcome,
          });
        }
      };
      try {
        // The host is customer-supplied: refuse internal addresses and do not
        // follow redirects.
        const allowed = await validateExternalUrl(lytixHost);
        if (allowed.error !== null) {
          // A name that did not resolve is no verdict on the host: retried.
          report(
            allowed.error === HOST_UNRESOLVED
              ? { status: "retry", detail: allowed.error }
              : { status: "skipped", detail: allowed.error }
          );
          continue;
        }
        const response = await fetch(`${lytixHost}/v1/metrics/modelIO`, {
          method: "POST",
          redirect: "error",
          headers: {
            "lx-api-key": `Bearer ${lytixModelIO.apiKey}`,
          },
          body: JSON.stringify({
            modelName: lytixModelIO.modelName,
            modelInput: lytixModelIO.modelInput,
            modelOutput: lytixModelIO.modelOutput,
            metricMetadata: {},
            userIdentifier: lytixModelIO.userIdentifier,
            sessionId: lytixModelIO.session,
            sessionPath: lytixModelIO.sessionPath,
            sessionName: lytixModelIO.sessionName,
            logId: lytixModelIO.logId,
          }),
        });
        report(
          response.ok
            ? { status: "delivered" }
            : { status: "answered", detail: `Lytix answered ${response.status}` }
        );
      } catch (error: any) {
        Sentry.captureException(error);
        if (this.reportOutcomes) {
          // No answer from Lytix (network, TLS, a refused redirect): retried.
          report({
            status: "retry",
            detail: error instanceof Error ? error.message : String(error),
          });
          continue;
        }
        return err("Failed to handle lytix logs");
      }
    }

    return ok("Successfully handled lytix logs");
  }
}
