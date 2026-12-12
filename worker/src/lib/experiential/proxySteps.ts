/**
 * Pure steps of the worker's request handling that Experiential's Helicone
 * proxy service runs through Helicone's own code (the log builder's HTTP
 * service exposes them). None of them makes an outbound call or holds a
 * credential: the proxy sends header values of credentials as the placeholder
 * SECRET_PLACEHOLDER and substitutes the real values itself.
 *
 * - promptStrip: RequestWrapper.unsafeGetBodyText (body overrides, then the
 *   legacy-prompt JSX strip), the body the worker forwards.
 * - generateValidate / generatePlan: the generate route (generateRouter.ts)
 *   up to the provider call, split around the two reads the proxy makes (the
 *   caller's org, the prompt version).
 * - llmmapper*: the /oai2ant conversion (clients/llmmapper), request body,
 *   non-streamed answer, streamed answer and its headers.
 */
import { autoFillInputs } from "@helicone/prompts";
import { LLMRequestBody } from "@helicone-package/llm-mapper/types";
import { toAnthropic } from "@helicone-package/llm-mapper/transform/providers/openai/request/toAnthropic";
import { RequestWrapper } from "../RequestWrapper";
import {
  addChatMessagesToTemplate,
  createErrorResponse,
  GenerateParams,
  getPromptVersion,
  getProviderConfig,
  PromptMetadata,
  validateGenerateParams,
} from "../../routers/generateRouter";
import { tryJSONParse } from "../clients/llmmapper/llmmapper";
import { ant2oaiResponse } from "../clients/llmmapper/router/oai2ant/nonStream";
import {
  ant2oaiStream,
  ant2oaiStreamResponse,
} from "../clients/llmmapper/router/oai2ant/stream";

export const SECRET_PLACEHOLDER = "__explabs_secret__";

export interface RequestFacts {
  url: string;
  method: string;
  headers: [string, string][];
  body: string | null;
}

export interface Composed {
  status: number;
  headers: [string, string][];
  body: string;
}

function builderEnv(): Env {
  return {
    DATADOG_ENABLED: "false",
    VAULT_ENABLED: "false",
    VALHALLA_URL: "",
    S3_ENABLED: "true",
  } as unknown as Env;
}

async function wrap(input: RequestFacts): Promise<RequestWrapper> {
  const method = input.method.toUpperCase();
  const created = await RequestWrapper.create(
    new Request(input.url, {
      method,
      headers: new Headers(input.headers),
      body:
        method === "GET" || method === "HEAD"
          ? undefined
          : (input.body ?? undefined),
    }),
    builderEnv()
  );
  if (created.error !== null) {
    throw new WrapperRefused(String(created.error));
  }
  return created.data;
}

// RequestWrapper.create's error result: the worker answers handleError(string),
// which carries no message suffix (only an Error's message is appended).
export class WrapperRefused extends Error {}

