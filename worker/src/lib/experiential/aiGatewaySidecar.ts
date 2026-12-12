/**
 * Experiential's AI-gateway sidecar: Helicone's own AI Gateway steps as pure
 * HTTP routes on the proxy pod's loopback.
 *
 * Experiential serves ai-gateway.helicone.ai from its Helicone proxy service.
 * Its Python layer (platform `explabs/helicone/ai_gateway_router/`) runs the
 * fallback loop, the wallet lease and the dispatch; every decision Helicone's
 * worker makes about routing, request building, response mapping and error
 * summaries comes from these routes, which call the SAME functions
 * SimpleAIGateway and AttemptExecutor call (gatewayPure.ts, AttemptBuilder,
 * buildProviderRequest, providerErrorToAttemptError, worstCaseCostUsd,
 * aiGatewayModelsResponse). Design: helicone-exports/migration/ai-gateway-design.md.
 *
 * Routes (JSON in, JSON out, except /map which streams):
 * - POST /ai-gateway/plan       parse the body and build the ordered attempts
 * - POST /ai-gateway/gate       one attempt's gates and the context_editing strip
 * - POST /ai-gateway/hold       a PTB attempt's worst-case cost (USD)
 * - POST /ai-gateway/cost       an attempt's actual cost (USD) from its raw answer
 *                               (ProxyForwarder's PTB settle; moves to the proxy
 *                               service's log builder /price once it serves it)
 * - POST /ai-gateway/build      one attempt's provider URL, body and credential headers
 * - POST /ai-gateway/attempt-error  a provider's non-2xx answer as an AttemptError
 * - POST /ai-gateway/summarize  the all-attempts-failed status, message and code
 * - POST /ai-gateway/map        a successful answer in the caller's format (streaming)
 * - GET  /ai-gateway/models     GET /v1/models
 *
 * Secrets: only /build receives a provider secret, for the one attempt it
 * builds, and answers the credential headers. Nothing is logged or kept.
 */
import { AttemptBuilder } from "../ai-gateway/AttemptBuilder";
import {
  buildProviderRequest,
  providerErrorToAttemptError,
  worstCaseCostUsd,
} from "../ai-gateway/providerRequest";
import {
  gateGatewayAttempt,
  mapGatewayResponse,
  prepareGatewayBody,
  requiresReasoningOptions,
  summarizeGatewayErrors,
} from "../ai-gateway/gatewayPure";
import { Attempt, AttemptError, DisallowListEntry } from "../ai-gateway/types";
import { gatewayAttemptCostUsd } from "../ai-gateway/attemptCost";
import { getUsageProcessor } from "@helicone-package/cost/usage/getUsageProcessor";
import { ProviderKey } from "../db/ProviderKeysStore";
import type { ProviderKeysManager } from "../managers/ProviderKeysManager";
import { chooseProviderKey } from "../managers/chooseProviderKey";
import { DataDogTracer } from "../monitoring/DataDogTracer";
import { aiGatewayModelsResponse } from "../ai-gateway/modelsList";
import { tryJSONParse } from "../clients/llmmapper/llmmapper";
import { isErr } from "../util/results";
import { dbProviderToProvider } from "@helicone-package/cost/models/provider-helpers";
import {
  BodyMappingType,
  Endpoint,
  Plugin,
  RequestParams,
} from "@helicone-package/cost/models/types";
import { ModelProviderName } from "@helicone-package/cost/models/providers";
import {
  CacheProvider,
  Result as CacheResult,
  TokenWithTTL,
} from "../../../../packages/common/cache/provider";
import { configurePreviewProviderOrigin } from "../security/previewProviderOrigin";

/** One stored provider key as the planner sees it: metadata, never a secret. */
export interface SidecarKey {
  ref: string;
  org_id: string;
  provider_name: string;
  cuid: string | null;
  auth_type: "key" | "session_token";
  byok_enabled: boolean | null;
  config: unknown;
}

/** The attempt as it travels between the routes (the endpoint is opaque to Python). */
export interface WireAttempt {
  endpoint: Endpoint;
  key_ref: string;
  auth_type: "byok" | "ptb";
  priority: number;
  source: string;
  plugins?: Plugin[];
  provider: string;
  provider_model_id: string;
  response_format: string;
  ptb_enabled: boolean;
}

const BODY_MAPPINGS: ReadonlySet<string> = new Set([
  "OPENAI",
  "NO_MAPPING",
  "RESPONSES",
]);

class SidecarError extends Error {}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

function bodyMapping(value: unknown): BodyMappingType {
  if (typeof value === "string" && BODY_MAPPINGS.has(value)) {
    return value as BodyMappingType;
  }
  throw new SidecarError(
    "body_mapping must be OPENAI, NO_MAPPING or RESPONSES"
  );
}

