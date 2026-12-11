import { Endpoint, Plugin } from "@helicone-package/cost/models/types";
import { ProviderKey } from "../db/ProviderKeysStore";
import { ModelProviderName } from "@helicone-package/cost/models/providers";
import { Result } from "../util/results";

export interface Attempt {
  endpoint: Endpoint;
  providerKey: ProviderKey;
  authType: "byok" | "ptb";
  priority: number;
  source: string;
  plugins?: Plugin[];
  // Set when the attempt is forwarded to its provider (SimpleAIGateway): its
  // order and whether it turned out to be the final attempt of the request.
  finality?: AttemptFinality;
}

/**
 * Whether a forwarded AI Gateway attempt was the final one of its request.
 *
 * Helicone logs one request_response_rmt row per forwarded attempt under one
 * request id; Experiential keeps the final attempt as the request and earlier
 * ones in their own table, so each log says which it is. Resolved false when the
 * gateway forwards a later attempt, true when the gateway returns.
 */
export class AttemptFinality {
  readonly index: number;
  readonly final: Promise<boolean>;
  private settle!: (final: boolean) => void;
  private settled = false;

  constructor(index: number) {
    this.index = index;
    this.final = new Promise<boolean>((resolve) => {
      this.settle = resolve;
    });
  }

  resolve(final: boolean): void {
    if (!this.settled) {
      this.settled = true;
      this.settle(final);
    }
  }
}

export interface DisallowListEntry {
  provider: string;
  model: string;
}

export type PendingEscrow = Promise<
  Result<
    {
      reservedEscrowId: string;
    },
    AttemptError
  >
>;

// For backwards compatibility
export interface EscrowInfo {
  escrow: PendingEscrow;
  endpoint: Endpoint;
}

// Error type matching the old aiGateway pattern
export type AttemptError = {
  type:
    | "invalid_format"
    | "missing_provider_key"
    | "request_failed"
    | "rate_limited"
    | "invalid_prompt"
    | "model_not_supported"
    | "insufficient_credit_limit"
    | "disallowed";
  message: string;
  statusCode: number;
  source?: string;
  details?: any;
};
