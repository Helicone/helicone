import {
  authenticateRequest,
  buildEndpointUrl,
  buildErrorMessage,
  buildRequestBody,
} from "@helicone-package/cost/models/provider-helpers";
import {
  AuthContext,
  Endpoint,
  Plugin,
  RequestParams,
} from "@helicone-package/cost/models/types";
import { toAnthropic } from "@helicone-package/llm-mapper/transform/providers/openai/request/toAnthropic";
import { CacheProvider } from "../../../../packages/common/cache/provider";
import { ProviderKey } from "../db/ProviderKeysStore";
import {
  createDataDogTracer,
  DataDogTracer,
  TraceContext,
} from "../monitoring/DataDogTracer";
import { RequestWrapper } from "../RequestWrapper";
import { err, isErr, ok, Result } from "../util/results";
import { GatewayMetrics } from "./GatewayMetrics";
import { Attempt, AttemptError, EscrowInfo, PendingEscrow } from "./types";
import { toChatCompletions } from "@helicone-package/llm-mapper/transform/providers/responses/request/toChatCompletions";
import { WalletKVSync } from "./WalletKVSync";
import { FeatureFlagManager } from "../managers/FeatureFlagManager";
import {
  PTB_DISABLED_MESSAGE,
  PTB_ENABLED_FEATURE,
} from "../../../../packages/common/billing/ptbAccess";
import { redactSecretsFromUrl } from "../security/redact";
import { WALLET_MOVED } from "../durable-objects/Wallet";
import {
  leasePool,
  markHome,
  NANO_PER_CENT,
  walletOnExperiential,
} from "../experiential/walletLedger";

// A request that meets a wallet in the middle of its move waits this long for
// Experiential's side to take it (the opening's one forward), then fails.
const MOVE_WAIT_ATTEMPTS = 10;
const MOVE_WAIT_MS = 300;

// Minimum balance (in cents) to allow optimistic execution without waiting for escrow
const ALLOWABLE_BALANCE_TO_SKIP_CHECK = 450; // $4.50 in cents

interface ExecutorProps {
  attempt: Attempt;
  requestWrapper: RequestWrapper;
  parsedBody: any;
  requestParams: RequestParams;
  orgId: string;
  forwarder: (
    targetBaseUrl: string | null,
    escrowInfo?: EscrowInfo
  ) => Promise<Response>;
  metrics: GatewayMetrics;
  orgMeta: {
    allowNegativeBalance: boolean;
    /** Credit line limit in cents (e.g., 5000 = $50.00). Sourced from organization.credit_limit in Supabase. */
    creditLimit: number;
  };
  traceContext: TraceContext | null;
}

interface PTBProps {
  attempt: Attempt;
  requestWrapper: RequestWrapper;
  orgId: string;
  orgMeta: ExecutorProps["orgMeta"];
  traceContext?: TraceContext | null;
}

export class AttemptExecutor {
  constructor(
    private readonly env: Env,
    private readonly ctx: ExecutionContext,
    private readonly cacheProvider: CacheProvider,
    private readonly tracer: DataDogTracer
  ) {}

  async reserveEscrowAndGetId(props: PTBProps): PendingEscrow {
    const escrowResult = await this.reserveEscrow(
      props.attempt,
      props.requestWrapper.heliconeHeaders.requestId,
      props.orgId,
      props.orgMeta
    );

    if (isErr(escrowResult)) {
      return err({
        type:
          (escrowResult.error.statusCode || 500) === 429
            ? "insufficient_credit_limit"
            : "request_failed",
        message: escrowResult.error.message,
        statusCode: escrowResult.error.statusCode || 500,
      });
    }

    return ok({ reservedEscrowId: escrowResult.data.escrowId });
  }

