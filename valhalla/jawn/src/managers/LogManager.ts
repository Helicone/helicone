import * as Sentry from "@sentry/node";
import { dataDogClient } from "../lib/clients/DataDogClient";
import { HeliconeQueueProducer } from "../lib/clients/HeliconeQueueProducer";
import { AuthenticationHandler } from "../lib/handlers/AuthenticationHandler";
import {
  HandlerContext,
  KafkaMessageContents,
} from "../lib/handlers/HandlerContext";
import { LoggingHandler } from "../lib/handlers/LoggingHandler";
import { LytixHandler } from "../lib/handlers/LytixHandler";
import { OnlineEvalHandler } from "../lib/handlers/OnlineEvalHandler";
import { PostHogHandler } from "../lib/handlers/PostHogHandler";
import { PromptHandler } from "../lib/handlers/PromptHandler";
import { RateLimitHandler } from "../lib/handlers/RateLimitHandler";
import { RequestBodyHandler } from "../lib/handlers/RequestBodyHandler";
import { ResponseBodyHandler } from "../lib/handlers/ResponseBodyHandler";
import { S3ReaderHandler } from "../lib/handlers/S3ReaderHandler";
import { SegmentLogHandler } from "../lib/handlers/SegmentLogHandler";
import { StripeLogHandler } from "../lib/handlers/StripeLogHandler";
import { StripeIntegrationHandler } from "../lib/handlers/StripeIntegrationHandler";
import { WebhookHandler } from "../lib/handlers/WebhookHandler";
import { KAFKA_ENABLED } from "../lib/producers/KafkaProducerImpl";
import { S3Client } from "../lib/shared/db/s3Client";
import { LogStore } from "../lib/stores/LogStore";
import { RateLimitStore } from "../lib/stores/RateLimitStore";
import { VersionedRequestStore } from "../lib/stores/request/VersionedRequestStore";
import { WebhookStore } from "../lib/stores/WebhookStore";
import {
  err,
  ok,
  PromiseGenericResult,
  Result,
} from "../packages/common/result";
import { SecretManager } from "@helicone-package/secrets/SecretManager";
import { runWithClickhouseOrg } from "../lib/db/experientialClickhouse";
import {
  ExperientialOrgHandler,
  MessageBodiesHandler,
  RawBodies,
} from "../lib/experiential/consumerHandlers";
import {
  awaitSideEffects,
  logUndelivered,
  needsRedelivery,
  sideEffectsTimeoutMs,
} from "../lib/experiential/sideEffects";

/**
 * The chain on Experiential's log consumer (lib/experiential/experientialConsumer.ts):
 * the queue message carries the log's organization and its raw bodies (what
 * Helicone's raw S3 object held), and Experiential's ingest has already stored
 * the request, so the chain runs every handler but the stores: no key
 * re-authentication, no percent_log resampling or rate-limit row, no S3 body
 * read or upload, no ClickHouse insert, no Stripe usage meter (Experiential's
 * own meter bills these requests).
 */
export interface ExperientialConsumerOptions {
  organizationOf: (message: KafkaMessageContents) => string;
  bodiesOf: (message: KafkaMessageContents) => RawBodies | undefined;
  /**
   * Whether the side effects may still start (false once a stopping consumer
   * could not finish them before it exits: the message is left for redelivery).
   */
  mayStartSideEffects?: () => boolean;
}

/**
 * Helicone's SQS log consumer (lib/clients/sqsConsumers/sqsConsumers.ts): the
 * side effects (PostHog, Lytix, Segment, webhooks) are awaited and bounded
 * before the consumer deletes the batch, under ids stable across redeliveries,
 * as on Experiential's consumer. Without it (Helicone's original behavior,
 * still used by the async-log routes and the Kafka consumer) they are fired
 * without awaiting after the batch was handled, so a stopping process lost
 * whatever was in flight, and posthog-node's buffer with it.
 */
export interface AwaitSideEffectsOptions {
  /** False once a stopping consumer could not finish them in time (left for redelivery). */
  mayStartSideEffects?: () => boolean;
  /**
   * Webhooks are prepared, not sent: the outcome carries them
   * (`deferredWebhooks`) and the consumer sends them after Helicone's 30 s
   * wait without holding this batch (lib/clients/sqsConsumers/deferredWebhooks.ts).
   */
  deferWebhooks?: boolean;
}

export interface LogEntriesOutcome {
  /** Messages whose handlers failed (redelivered by the consumer, then dead-lettered). */
  failed: KafkaMessageContents[];
  /** With `awaitSideEffects.deferWebhooks`: the webhooks still to send, by request id. */
  deferredWebhooks?: WebhookHandler["deferred"];
}