// The planner's tracer: spans are only opened when a trace is sampled, and
// the sidecar never samples, so finishing a null span is all it is asked.
const QUIET_TRACER = {
  startSpan: () => null,
  finishSpan: () => undefined,
  setTag: () => undefined,
  setError: () => undefined,
} as unknown as DataDogTracer;

// A key's planning stand-in: the connection ref in place of the secret, so
// chooseProviderKey's empty-key sentinel filter keeps it and no secret is
// ever needed to plan.
function plannerKey(key: SidecarKey): ProviderKey | null {
  const provider = dbProviderToProvider(key.provider_name);
  if (!provider) {
    return null;
  }
  return {
    provider,
    org_id: key.org_id,
    decrypted_provider_key: key.ref,
    decrypted_provider_secret_key: null,
    auth_type: key.auth_type,
    byok_enabled: key.byok_enabled,
    config: key.config as ProviderKey["config"],
    cuid: key.cuid,
  };
}

/**
 * The org's keys in the shape ProviderKeysManager hands AttemptBuilder: every
 * key of the org already loaded (the worker's steady state after its key
 * refresh), chosen by Helicone's own chooseProviderKey.
 */
function plannerKeys(keys: SidecarKey[]): ProviderKeysManager {
  const byOrg = new Map<string, ProviderKey[]>();
  for (const key of keys) {
    const planned = plannerKey(key);
    if (planned) {
      const list = byOrg.get(planned.org_id) ?? [];
      list.push(planned);
      byOrg.set(planned.org_id, list);
    }
  }
  return {
    getProviderKeyWithFetch: async (
      provider: ModelProviderName,
      providerModelId: string,
      orgId: string,
      keyCuid?: string
    ) =>
      chooseProviderKey(
        byOrg.get(orgId) ?? [],
        provider,
        providerModelId,
        keyCuid
      ),
  } as unknown as ProviderKeysManager;
}

function hasPromptFields(body: any): boolean {
  return !!(
    body.prompt_id ||
    body.environment ||
    body.version_id ||
    body.inputs
  );
}

function wireAttempt(attempt: Attempt): WireAttempt {
  return {
    endpoint: attempt.endpoint,
    key_ref: attempt.providerKey.decrypted_provider_key,
    auth_type: attempt.authType,
    priority: attempt.priority,
    source: attempt.source,
    plugins: attempt.plugins,
    provider: attempt.endpoint.provider,
    provider_model_id: attempt.endpoint.providerModelId,
    response_format: attempt.endpoint.modelConfig.responseFormat ?? "OPENAI",
    ptb_enabled: attempt.endpoint.ptbEnabled === true,
  };
}

function attemptFrom(wire: WireAttempt, key?: ProviderKey): Attempt {
  return {
    endpoint: wire.endpoint,
    providerKey:
      key ??
      ({
        decrypted_provider_key: wire.key_ref,
      } as ProviderKey),
    authType: wire.auth_type,
    priority: wire.priority,
    source: wire.source,
    plugins: wire.plugins,
  };
}

async function refusal(response: Response): Promise<Response> {
  return json({
    kind: "refusal",
    status: response.status,
    content_type: response.headers.get("content-type"),
    body: await response.text(),
  });
}

/**
 * POST /ai-gateway/plan: SimpleAIGateway's steps 1 to 3 (section 1.3 to 1.5).
 *
 * Body: {org_id, house_org_id, body_mapping, body_text, stripe_customer: bool,
 * keys: SidecarKey[]} where keys hold the org's AND the house org's keys.
 * Answers one of:
 * - {kind: "refusal", status, content_type, body}: Helicone's exact answer.
 * - {kind: "prompt"}: prompt fields that need Helicone's prompt store (the
 *   Python layer relays such a request; section 7).
 * - {kind: "attempts", body, attempts}: the body to send and the ordered attempts.
 */
async function plan(input: any): Promise<Response> {
  const mapping = bodyMapping(input.body_mapping);
  const parsedBody: any = tryJSONParse(String(input.body_text ?? "{}"));
  if (
    parsedBody &&
    hasPromptFields(parsedBody) &&
    (!parsedBody.model || mapping !== "NO_MAPPING")
  ) {
    return json({ kind: "prompt" });
  }
  const prepared = prepareGatewayBody(parsedBody, mapping);
  if (isErr(prepared)) {
    return refusal(prepared.error);
  }
  const { modelStrings, plugins, globalIgnoreProviders } = prepared.data;
  const body = prepared.data.body;
  if (!requiresReasoningOptions(body.model)) {
    delete body.reasoning_options;
  }
  const builder = new AttemptBuilder(
    plannerKeys(input.keys ?? []),
    { HELICONE_ORG_ID: String(input.house_org_id) } as Env,
    QUIET_TRACER,
    null
  );
  let attempts = await builder.buildAttempts(
    modelStrings,
    String(input.org_id),
    mapping,
    plugins,
    globalIgnoreProviders
  );
  if (input.stripe_customer === true) {
    attempts = attempts.filter((a) => a.endpoint.provider !== "helicone");
  }
  return json({ kind: "attempts", body, attempts: attempts.map(wireAttempt) });
}