  async PTBPreCheck(props: PTBProps): Promise<
    Result<
      {
        pendingEscrow: PendingEscrow;
      },
      AttemptError
    >
  > {
    const featureFlagManager = new FeatureFlagManager(this.env);
    if (
      !(await featureFlagManager.hasFeature(props.orgId, PTB_ENABLED_FEATURE))
    ) {
      return err({
        type: "request_failed",
        message: PTB_DISABLED_MESSAGE,
        statusCode: 403,
      });
    }

    const walletSpanId = props.traceContext?.sampled
      ? this.tracer.startSpan(
          "ai_gateway.ptb.credit_validation.reserve_escrow",
          "reserveEscrow",
          "helicone-wallet",
          {
            operation: "reserve_escrow",
          },
          props.traceContext
        )
      : null;
    // A moved wallet admits on Experiential's ledger: a lease this isolate
    // holds answers locally, so the request waits for it (never optimistic).
    if (await walletOnExperiential(this.env.WALLET_KV, props.orgId)) {
      const admitted = await this.reserveEscrowAndGetId(props);
      if (walletSpanId) {
        this.tracer.setTag(walletSpanId, "execution_mode", "experiential_lease");
        this.tracer.finishSpan(walletSpanId);
      }
      if (admitted.error) {
        return err(admitted.error);
      }
      return ok({ pendingEscrow: Promise.resolve(admitted) });
    }

    const walletKVSync = new WalletKVSync(this.env.WALLET_KV, props.orgId);

    const pendingEscrow = this.reserveEscrowAndGetId(props);

    // Check KV cache for wallet balance
    const walletState = await walletKVSync.getWalletState();

    // Tag KV cache status
    if (walletSpanId) {
      this.tracer.setTag(
        walletSpanId,
        "kv_cache_hit",
        walletState ? "true" : "false"
      );
    }

    if (walletState) {
      const creditLineAmount = props.orgMeta.allowNegativeBalance
        ? (props.orgMeta.creditLimit ?? 0)
        : 0;
      const effectiveBalance =
        creditLineAmount + walletState.remainingBalanceCents;

      if (effectiveBalance > ALLOWABLE_BALANCE_TO_SKIP_CHECK) {
        // OPTIMISTIC PATH - proceed without waiting for escrow
        if (walletSpanId) {
          this.tracer.setTag(walletSpanId, "execution_mode", "optimistic");
          this.tracer.setTag(
            walletSpanId,
            "effective_balance_cents",
            effectiveBalance
          );
          this.tracer.finishSpan(walletSpanId);
        }
        return ok({
          pendingEscrow,
        });
      }
    }

    // BLOCKING PATH - balance too low, must wait for escrow result
    if (walletSpanId) {
      this.tracer.setTag(walletSpanId, "execution_mode", "blocking");
    }

    const awaitedEscrow = await pendingEscrow;
    if (awaitedEscrow.error) {
      // Trigger auto-topoff check when escrow fails due to insufficient credits
      // This ensures auto-topoff can trigger even when requests are being rejected
      if (awaitedEscrow.error.type === "insufficient_credit_limit") {
        const walletId = this.env.WALLET.idFromName(props.orgId);
        const walletStub = this.env.WALLET.get(walletId);
        this.ctx.waitUntil(
          walletStub.checkAndScheduleAutoTopoffAlarm(props.orgId)
        );
      }
      if (walletSpanId) {
        this.tracer.setError(walletSpanId, awaitedEscrow.error.message);
        this.tracer.finishSpan(walletSpanId);
      }
      return err(awaitedEscrow.error);
    }
    // Finish wallet span with success tags
    if (walletSpanId) {
      this.tracer.setTag(
        walletSpanId,
        "escrow_id",
        awaitedEscrow.data.reservedEscrowId
      );
      this.tracer.finishSpan(walletSpanId);
    }

    // Wrap the already-resolved result back in a promise for consistent return type
    return ok({
      pendingEscrow: Promise.resolve(awaitedEscrow),
    });
  }