export interface LogMetaData {
  batchId?: string;
  partition?: number;
  lastOffset?: string;
  messageCount?: number;
}

async function withTimeout<T>(
  fn: PromiseGenericResult<T>,
  timeout: number,
): Promise<PromiseGenericResult<T>> {
  try {
    return await Promise.race([
      fn,
      new Promise<Result<T, string>>((_, reject) =>
        setTimeout(() => reject(err("Timeout")), timeout),
      ),
    ]);
  } catch (error) {
    return err("Timeout");
  }
}

export class LogManager {
  public async processLogEntry(
    logMessage: KafkaMessageContents,
  ): Promise<void> {
    await this.processLogEntries([logMessage], {
      batchId: "",
      partition: 0,
      lastOffset: "",
      messageCount: 1,
    });
  }

  public async processLogEntries(
    logMessages: KafkaMessageContents[],
    logMetaData: LogMetaData,
    options: {
      experiential?: ExperientialConsumerOptions;
      awaitSideEffects?: AwaitSideEffectsOptions;
    } = {},
  ): Promise<LogEntriesOutcome> {
    const experiential = options.experiential;
    // Side effects awaited before the message is deleted (both consumers).
    const awaited =
      experiential !== undefined || options.awaitSideEffects !== undefined;
    const failed = new Set<KafkaMessageContents>();
    const s3Client = new S3Client(
      process.env.S3_ACCESS_KEY || undefined,
      process.env.S3_SECRET_KEY || undefined,
      process.env.S3_ENDPOINT ?? "",
      process.env.S3_BUCKET_NAME ?? "",
      (process.env.S3_REGION as "us-west-2" | "eu-west-1") ?? "us-west-2",
    );

    const authHandler = experiential
      ? new ExperientialOrgHandler(experiential.organizationOf)
      : new AuthenticationHandler();
    const rateLimitHandler = new RateLimitHandler(new RateLimitStore(), {
      samplingDecidedUpstream: experiential !== undefined,
    });
    const s3Reader = experiential
      ? new MessageBodiesHandler(experiential.bodiesOf)
      : new S3ReaderHandler(s3Client);
    const requestHandler = new RequestBodyHandler();
    const responseBodyHandler = new ResponseBodyHandler();
    const promptHandler = new PromptHandler();
    const onlineEvalHandler = new OnlineEvalHandler();
    const loggingHandler = new LoggingHandler(
      new LogStore(),
      new VersionedRequestStore(""),
      s3Client,
      { postgresOnly: experiential !== undefined },
    );
    // Store in S3 after logging to DB
    // On Experiential's consumer the side effects are awaited before the
    // message is deleted, under ids stable across redeliveries
    // (lib/experiential/sideEffects.ts). Helicone's consumer is unchanged.
    const posthogHandler = new PostHogHandler({
      awaitDelivery: awaited,
    });
    const lytixHandler = new LytixHandler({
      reportOutcomes: awaited,
    });

    const webhookHandler = new WebhookHandler(new WebhookStore(), {
      waitForLogging: experiential === undefined,
      deferDelivery: options.awaitSideEffects?.deferWebhooks === true,
    });
    const segmentHandler = new SegmentLogHandler({
      stableMessageIds: awaited,
    });
    const stripeLogHandler = new StripeLogHandler();
    const stripeIntegrationHandler = new StripeIntegrationHandler();

    authHandler
      .setNext(rateLimitHandler)
      .setNext(s3Reader)
      .setNext(requestHandler)
      .setNext(responseBodyHandler)
      .setNext(promptHandler)
      .setNext(onlineEvalHandler)
      // note this needs to be before the logging handler since it is mutating the properties
      .setNext(stripeIntegrationHandler)
      .setNext(loggingHandler)
      .setNext(posthogHandler)
      .setNext(lytixHandler)
      .setNext(webhookHandler)
      .setNext(segmentHandler);
    if (!experiential) {
      segmentHandler.setNext(stripeLogHandler);
    }

    const globalTimingMetrics: Map<string, number> = new Map();

    await Promise.all(
      logMessages.map(async (logMessage) => {
        const handlerContext = new HandlerContext(logMessage);
        // Experiential's ClickHouse reads only inside an organization scope
        // (the free-tier count, prompt and evaluator reads).
        const chain = () => authHandler.handle(handlerContext);
        const result = await withTimeout(
          experiential
            ? runWithClickhouseOrg(
                experiential.organizationOf(logMessage),
                chain,
              )
            : chain(),
          60_000 * 15, // 15 minutes
        );
        const end = performance.now();

        for (let i = 0; i < handlerContext.timingMetrics.length; i++) {
          const metric = handlerContext.timingMetrics[i];
          const nextEndTime =
            i === handlerContext.timingMetrics.length - 1
              ? end
              : handlerContext.timingMetrics[i + 1]?.start;

          const totalTime = nextEndTime - metric.start;
          const currentTime = globalTimingMetrics.get(metric.constructor) ?? 0;
          globalTimingMetrics.set(metric.constructor, currentTime + totalTime);
        }

        if (result.error) {
          Sentry.captureException(new Error(result.error), {
            tags: {
              type: "HandlerError",
              topic: "request-response-logs-prod",
            },
            extra: {
              requestId: logMessage.log.request.id,
              responseId: logMessage.log.response.id,
              orgId: handlerContext.orgParams?.id ?? "",
              batchId: logMetaData.batchId,
              partition: logMetaData.partition,
              offset: logMetaData.lastOffset,
              messageCount: logMetaData.messageCount,
            },
          });

          if (experiential) {
            console.error(
              `Experiential consumer: handlers failed for request ${logMessage.log.request.id}: ${result.error}`,
            );
            failed.add(logMessage);
            return;
          }
          if (
            result.error ===
            "Authentication failed: Authentication failed: No API key found"
          ) {
            console.log(
              `Authentication failed: not reproducing for request ${logMessage.log.request.id} for batch ${logMetaData.batchId}`,
            );
            return;
          } else {
            console.error(
              `Reproducing error for request ${logMessage.log.request.id} for batch ${logMetaData.batchId}: ${result.error}`,
            );
          }

          const pushToDLQ: boolean =
            (process.env.SQS_ENABLED ?? "false") === "true" || KAFKA_ENABLED;
          if (pushToDLQ) {
            const kafkaProducer = new HeliconeQueueProducer();

            const res = await kafkaProducer.sendMessages(
              [logMessage],
              "request-response-logs-prod-dlq",
            );

            if (res.error) {
              Sentry.captureException(new Error(res.error), {
                tags: {
                  type: "KafkaError",
                  topic: "request-response-logs-prod-dlq",
                },
                extra: {
                  requestId: logMessage.log.request.id,
                  responseId: logMessage.log.response.id,
                  orgId: handlerContext.orgParams?.id ?? "",
                  batchId: logMetaData.batchId,
                  partition: logMetaData.partition,
                  offset: logMetaData.lastOffset,
                  messageCount: logMetaData.messageCount,
                },
              });

              console.error(
                `Error sending message to DLQ: ${res.error} for request ${logMessage.log.request.id} in batch ${logMetaData.batchId}`,
              );
            }
          }
        }
      }),
    );

    for (const [constructor, averageTime] of globalTimingMetrics) {
      Promise.resolve(
        dataDogClient.logDistributionMetric(
          Date.now(),
          averageTime,
          constructor,
        ),
      ).catch();
    }

    if (!experiential) {
      await this.logRateLimits(rateLimitHandler, logMetaData);
    }
    const logged = await this.logHandlerResults(
      loggingHandler,
      logMetaData,
      logMessages,
      experiential !== undefined,
    );
    if (!logged) {
      // The Postgres half failed for the whole batch: every message is redone.
      logMessages.forEach((message) => failed.add(message));
    }
    if (!experiential) {
      await this.logStripeMeter(stripeLogHandler, logMetaData);
    }
    await this.logStripeIntegration(stripeIntegrationHandler, logMetaData);

    if (experiential) {
      // Awaited and bounded: the consumer deletes a message only after its
      // side effects finished. A message that failed above is redone whole,
      // so its side effects wait for that run (none fire twice for it here).
      if (failed.size > 0) {
        logMessages.forEach((message) => failed.add(message));
        return { failed: [...failed] };
      }
      const verdict =
        experiential.mayStartSideEffects?.() === false
          ? ({ done: false, reason: "draining" } as const)
          : await awaitSideEffects(
              [
                () => this.logPosthogEvents(posthogHandler, logMetaData),
                () => this.logLytixEvents(lytixHandler, logMetaData),
                () => this.logSegmentEvents(segmentHandler, logMetaData),
                () => this.logWebhooks(webhookHandler, logMetaData),
              ],
              sideEffectsTimeoutMs(),
            );
      // Every side effect that was not delivered, retried or not.
      const reports = [
        ...posthogHandler.reports,
        ...lytixHandler.reports,
        ...segmentHandler.reports,
        ...webhookHandler.reports,
      ];
      logUndelivered(reports);
      if (verdict.done && needsRedelivery(reports)) {
        // A side effect got no answer from its destination: the message
        // comes back, and the ones already delivered repeat under their ids.
        logMessages.forEach((message) => failed.add(message));
      }
      if (!verdict.done) {
        console.error(
          `Experiential consumer: side effects not finished (${verdict.reason}${
            "detail" in verdict && verdict.detail ? `: ${verdict.detail}` : ""
          }) for requests ${logMessages
            .map((message) => message.log.request.id)
            .join(",")}; left for redelivery`,
        );
        logMessages.forEach((message) => failed.add(message));
      }
      return { failed: [...failed] };
    }

    if (options.awaitSideEffects) {
      // Helicone's SQS consumer: the batch is deleted only after these finished
      // (a message whose handlers failed above went to Helicone's DLQ, as before).
      const verdict =
        options.awaitSideEffects.mayStartSideEffects?.() === false
          ? ({ done: false, reason: "draining" } as const)
          : await awaitSideEffects(
              [
                () => this.logPosthogEvents(posthogHandler, logMetaData),
                () => this.logLytixEvents(lytixHandler, logMetaData),
                () => this.logSegmentEvents(segmentHandler, logMetaData),
                () => this.logWebhooks(webhookHandler, logMetaData),
              ],
              sideEffectsTimeoutMs(),
            );
      const reports = [
        ...posthogHandler.reports,
        ...lytixHandler.reports,
        ...segmentHandler.reports,
        ...webhookHandler.reports,
      ];
      logUndelivered(reports);
      // A side effect with no answer redelivers only its own message (a
      // 100-message batch does not repeat 99 others); a timeout or an
      // unattributed report redelivers the batch.
      const unanswered = new Set(
        reports
          .filter((report) => report.outcome.status === "retry")
          .map((report) => report.requestId),
      );
      const redeliver =
        !verdict.done || unanswered.has("")
          ? logMessages
          : logMessages.filter((message) =>
              unanswered.has(message.log.request.id),
            );
      if (redeliver.length > 0) {
        console.error(
          `SQS consumer: side effects not finished (${verdict.done ? "no answer" : verdict.reason}) for requests ${redeliver
            .map((message) => message.log.request.id)
            .join(",")}; left for redelivery`,
        );
        redeliver.forEach((message) => failed.add(message));
      }
      const failedIds = new Set([...failed].map((m) => m.log.request.id));
      return {
        failed: [...failed],
        // A message left for redelivery sends its webhooks on that run.
        deferredWebhooks: webhookHandler.deferred.filter(
          (w) => !failedIds.has(w.requestId),
        ),
      };
    }

    // BEST EFFORT LOGGING
    this.logPosthogEvents(posthogHandler, logMetaData);
    this.logLytixEvents(lytixHandler, logMetaData);
    this.logSegmentEvents(segmentHandler, logMetaData);
    this.logWebhooks(webhookHandler, logMetaData);
    return { failed: [...failed] };
  }