/** POST /ai-gateway/gate: {attempt, body, body_mapping, disallow} -> {error, body}. */
function gate(input: any): Response {
  const result = gateGatewayAttempt(
    attemptFrom(input.attempt),
    input.body,
    bodyMapping(input.body_mapping),
    (input.disallow ?? []) as DisallowListEntry[]
  );
  return json(result);
}

/** POST /ai-gateway/hold: {endpoint} -> {worst_case_usd} or {error}. */
function hold(input: any): Response {
  const result = worstCaseCostUsd(input.endpoint as Endpoint);
  if (isErr(result)) {
    return json({ error: result.error });
  }
  return json({ worst_case_usd: result.data });
}

// The provider-token cache (Vertex OAuth access tokens) Helicone keeps in its
// secure KV: here per process and in memory only, keyed as Helicone keys it,
// honoring each token's own expiry.
class MemoryTokenCache implements CacheProvider {
  private readonly tokens = new Map<
    string,
    { value: unknown; expiresAt: number }
  >();

  async getAndStoreToken<T, K>(
    key: string,
    fn: () => Promise<CacheResult<TokenWithTTL<T>, K>>
  ): Promise<CacheResult<T, K>> {
    const cached = this.tokens.get(key);
    if (cached && cached.expiresAt > Date.now()) {
      return { data: cached.value as T, error: null };
    }
    const result = await fn();
    if (result.error !== null || result.data === null) {
      return { data: null, error: result.error };
    }
    this.tokens.set(key, {
      value: result.data.value,
      expiresAt: result.data.expiresAt,
    });
    return { data: result.data.value, error: null };
  }
}

const AUTH_CACHE = new MemoryTokenCache();

/**
 * POST /ai-gateway/build: AttemptExecutor's request building for one attempt.
 *
 * Body: {attempt, key: {secret, secret2, auth_type, byok_enabled, config,
 * cuid, provider_name, org_id}, body, body_mapping, method, org_id,
 * is_streaming}. Answers {error: AttemptError} or {url, body, auth_headers,
 * original_openai_request}. A thrown error is the executor's 500.
 */
async function build(input: any): Promise<Response> {
  const wire = input.attempt as WireAttempt;
  const key = input.key;
  const provider =
    dbProviderToProvider(String(key.provider_name)) ??
    (wire.provider as ModelProviderName);
  const providerKey: ProviderKey = {
    provider,
    org_id: String(key.org_id),
    decrypted_provider_key: String(key.secret ?? ""),
    decrypted_provider_secret_key:
      key.secret2 === null || key.secret2 === undefined
        ? null
        : String(key.secret2),
    auth_type: key.auth_type,
    byok_enabled: key.byok_enabled ?? null,
    config: key.config ?? null,
    cuid: key.cuid ?? null,
  };
  const endpoint = wire.endpoint;
  const mapping =
    endpoint.userConfig?.gatewayMapping || bodyMapping(input.body_mapping);
  const requestParams: RequestParams = {
    isStreaming: input.is_streaming === true,
    bodyMapping: bodyMapping(input.body_mapping),
  };
  try {
    const prepared = await buildProviderRequest(
      endpoint,
      providerKey,
      input.body,
      mapping,
      requestParams,
      String(input.method ?? "POST"),
      String(input.org_id),
      wire.plugins,
      AUTH_CACHE
    );
    if (isErr(prepared)) {
      return json({ error: prepared.error });
    }
    return json({
      url: prepared.data.url,
      body: prepared.data.body,
      auth_headers: prepared.data.authHeaders,
      original_openai_request:
        endpoint.modelConfig.responseFormat !== "OPENAI"
          ? JSON.stringify(input.body)
          : null,
    });
  } catch (error) {
    const attemptError: AttemptError = {
      type: "request_failed",
      message: error instanceof Error ? error.message : "Unknown error",
      statusCode: 500,
    };
    return json({ error: attemptError });
  }
}

/**
 * POST /ai-gateway/cost: {provider, provider_model_id, raw_response,
 * is_stream} -> {cost_usd, usage} (null when Helicone prices nothing).
 */