  async execute(props: ExecutorProps): Promise<Result<Response, AttemptError>> {
    const { endpoint, providerKey } = props.attempt;

    let escrowInfo: EscrowInfo | undefined;
    let ptbSpanId: string | null = null;

    // Start PTB span for PTB requests
    if (props.attempt.authType === "ptb" && endpoint.ptbEnabled) {
      ptbSpanId = props.traceContext?.sampled
        ? this.tracer.startSpan(
            "ai_gateway.ptb",
            `${props.requestWrapper.getMethod()} ${redactSecretsFromUrl(props.requestWrapper.getUrl())}`,
            "ai-gateway-ptb",
            {
              provider: endpoint.provider,
              model: endpoint.providerModelId,
              http_method: props.requestWrapper.getMethod(),
            },
            props.traceContext
          )
        : null;
    }

    // Reserve escrow if needed (PTB only)
    if (props.attempt.authType === "ptb" && endpoint.ptbEnabled) {
      const ptbCheck = await this.PTBPreCheck({
        ...props,
      });

      if (isErr(ptbCheck)) {
        // Finish PTB span with error
        if (ptbSpanId) {
          this.tracer.setError(ptbSpanId, ptbCheck.error.message);
          this.tracer.finishSpan(ptbSpanId, {
            http_status_code: ptbCheck.error.statusCode?.toString(),
          });
        }
        return err(ptbCheck.error);
      }

      escrowInfo = {
        escrow: ptbCheck.data.pendingEscrow,
        endpoint: endpoint,
      };
    }

    const result = await this.executeRequestWithProvider(
      endpoint,
      providerKey,
      props.parsedBody,
      props.requestParams,
      props.requestWrapper,
      props.orgId,
      props.forwarder,
      escrowInfo,
      props.metrics,
      props.attempt.plugins,
      props.traceContext
    );

    // If error, cancel escrow and return the error
    if (isErr(result)) {
      if (escrowInfo) {
        // Need to await the pending escrow to get escrowId for cancellation
        this.ctx.waitUntil(
          escrowInfo.escrow.then((escrowResult) => {
            if (escrowResult.data) {
              return this.cancelEscrow(
                escrowResult.data.reservedEscrowId,
                props.orgId
              );
            }
          })
        );
      }

      // Finish PTB span with error
      if (ptbSpanId) {
        this.tracer.setError(ptbSpanId, result.error.message);
        this.tracer.finishSpan(ptbSpanId, {
          http_status_code: result.error.statusCode?.toString(),
        });
      }

      return result;
    }

    // Success - finish PTB span
    if (ptbSpanId) {
      this.tracer.finishSpan(ptbSpanId, {
        http_status_code: result.data.status.toString(),
      });
    }

    return result;
  }