  private async logStripeMeter(
    stripeLogHandler: StripeLogHandler,
    logMetaData: LogMetaData,
  ): Promise<void> {
    if (!SecretManager.getSecret("STRIPE_SECRET_KEY")) {
      return;
    }
    const start = performance.now();
    await stripeLogHandler.handleResults();
    const end = performance.now();
    const executionTimeMs = end - start;

    dataDogClient.logHandleResults({
      executionTimeMs,
      handlerName: stripeLogHandler.constructor.name,
      methodName: "handleResults",
      messageCount: logMetaData.messageCount ?? 0,
      message: "Stripe meter",
    });
  }

  private async logStripeIntegration(
    stripeIntegrationHandler: StripeIntegrationHandler,
    logMetaData: LogMetaData,
  ): Promise<void> {
    const start = performance.now();
    await stripeIntegrationHandler.handleResults();
    const end = performance.now();
    const executionTimeMs = end - start;

    dataDogClient.logHandleResults({
      executionTimeMs,
      handlerName: stripeIntegrationHandler.constructor.name,
      methodName: "handleResults",
      messageCount: logMetaData.messageCount ?? 0,
      message: "Stripe integration",
    });
  }

  /** False when the batch's results did not land (the consumer redoes the batch). */
  private async logHandlerResults(
    handler: LoggingHandler,
    logMetaData: LogMetaData,
    logMessages: KafkaMessageContents[],
    experiential = false,
  ): Promise<boolean> {
    const start = performance.now();
    const result = await handler.handleResults();
    const end = performance.now();
    const executionTimeMs = end - start;

    dataDogClient.logHandleResults({
      executionTimeMs,
      handlerName: handler.constructor.name,
      methodName: "handleResults",
      messageCount: logMetaData.messageCount ?? 0,
      message: "Logs",
    });

    if (result.error) {
      Sentry.captureException(new Error(JSON.stringify(result.error)), {
        tags: {
          type: "UpsertError",
          topic: "request-response-logs-prod",
        },
        extra: {
          batchId: logMetaData.batchId,
          partition: logMetaData.partition,
          offset: logMetaData.lastOffset,
          messageCount: logMetaData.messageCount,
        },
      });

      console.error(
        `Error inserting logs: ${JSON.stringify(result.error)} for batch ${
          logMetaData.batchId
        }`,
      );
      if (experiential) {
        return false;
      }

      const pushToDLQ: boolean =
        (process.env.SQS_ENABLED ?? "false") === "true" || KAFKA_ENABLED;

      if (pushToDLQ) {
        const kafkaProducer = new HeliconeQueueProducer();
        const kafkaResult = await kafkaProducer.sendMessages(
          logMessages,
          "request-response-logs-prod-dlq",
        );

        if (kafkaResult.error) {
          Sentry.captureException(new Error(kafkaResult.error), {
            tags: {
              type: "KafkaError",
              topic: "request-response-logs-prod-dlq",
            },
            extra: {
              batchId: logMetaData.batchId,
              partition: logMetaData.partition,
              offset: logMetaData.lastOffset,
              messageCount: logMetaData.messageCount,
            },
          });
        }
      }
    }
    return result.error ? false : true;
  }

