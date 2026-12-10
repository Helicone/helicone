/**
 * The two handlers that differ on Experiential's log consumer
 * (lib/experiential/experientialConsumer.ts): every other handler of jawn's
 * chain (managers/LogManager.ts) runs unchanged.
 *
 * - ExperientialOrgHandler replaces AuthenticationHandler. The queue message
 *   carries no caller credential (the worker authenticated the caller and
 *   Experiential's ingest authenticated the worker), so the organization is
 *   the one the log was stored under, loaded through the same auth client and
 *   cache AuthenticationHandler uses after a key check.
 * - MessageBodiesHandler replaces S3ReaderHandler. The raw bodies travel with
 *   the message (Helicone's raw S3 object: what the worker uploaded), so there
 *   is no S3 read; a log with no stored bodies continues with none, as
 *   S3ReaderHandler did on a missing object.
 */
import { getHeliconeAuthClient } from "../../packages/common/auth/server/AuthClientFactory";
import { AuthParams, OrgParams } from "../../packages/common/auth/types";
import { PromiseGenericResult, err, ok } from "../../packages/common/result";
import { getAndStoreInCache } from "../cache/staticMemCache";
import { AbstractLogHandler } from "../handlers/AbstractLogHandler";
import { HandlerContext, KafkaMessageContents } from "../handlers/HandlerContext";

/** Helicone's raw S3 object for one request: the bodies S3ReaderHandler read. */
export interface RawBodies {
  request?: string;
  response?: string;
}

export type OrganizationLoader = (
  authParams: AuthParams
) => PromiseGenericResult<OrgParams>;

async function loadOrganization(
  authParams: AuthParams
): PromiseGenericResult<OrgParams> {
  const result = await getHeliconeAuthClient().getOrganization(authParams);
  if (result.error || !result.data) {
    return err(`Organization not found: ${result.error}`);
  }
  return ok(result.data);
}

export class ExperientialOrgHandler extends AbstractLogHandler {
  constructor(
    private readonly organizationOf: (message: KafkaMessageContents) => string,
    private readonly loader: OrganizationLoader = loadOrganization
  ) {
    super();
  }

  async handle(context: HandlerContext): PromiseGenericResult<string> {
    context.timingMetrics.push({
      constructor: this.constructor.name,
      start: performance.now(),
    });
    try {
      const organizationId = this.organizationOf(context.message);
      const keyId = context.message.log.request.heliconeApiKeyId;
      const authParams: AuthParams = {
        organizationId,
        heliconeApiKeyId:
          keyId === undefined || keyId === null ? undefined : Number(keyId),
      };
      const orgResult = await getAndStoreInCache(
        `experiential-consumer-org-${organizationId}`,
        () => this.loader(authParams),
        60 * 5 // 5 minutes, as AuthenticationHandler caches it
      );
      if (orgResult.error || !orgResult.data) {
        return err(`Organization not found: ${orgResult.error}`);
      }
      context.authParams = authParams;
      context.orgParams = orgResult.data;
      return await super.handle(context);
    } catch (error) {
      return err(
        `Error loading the organization: ${error}, Context: ${this.constructor.name}`
      );
    }
  }
}

export class MessageBodiesHandler extends AbstractLogHandler {
  constructor(
    private readonly bodiesOf: (
      message: KafkaMessageContents
    ) => RawBodies | undefined
  ) {
    super();
  }

  async handle(context: HandlerContext): PromiseGenericResult<string> {
    context.timingMetrics.push({
      constructor: this.constructor.name,
      start: performance.now(),
    });
    const bodies = this.bodiesOf(context.message);
    context.rawLog.rawRequestBody = bodies?.request;
    context.rawLog.rawResponseBody = bodies?.response;
    return await super.handle(context);
  }
}
