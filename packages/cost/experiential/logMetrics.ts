/**
 * The request_response_rmt numbers jawn's log consumer derived, computed in the
 * worker instead (jawn's consumers are retired with the move onto Experiential's
 * capture pipeline).
 *
 * Same order and same sources as jawn's RequestBodyHandler, ResponseBodyHandler
 * and LoggingHandler:
 *   - model: gateway model, else calculateModel(override, response, request, path);
 *     non-LLM async logs name tool:/data:/vector_db/assistant-call;
 *   - usage: the registry usage processor (OpenAI processor on the AI Gateway)
 *     first, the legacy parse (the worker's own stream parsers) as fallback,
 *     through the shared token accounting in @helicone-package/cost;
 *   - cost: the registry breakdown; on an AI Gateway request zero when the
 *     registry cannot price it; otherwise the legacy cost registry. In USD,
 *     then times COST_PRECISION_MULTIPLIER (1e9), i.e. nano-USD.
 */
import { getUsageProcessor } from "../usage/getUsageProcessor";
import { OpenAIUsageProcessor } from "../usage/openAIUsageProcessor";
import { IUsageProcessor } from "../usage/IUsageProcessor";
import type { ModelUsage } from "../usage/types";
import {
  COST_PRECISION_MULTIPLIER,
  modelCost,
  modelCostBreakdownFromRegistry,
} from "../costCalc";
import { heliconeProviderToModelProviderName } from "../models/provider-helpers";
import type { ModelProviderName } from "../models/providers";
import {
  LegacyTokenUsage,
  getCompletionAudioTokens,
  getCompletionTokens,
  getPromptAudioTokens,
  getPromptCacheReadTokens,
  getPromptCacheWriteTokens,
  getPromptTokens,
  getReasoningTokens,
} from "../usage/tokenAccounting";
import { Provider } from "@helicone-package/llm-mapper/types";

export interface LogUsage {
  prompt_tokens: number;
  completion_tokens: number;
  prompt_cache_read_tokens: number;
  prompt_cache_write_tokens: number;
  prompt_audio_tokens: number;
  completion_audio_tokens: number;
  reasoning_tokens: number;
}

export interface LegacyParsedResponse {
  model?: string;
  prompt_tokens?: number;
  completion_tokens?: number;
  prompt_cache_write_tokens?: number;
  prompt_cache_read_tokens?: number;
  prompt_audio_tokens?: number;
  completion_audio_tokens?: number;
}

export interface LogMetricsInput {
  requestText: string | null;
  responseText: string;
  isStream: boolean;
  provider: Provider;
  path: string;
  targetUrl: string;
  modelOverride?: string;
  gatewayProvider?: ModelProviderName;
  gatewayModel?: string;
  providerModelId?: string;
  requestReferrer?: string | null;
  // The worker's legacy parse of the response (streams included).
  legacy: LegacyParsedResponse | null;
}

export interface LogMetrics {
  model: string;
  usage: LogUsage;
  costNanoUsd: number;
}

const atLeastZero = (value: number | null | undefined): number =>
  Math.max(0, Math.round(value ?? 0));

function tryJson(text: string | null): unknown {
  if (text === null) {
    return undefined;
  }
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/** jawn's ResponseBodyHandler.getModelFromPath. */
export function modelFromPath(path: string): string {
  for (const pattern of [
    /\/engines\/([^/]+)/,
    /models\/([^/:]+)/,
    /\/model\/([^/:]+)/,
  ]) {
    const match = path.match(pattern);
    if (match && match[1]) {
      return match[1];
    }
  }
  return "";
}

/** jawn's RequestBodyHandler request model, including the non-LLM names. */
export function requestModel(
  body: unknown,
  targetUrl: string,
): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const record = body as Record<string, unknown>;
  if (record._type === "vector_db") {
    return "vector_db";
  }
  if (record._type === "tool") {
    return `tool:${String(record.toolName)}`;
  }
  if (record._type === "data") {
    return `data:${String(record.name)}`;
  }
  if (typeof record.model === "string" && record.model) {
    return record.model;
  }
  if (targetUrl.toLowerCase().includes("firecrawl")) {
    try {
      const parts = new URL(targetUrl).pathname
        .replace(/\/$/, "")
        .split("/")
        .filter(Boolean);
      return `firecrawl/${parts.length > 0 ? parts[parts.length - 1] : null}`;
    } catch {
      return undefined;
    }
  }
  if ("assistant_id" in record || "thread_id" in record) {
    return "assistant-call";
  }
  return undefined;
}