  private async logRateLimits(
    handler: RateLimitHandler,
    logMetaData: LogMetaData,
  ): Promise<void> {
    const start = performance.now();
    const { data: rateLimitInsId, error: rateLimitErr } =
      await handler.handleResults();
    const end = performance.now();
    const executionTimeMs = end - start;

    dataDogClient.logHandleResults({
      executionTimeMs,
      handlerName: handler.constructor.name,
      methodName: "handleResults",
      messageCount: logMetaData.messageCount ?? 0,
      message: "Rate limits",
    });

    if (rateLimitErr || !rateLimitInsId) {
      Sentry.captureException(rateLimitErr, {
        tags: {
          type: "RateLimitError",
          topic: "request-response-logs-prod",
        },
        extra: {
          batchId: logMetaData.batchId,
          partition: logMetaData.partition,
          offset: logMetaData.lastOffset,
          messageCount: logMetaData.messageCount,
        },
      });

      console.error(
        `Error inserting rate limits: ${rateLimitErr} for batch ${logMetaData.batchId}`,
      );
    }
  }

  private async logLytixEvents(
    handler: LytixHandler,
    logMetaData: LogMetaData,
  ): Promise<void> {
    const start = performance.now();
    await handler.handleResults();
    const end = performance.now();
    const executionTimeMs = end - start;

    dataDogClient.logHandleResults({
      executionTimeMs,
      handlerName: handler.constructor.name,
      methodName: "handleResults",
      messageCount: logMetaData.messageCount ?? 0,
      message: "Lytix events",
    });
  }