  private async executeRequestWithProvider(
    endpoint: Endpoint,
    providerKey: ProviderKey,
    parsedBody: any,
    requestParams: RequestParams,
    requestWrapper: RequestWrapper,
    orgId: string,
    forwarder: (
      targetBaseUrl: string | null,
      escrowInfo?: EscrowInfo
    ) => Promise<Response>,
    escrowInfo: EscrowInfo | undefined,
    metrics: GatewayMetrics,
    plugins?: Plugin[],
    traceContext?: TraceContext | null
  ): Promise<Result<Response, AttemptError>> {
    const bodyMapping =
      endpoint.userConfig.gatewayMapping ||
      requestWrapper.heliconeHeaders.gatewayConfig.bodyMapping;
    try {
      const bodyResult = await buildRequestBody(endpoint, {
        parsedBody,
        bodyMapping: bodyMapping,
        toAnthropic: (body, modelId, options) =>
          toAnthropic(body, modelId, plugins, options),
        toChatCompletions: (body) => toChatCompletions(body),
      });

      if (isErr(bodyResult) || !bodyResult.data) {
        return err({
          type: "request_failed",
          message: bodyResult.error || "Failed to build request body",
          statusCode: 400,
        });
      }

      requestParams.apiKey = providerKey.decrypted_provider_key;
      const urlResult = buildEndpointUrl(endpoint, requestParams);

      if (isErr(urlResult)) {
        return err({
          type: "request_failed",
          message: urlResult.error,
          statusCode: 400,
        });
      }

      const authContext: AuthContext = {
        apiKey: providerKey.decrypted_provider_key,
        secretKey: providerKey.decrypted_provider_secret_key || undefined,
        orgId: orgId,
        bodyMapping: bodyMapping,
        requestMethod: requestWrapper.getMethod(),
        requestUrl: urlResult.data,
        requestBody: bodyResult.data,
      };

      const authResult = await authenticateRequest(
        endpoint,
        authContext,
        this.cacheProvider
      );

      if (authResult.error) {
        return err({
          type: "request_failed",
          message: `Authentication failed: ${authResult.error}`,
          statusCode: 401,
        });
      }

      // Apply headers and body to request wrapper
      requestWrapper.setHeader(
        "Helicone-Auth",
        requestWrapper.getAuthorization() ?? ""
      );
      requestWrapper.resetObject();
      requestWrapper.setUrl(urlResult.data);

      // For AI Gateway: store original OpenAI format before converting to provider format
      // This allows the frontend to use OpenAI format without conversion
      if (endpoint.modelConfig.responseFormat !== "OPENAI") {
        requestWrapper.requestBodyBuffer.setOriginalOpenAIRequest(
          JSON.stringify(parsedBody)
        );
      }

      await requestWrapper.setBody(bodyResult.data);

      // Apply auth headers from provider
      const authHeaders = authResult.data?.headers || {};
      for (const [key, value] of Object.entries(authHeaders)) {
        requestWrapper.setHeader(key, value);
      }

      // resetObject() restored the caller's original headers, so Authorization
      // / x-api-key may still hold the caller's Helicone API key. Only the
      // credential headers the provider's authenticate() produced may go out;
      // drop every other credential header (e.g. Authorization for Anthropic,
      // Azure and Google, which authenticate with x-api-key / api-key /
      // x-goog-api-key).
      const providerAuthHeaderNames = new Set(
        Object.keys(authHeaders).map((key) => key.toLowerCase())
      );
      for (const credentialHeader of [
        "authorization",
        "x-api-key",
        "api-key",
        "x-goog-api-key",
      ]) {
        if (!providerAuthHeaderNames.has(credentialHeader)) {
          requestWrapper.getHeaders().delete(credentialHeader);
        }
      }

      metrics.markPreRequestEnd();
      metrics.markProviderStart();

      // Start provider request span
      const providerSpanId = traceContext?.sampled
        ? this.tracer.startSpan(
            `ai_gateway.${
              endpoint.ptbEnabled ? "ptb" : "byok"
            }.provider.llm_request`,
            `${endpoint.provider} ${endpoint.providerModelId}`,
            "llm-provider",
            {
              provider: endpoint.provider,
              model: endpoint.providerModelId,
            },
            traceContext
          )
        : null;

      const providerStartTime = Date.now();
      const response = await forwarder(urlResult.data, escrowInfo);
      const providerLatency = Date.now() - providerStartTime;

      metrics.markProviderEnd(response.status);

      // Finish provider span
      if (providerSpanId) {
        this.tracer.setTag(
          providerSpanId,
          "http.status_code",
          response.status.toString()
        );
        this.tracer.setTag(
          providerSpanId,
          "provider.latency_ms",
          providerLatency
        );
        if (!response.ok) {
          this.tracer.setTag(providerSpanId, "error", "true");
        }
        this.tracer.finishSpan(providerSpanId);
      }

      if (!response.ok) {
        // Detect Helicone-generated rate limit responses
        const heliconeError = response.headers.get("X-Helicone-Error");
        const errorMessageResult = await buildErrorMessage(endpoint, response);
        if (isErr(errorMessageResult)) {
          return err({
            type:
              response.status === 429 && heliconeError === "rate_limited"
                ? "rate_limited"
                : "request_failed",
            message: errorMessageResult.error,
            statusCode: response.status,
          });
        }

        return err({
          type:
            response.status === 429 && heliconeError === "rate_limited"
              ? "rate_limited"
              : "request_failed",
          message: errorMessageResult.data.message,
          statusCode: response.status,
          details: errorMessageResult.data.details,
        });
      }

      return ok(response);
    } catch (error) {
      return err({
        type: "request_failed",
        message: error instanceof Error ? error.message : "Unknown error",
        statusCode: 500,
      });
    }
  }