/** jawn's getModelFromResponse. */
export function responseModel(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null) {
    return undefined;
  }
  const record = body as Record<string, any>;
  return (
    record.model ??
    record.body?.model ??
    record.body?.modelVersion ??
    record.providerMetadata?.gateway?.routing?.originalModelId ??
    undefined
  );
}

/** jawn's calculateModel: the first non-empty of override, response, request, path. */
export function calculateModel(
  request?: string,
  response?: string,
  override?: string,
  path?: string,
): string {
  return override || response || request || path || "";
}

async function registryUsage(
  input: LogMetricsInput,
  model: string,
): Promise<{
  usage: ModelUsage | undefined;
  provider: ModelProviderName | null;
}> {
  const isAIGateway = input.requestReferrer === "ai-gateway";
  const provider =
    input.gatewayProvider ??
    heliconeProviderToModelProviderName(input.provider);
  if (!provider || !input.responseText) {
    return { usage: undefined, provider };
  }
  const processor: IUsageProcessor | null = isAIGateway
    ? new OpenAIUsageProcessor()
    : getUsageProcessor(provider);
  if (!processor) {
    return { usage: undefined, provider };
  }
  try {
    const parsed = await processor.parse({
      responseBody: input.responseText,
      isStream: input.isStream,
      model,
    });
    return {
      usage: parsed.error === null ? (parsed.data ?? undefined) : undefined,
      provider,
    };
  } catch {
    return { usage: undefined, provider };
  }
}

/** Every rmt number of one finished request, as jawn would have written it. */
export async function computeLogMetrics(
  input: LogMetricsInput,
): Promise<LogMetrics> {
  const requestBody = tryJson(input.requestText);
  const responseBody = tryJson(input.responseText);
  const derived = calculateModel(
    requestModel(requestBody, input.targetUrl),
    input.legacy?.model ?? responseModel(responseBody),
    input.modelOverride,
    modelFromPath(input.path),
  );
  const model = input.gatewayModel ?? derived ?? "";

  const { usage, provider } = await registryUsage(input, derived);
  const legacy: LegacyTokenUsage = {
    promptTokens: input.legacy?.prompt_tokens,
    completionTokens: input.legacy?.completion_tokens,
    promptCacheWriteTokens: input.legacy?.prompt_cache_write_tokens,
    promptCacheReadTokens: input.legacy?.prompt_cache_read_tokens,
    promptAudioTokens: input.legacy?.prompt_audio_tokens,
    completionAudioTokens: input.legacy?.completion_audio_tokens,
  };
  const tokens: LogUsage = {
    prompt_tokens: atLeastZero(getPromptTokens(usage, legacy)),
    completion_tokens: atLeastZero(getCompletionTokens(usage, legacy)),
    prompt_cache_read_tokens: atLeastZero(
      getPromptCacheReadTokens(usage, legacy),
    ),
    prompt_cache_write_tokens: atLeastZero(
      getPromptCacheWriteTokens(usage, legacy),
    ),
    prompt_audio_tokens: atLeastZero(getPromptAudioTokens(usage, legacy)),
    completion_audio_tokens: atLeastZero(
      getCompletionAudioTokens(usage, legacy),
    ),
    reasoning_tokens: atLeastZero(getReasoningTokens(usage)),
  };

  let breakdownCost: number | undefined;
  if (usage && provider) {
    const providerModelId =
      input.providerModelId ??
      (input.requestReferrer !== "ai-gateway" ? derived : "") ??
      "";
    breakdownCost =
      modelCostBreakdownFromRegistry({
        modelUsage: usage,
        providerModelId,
        provider,
      })?.totalCost ?? undefined;
  }
  let costUsd: number;
  if (input.providerModelId) {
    costUsd = breakdownCost ?? 0;
  } else {
    costUsd =
      breakdownCost ??
      modelCost({
        model: derived,
        provider: input.provider ?? "",
        sum_prompt_tokens: tokens.prompt_tokens,
        prompt_cache_write_tokens: tokens.prompt_cache_write_tokens,
        prompt_cache_read_tokens: tokens.prompt_cache_read_tokens,
        prompt_audio_tokens: tokens.prompt_audio_tokens,
        sum_completion_tokens: tokens.completion_tokens,
        completion_audio_tokens: tokens.completion_audio_tokens,
        prompt_cache_write_5m: 0,
        prompt_cache_write_1h: 0,
      });
  }
  return {
    model,
    usage: tokens,
    costNanoUsd: Math.max(
      0,
      Math.round((costUsd ?? 0) * COST_PRECISION_MULTIPLIER),
    ),
  };
}