  private async logSegmentEvents(
    handler: SegmentLogHandler,
    logMetaData: LogMetaData,
  ): Promise<void> {
    const start = performance.now();
    await handler.handleResults();
    const end = performance.now();
    const executionTimeMs = end - start;

    dataDogClient.logHandleResults({
      executionTimeMs,
      handlerName: handler.constructor.name,
      methodName: "handleResults",
      messageCount: logMetaData.messageCount ?? 0,
      message: "Segment events",
    });
  }

  private async logPosthogEvents(
    handler: PostHogHandler,
    logMetaData: LogMetaData,
  ): Promise<void> {
    const start = performance.now();
    await handler.handleResults();
    const end = performance.now();
    const executionTimeMs = end - start;

    dataDogClient.logHandleResults({
      executionTimeMs,
      handlerName: handler.constructor.name,
      methodName: "handleResults",
      messageCount: logMetaData.messageCount ?? 0,
      message: "Posthog events",
    });
  }

  private async logWebhooks(
    handler: WebhookHandler,
    logMetaData: LogMetaData,
  ): Promise<void> {
    const start = performance.now();
    await handler.handleResults();
    const end = performance.now();
    const executionTimeMs = end - start;

    dataDogClient.logHandleResults({
      executionTimeMs,
      handlerName: handler.constructor.name,
      methodName: "handleResults",
      messageCount: logMetaData.messageCount ?? 0,
      message: "Webhooks",
    });
  }
}