async function composed(response: Response): Promise<Composed> {
  return {
    status: response.status,
    headers: [...response.headers.entries()],
    body: await response.text(),
  };
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

// -- legacy prompt templates -------------------------------------------------

// thrown: an Error the worker's top-level handleError receives (its message);
// refused: RequestWrapper.create's error string (handleError of a string).
export type StripAnswer =
  | { body: string }
  | { thrown: string }
  | { refused: string };

/** The body the worker forwards (unsafeGetBodyText), or what it throws. */
export async function promptStrip(input: RequestFacts): Promise<StripAnswer> {
  try {
    const wrapper = await wrap(input);
    return { body: await wrapper.unsafeGetBodyText() };
  } catch (error) {
    if (error instanceof WrapperRefused) {
      return { refused: error.message };
    }
    return { thrown: message(error) };
  }
}

// -- generate.helicone.ai -----------------------------------------------------

export interface GenerateValidateInput extends RequestFacts {
  // The caller's authentication outcome (requestWrapper.auth, then
  // getAuthParams), decided by the proxy; null when it passed.
  auth: { code: "auth_error" | "org_error"; message: string } | null;
}

export type GenerateValidateAnswer =
  | { refusal: Composed }
  | { params: GenerateParams };

/** generateHandler steps 1 and 2: the auth refusal, then the parameters. */
export async function generateValidate(
  input: GenerateValidateInput
): Promise<GenerateValidateAnswer> {
  try {
    if (input.auth !== null) {
      return {
        refusal: await composed(
          createErrorResponse(input.auth.message, input.auth.code, 401)
        ),
      };
    }
    const wrapper = await wrap(input);
    const rawBody = await wrapper.unsafeGetJson<Record<string, unknown>>();
    const result = validateGenerateParams(rawBody);
    if (!result.success) {
      return {
        refusal: await composed(
          createErrorResponse("Invalid parameters", "invalid_parameters", 400, {
            errors: result.error.format(),
            received: rawBody,
          })
        ),
      };
    }
    return { params: result.data };
  } catch (error) {
    return { refusal: await generateCaught(error) };
  }
}

async function generateCaught(error: unknown): Promise<Composed> {
  return composed(
    createErrorResponse(
      error instanceof Error ? error.message : "An unexpected error occurred",
      "internal_server_error",
      500
    )
  );
}

export interface PromptVersionRow {
  id: string;
  metadata: unknown;
  helicone_template: unknown;
  [column: string]: unknown;
}

// What the proxy read for getPromptVersion's query: the version row, no row,
// a database error, or (verbatim) the error text to answer.
export type PromptLookup =
  | { row: PromptVersionRow }
  | { none: true }
  | { dbError: true }
  | { error: string };

export interface GeneratePlanInput extends RequestFacts {
  params: GenerateParams;
  prompt: PromptLookup;
}

export interface GeneratePlan {
  provider: string;
  targetUrl: string;
  headers: [string, string][];
  body: string;
  promptInputs: Record<string, string> | null;
  authHeader: { name: string; prefix: string | null };
  keyHeader: string;
}

export type GeneratePlanAnswer = { refusal: Composed } | { plan: GeneratePlan };

// getPromptVersion's query answered from what the proxy read: every builder
// call returns the same chain; awaiting it (limit) yields the PostgREST answer.
function lookupClient(prompt: PromptLookup) {
  const answer =
    "row" in prompt
      ? { data: [{ prompts_versions: [prompt.row] }], error: null }
      : "dbError" in prompt
        ? { data: null, error: { message: "database error" } }
        : { data: [], error: null };
  const chain: Record<string, unknown> = {};
  for (const name of ["from", "select", "eq", "filter"]) {
    chain[name] = () => chain;
  }
  chain.limit = async () => answer;
  return chain;
}

/** generateHandler steps 3 to 7: the prompt, the provider, the request it forwards. */
export async function generatePlan(
  input: GeneratePlanInput
): Promise<GeneratePlanAnswer> {
  try {
    const parameters = input.params;
    const promptResult =
      "error" in input.prompt
        ? { data: null, error: input.prompt.error }
        : await getPromptVersion({
            // eslint-disable-next-line @typescript-eslint/no-explicit-any
            supabaseClient: lookupClient(input.prompt) as any,
            orgId: "",
            promptId: parameters.promptId,
            version: parameters.version,
          });
    if (promptResult.error || !promptResult.data) {
      return {
        refusal: await composed(
          createErrorResponse(
            promptResult.error || "Failed to get prompt",
            "prompt_not_found",
            404,
            { promptId: parameters.promptId, version: parameters.version }
          )
        ),
      };
    }
    const wrapper = await wrap(input);
    const row = promptResult.data as unknown as PromptVersionRow;
    const metadata = row.metadata as PromptMetadata;
    const providerResult = getProviderConfig(
      metadata,
      wrapper.getHeaders(),
      row.helicone_template as unknown as LLMRequestBody
    );
    if (providerResult.error || !providerResult.data) {
      return {
        refusal: await composed(
          createErrorResponse(
            providerResult.error || "Failed to get provider info",
            "provider_error",
            400,
            { metadata }
          )
        ),
      };
    }
    const { provider, mapper, targetUrl, authHeaderConfig, defaultHeaders } =
      providerResult.data;
    const keyHeader = `${provider}_API_KEY`;
    const providerApiKey = wrapper.getHeaders().get(keyHeader);
    if (!providerApiKey) {
      return {
        refusal: await composed(
          createErrorResponse(
            `Missing ${provider}_API_KEY in headers`,
            "missing_api_key",
            400,
            { provider }
          )
        ),
      };
    }
    const forwardHeaders = new Headers();
    forwardHeaders.set("Content-Type", "application/json");
    forwardHeaders.set(
      "Helicone-Auth",
      `${wrapper.getHeaders().get("Helicone-Auth")}`
    );
    const authValue = authHeaderConfig.valuePrefix
      ? `${authHeaderConfig.valuePrefix}${providerApiKey}`
      : providerApiKey;
    forwardHeaders.set(authHeaderConfig.headerName, authValue);
    forwardHeaders.set("Accept-Encoding", "identity");
    if (defaultHeaders) {
      Object.entries(defaultHeaders).forEach(([key, value]) => {
        forwardHeaders.set(key, value);
      });
    }
    if (parameters.properties?.userId) {
      forwardHeaders.set("Helicone-User-Id", parameters.properties.userId);
    }
    if (parameters.properties?.sessionId) {
      forwardHeaders.set("Helicone-Session-Id", parameters.properties.sessionId);
    }
    if (parameters.properties?.cache) {
      forwardHeaders.set(
        "Helicone-Cache",
        parameters.properties.cache.toString()
      );
    }
    forwardHeaders.set("Helicone-Prompt-Id", parameters.promptId);
    forwardHeaders.set("Helicone-Prompt-Version", row.id);

    const filledTemplate = autoFillInputs({
      template: row.helicone_template,
      inputs: parameters.inputs || {},
      autoInputs: [],
    }) as LLMRequestBody;
    if (["o1", "o3-mini"].includes(filledTemplate.model ?? "")) {
      if ("temperature" in filledTemplate) {
        filledTemplate.temperature = undefined;
      }
    }
    if (parameters.chat) {
      addChatMessagesToTemplate(filledTemplate, parameters.chat);
    }
    const requestTemplate = parameters.stream
      ? {
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
          ...(mapper.toExternal(filledTemplate) as any),
          stream: parameters.stream,
        }
      : mapper.toExternal(filledTemplate);

    // The provider credential stays a placeholder: the proxy substitutes it.
    const authName = authHeaderConfig.headerName.toLowerCase();
    const headers: [string, string][] = [...forwardHeaders.entries()].map(
      ([name, value]) =>
        name === authName && value === authValue
          ? [name, SECRET_PLACEHOLDER]
          : [name, value]
    );
    return {
      plan: {
        provider,
        targetUrl,
        headers,
        body: JSON.stringify(requestTemplate),
        promptInputs: parameters.inputs ? parameters.inputs : null,
        authHeader: {
          name: authHeaderConfig.headerName,
          prefix: authHeaderConfig.valuePrefix ?? null,
        },
        keyHeader,
      },
    };
  } catch (error) {
    return { refusal: await generateCaught(error) };
  }
}

// -- llmmapper (/oai2ant) -------------------------------------------------------

export type MapperRequestAnswer =
  | { invalid: true }
  | { stream: boolean; anthropicBody: string }
  | { thrown: string };

/** llmmapper's body handling: tryJSONParse, the stream switch, toAnthropic. */
export function llmmapperRequest(input: { body: string | null }): MapperRequestAnswer {
  const body = tryJSONParse(input.body ?? "{}");
  if (!body) {
    return { invalid: true };
  }
  try {
    return {
      stream: Boolean(body?.stream),
      anthropicBody: JSON.stringify(toAnthropic(body)),
    };
  } catch (error) {
    return { thrown: message(error) };
  }
}

export interface UpstreamAnswer {
  status: number;
  statusText: string;
  headers: [string, string][];
  body: string;
}

// ant2oaiResponse's outcome. "consumed": its conversion failed after reading
// the body, so it returned Anthropic's Response with the body already used
// (the worker forwards a Response whose body cannot be read again).
export type MapperResponseAnswer =
  | (Composed & { consumed?: false })
  | { consumed: true; status: number; headers: [string, string][] };

/** The non-streamed answer the worker returns (ant2oai -> ant2oaiResponse). */
export async function llmmapperResponse(
  input: UpstreamAnswer
): Promise<MapperResponseAnswer> {
  const upstream = new Response(input.body, {
    status: input.status,
    statusText: input.statusText,
    headers: new Headers(input.headers),
  });
  const answer = await ant2oaiResponse(upstream);
  if (answer === upstream) {
    return {
      consumed: true,
      status: upstream.status,
      headers: [...upstream.headers.entries()],
    };
  }
  return composed(answer);
}

/** ant2oaiStreamResponse's status and headers for a streamed answer. */
export function llmmapperStreamHeaders(input: {
  status: number;
  statusText: string;
  headers: [string, string][];
}): { status: number; headers: [string, string][] } {
  // A body is needed: ant2oaiStreamResponse returns a body-less Response as is
  // (the worker only reaches it with Anthropic's streamed body).
  const upstream = new Response(new ReadableStream(), {
    status: input.status,
    statusText: input.statusText,
    headers: new Headers(input.headers),
  });
  const answer = ant2oaiStreamResponse(upstream);
  return { status: answer.status, headers: [...answer.headers.entries()] };
}

/** ant2oaiStream over the upstream bytes: the converter's bytes as it emits them. */
export function llmmapperStream(
  upstream: ReadableStream<Uint8Array>,
  sourceContentType: string | undefined
): ReadableStream<Uint8Array> {
  return ant2oaiStream(upstream, sourceContentType);
}