  private async reserveEscrow(
    attempt: Attempt,
    requestId: string,
    orgId: string,
    orgMeta: {
      allowNegativeBalance: boolean;
      creditLimit: number;
    }
  ): Promise<
    Result<{ escrowId: string }, { statusCode?: number; message: string }>
  > {
    const { endpoint } = attempt;

    // Calculate max cost using first pricing tier
    const firstTierPricing = endpoint.pricing?.[0];
    if (
      !firstTierPricing ||
      !endpoint.contextLength ||
      !endpoint.maxCompletionTokens ||
      firstTierPricing.input === 0 ||
      firstTierPricing.output === 0
    ) {
      return err({
        message: `Cost not supported for ${endpoint.provider}/${endpoint.providerModelId}`,
      });
    }

    const maxPromptCost = endpoint.contextLength * firstTierPricing.input;
    const maxCompletionCost =
      endpoint.maxCompletionTokens * firstTierPricing.output;
    const worstCaseCost = maxPromptCost + maxCompletionCost;

    if (worstCaseCost <= 0) {
      return err({
        message: `Invalid cost calculation for ${endpoint.provider}/${endpoint.providerModelId}`,
      });
    }

    try {
      if (await walletOnExperiential(this.env.WALLET_KV, orgId)) {
        const here = await this.reserveOnExperiential(orgId, worstCaseCost);
        if (here !== null) {
          return here;
        }
      }
      const walletId = this.env.WALLET.idFromName(orgId);
      const walletStub = this.env.WALLET.get(walletId);

      const escrowResult = await walletStub.reserveCostInEscrow(
        orgId,
        requestId,
        worstCaseCost,
        {
          enabled: orgMeta.allowNegativeBalance,
          limit: orgMeta.creditLimit,
        }
      );

      if (isErr(escrowResult)) {
        // The wallet moved while this isolate's home cache said otherwise.
        if (escrowResult.error.message === WALLET_MOVED) {
          markHome(orgId, true);
          // Both sides can say "the other" for the moment between the wallet
          // refusing escrows and Experiential booking its opening (one
          // forward): wait it out instead of failing the request.
          for (let attempt = 0; attempt < MOVE_WAIT_ATTEMPTS; attempt++) {
            const moved = await this.reserveOnExperiential(orgId, worstCaseCost);
            if (moved !== null) {
              return moved;
            }
            await new Promise((resolve) => setTimeout(resolve, MOVE_WAIT_MS));
          }
          return err({ statusCode: 503, message: "The wallet is moving; retry the request" });
        }
        return err({
          statusCode: escrowResult.error.statusCode,
          message: escrowResult.error.message,
        });
      }

      return ok(escrowResult.data);
    } catch (error) {
      return err({
        message:
          error instanceof Error ? error.message : "Unknown escrow error",
      });
    }
  }

  // The worst case is held in cents, exactly as the wallet's escrow holds it,
  // plus the wallet's one-cent minimum reserve. Null: the wallet is not on
  // Experiential's ledger (handed back), so Helicone's wallet decides.
  private async reserveOnExperiential(
    orgId: string,
    worstCaseCents: number
  ): Promise<Result<
    { escrowId: string },
    { statusCode?: number; message: string }
  > | null> {
    const pool = leasePool(this.env);
    const worstNano = Math.ceil((worstCaseCents + 1) * NANO_PER_CENT);
    const outcome = await pool.reserve(orgId, worstNano);
    switch (outcome.kind) {
      case "reserved":
        return ok({ escrowId: outcome.reservation.escrowId });
      case "refused":
        return err({ statusCode: outcome.statusCode, message: outcome.message });
      case "not_here":
        markHome(orgId, false);
        return null;
    }
  }

  private async cancelEscrow(escrowId: string, orgId: string): Promise<void> {
    const pool = leasePool(this.env);
    if (pool.isOurs(escrowId)) {
      await pool.cancel(escrowId);
      return;
    }
    try {
      const walletId = this.env.WALLET.idFromName(orgId);
      const walletStub = this.env.WALLET.get(walletId);
      await walletStub.cancelEscrow(escrowId);
    } catch (error) {
      console.error(`Failed to cancel escrow ${escrowId}:`, error);
    }
  }
}