async function cost(input: any): Promise<Response> {
  const provider = input.provider as ModelProviderName;
  const model = String(input.provider_model_id);
  const raw = String(input.raw_response ?? "");
  const isStream = input.is_stream === true;
  const value = await gatewayAttemptCostUsd(provider, model, raw, isStream);
  // The usage Helicone priced it from (the same processor), for the record.
  const processor = getUsageProcessor(provider);
  const usage = processor
    ? (await processor.parse({ responseBody: raw, isStream, model })).data
    : null;
  return json({ cost_usd: value ?? null, usage: usage ?? null });
}

/** POST /ai-gateway/attempt-error: {endpoint, status, headers, body} -> AttemptError. */
async function attemptError(input: any): Promise<Response> {
  const response = new Response(String(input.body ?? ""), {
    status: Number(input.status),
    headers: (input.headers ?? {}) as Record<string, string>,
  });
  return json(
    await providerErrorToAttemptError(input.endpoint as Endpoint, response)
  );
}

/**
 * POST /ai-gateway/summarize: {errors} -> {statusCode, message, code, body,
 * log_body}: the all-attempts-failed summary and errorForwarder's envelope,
 * as the caller gets it (`body`, with `param: null`) and as it is logged
 * (`log_body`, without).
 */
function summarize(input: any): Response {
  const errors = (input.errors ?? []) as AttemptError[];
  const { statusCode, message, code } = summarizeGatewayErrors(errors);
  return json({
    statusCode,
    message,
    code,
    body: JSON.stringify({
      success: false,
      error: { code, message, details: errors, param: null },
    }),
    log_body: JSON.stringify({
      success: false,
      error: { code, message, details: errors },
    }),
  });
}

/**
 * POST /ai-gateway/map: the provider's successful answer, streamed in, mapped
 * by Helicone's mapResponse, streamed out.
 *
 * The provider's status and headers travel in `x-aigw-status` and
 * `x-aigw-headers` (JSON object); the attempt in `x-aigw-attempt` (JSON) and
 * the body mapping in `x-aigw-body-mapping`. The answer carries the mapped
 * status in `x-aigw-status`, the mapped headers in `x-aigw-headers`, and
 * `x-aigw-mapped: 0` when Helicone's mapper failed and returned the
 * provider's answer as it was.
 */
async function map(request: Request): Promise<Response> {
  const status = Number(request.headers.get("x-aigw-status") ?? "200");
  const headers = JSON.parse(request.headers.get("x-aigw-headers") ?? "{}");
  const wire = JSON.parse(request.headers.get("x-aigw-attempt") ?? "null");
  if (!wire) {
    throw new SidecarError("x-aigw-attempt is required");
  }
  const mapping = bodyMapping(request.headers.get("x-aigw-body-mapping"));
  const upstream = new Response(request.body, { status, headers });
  const mapped = await mapGatewayResponse(attemptFrom(wire), upstream, mapping);
  const result = isErr(mapped) ? upstream : mapped.data;
  const outHeaders: Record<string, string> = {};
  result.headers.forEach((value, name) => {
    outHeaders[name] = value;
  });
  return new Response(result.body, {
    status: 200,
    headers: {
      "x-aigw-status": String(result.status),
      "x-aigw-headers": JSON.stringify(outHeaders),
      "x-aigw-mapped": isErr(mapped) ? "0" : "1",
    },
  });
}

/**
 * Route one sidecar request; null when the path is not an AI-gateway route
 * (so a host sidecar can mount these beside its own routes).
 */
export async function handleAiGatewaySidecar(
  request: Request,
  env: Record<string, string | undefined> = {}
): Promise<Response | null> {
  const path = new URL(request.url).pathname;
  if (!path.startsWith("/ai-gateway/")) {
    return null;
  }
  configurePreviewProviderOrigin(env as any);
  try {
    if (request.method === "GET" && path === "/ai-gateway/models") {
      return aiGatewayModelsResponse();
    }
    if (request.method !== "POST") {
      return json({ error: "method not allowed" }, 405);
    }
    if (path === "/ai-gateway/map") {
      return await map(request);
    }
    const input = await request.json();
    switch (path) {
      case "/ai-gateway/plan":
        return await plan(input);
      case "/ai-gateway/gate":
        return gate(input);
      case "/ai-gateway/hold":
        return hold(input);
      case "/ai-gateway/cost":
        return await cost(input);
      case "/ai-gateway/build":
        return await build(input);
      case "/ai-gateway/attempt-error":
        return await attemptError(input);
      case "/ai-gateway/summarize":
        return summarize(input);
      default:
        return json({ error: "not found" }, 404);
    }
  } catch (error) {
    if (error instanceof SidecarError || error instanceof SyntaxError) {
      return json({ error: error.message }, 400);
    }
    throw error;
  }
}
