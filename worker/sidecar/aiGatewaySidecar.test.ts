/**
 * Node tests for Experiential's AI-gateway sidecar (run on Node, as it is
 * deployed): `npx tsx --test sidecar/aiGatewaySidecar.test.ts` from worker/.
 *
 * The worker's own vitest suite (test/ai-gateway) runs SimpleAIGateway over
 * the same extracted functions; these pin the sidecar's routes on top of them.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { handleAiGatewaySidecar } from "../src/lib/experiential/aiGatewaySidecar";

const ORG = "11111111-1111-4111-8111-111111111111";
const HOUSE = "22222222-2222-4222-8222-222222222222";

function key(
  ref: string,
  org: string,
  provider: string,
  extra: Record<string, unknown> = {}
) {
  return {
    ref,
    org_id: org,
    provider_name: provider,
    cuid: null,
    auth_type: "key",
    byok_enabled: null,
    config: null,
    ...extra,
  };
}

async function call(path: string, body: unknown, env = {}): Promise<any> {
  const response = await handleAiGatewaySidecar(
    new Request(`http://127.0.0.1${path}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
    }),
    env
  );
  assert.ok(response);
  assert.equal(response.status, 200);
  return response.json();
}

function plan(model: unknown, keys: unknown[], extra: Record<string, unknown> = {}) {
  return call("/ai-gateway/plan", {
    org_id: ORG,
    house_org_id: HOUSE,
    body_mapping: "OPENAI",
    body_text: JSON.stringify({
      model,
      messages: [{ role: "user", content: "hi" }],
      ...extra,
    }),
    keys,
  });
}

test("plan: BYOK before PTB, house key for PTB, usage forced on streams", async () => {
  const answer = await plan(
    "gpt-4o-mini",
    [key("byok-1", ORG, "openai"), key("house-oai", HOUSE, "openai")],
    { stream: true }
  );
  assert.equal(answer.kind, "attempts");
  assert.deepEqual(answer.body.stream_options, { include_usage: true });
  const sources = answer.attempts.map((a: any) => [a.source, a.key_ref]);
  assert.deepEqual(sources[0], ["gpt-4o-mini/openai/byok", "byok-1"]);
  assert.deepEqual(sources[1], ["gpt-4o-mini/openai/ptb", "house-oai"]);
});

test("plan: a cuid picks its key whatever the provider (Helicone's quirk)", async () => {
  const answer = await plan("gpt-4o-mini/openai/abc", [
    key("ant-abc", ORG, "anthropic", { cuid: "abc" }),
  ]);
  assert.equal(answer.attempts[0].source, "gpt-4o-mini/openai/byok/abc");
  assert.equal(answer.attempts[0].key_ref, "ant-abc");
});

test("plan: byok_enabled false is not a BYOK key; null is", async () => {
  const off = await plan("gpt-4o-mini/openai", [
    key("byok-off", ORG, "openai", { byok_enabled: false }),
  ]);
  assert.deepEqual(off.attempts, []);
});

test("plan: global ignore removes pinned providers too", async () => {
  const answer = await plan("gpt-4o-mini/openai,!openai", [
    key("byok-1", ORG, "openai"),
  ]);
  assert.deepEqual(answer.attempts, []);
});

test("plan: Helicone's exact refusals", async () => {
  const missing = await call("/ai-gateway/plan", {
    org_id: ORG,
    house_org_id: HOUSE,
    body_mapping: "OPENAI",
    body_text: "not json",
    keys: [],
  });
  assert.equal(missing.kind, "refusal");
  assert.equal(missing.status, 400);
  assert.equal(
    missing.body,
    "Invalid body or missing model. See supported models at https://helicone.ai/models"
  );
  const ignore = await plan("gpt-4o-mini,!", []);
  assert.equal(
    ignore.body,
    "Invalid global ignore syntax. Use !provider (e.g., !openai)"
  );
  const typed = await plan(42, []);
  assert.equal(
    typed.body,
    "Invalid model type. Model must be a string. See supported models at https://helicone.ai/models"
  );
});

test("plan: prompt fields are handed back (relayed by the Python layer)", async () => {
  const answer = await plan(undefined, [], { prompt_id: "p1" });
  assert.equal(answer.kind, "prompt");
});

test("plan: reasoning_options kept only for claude and gemini model strings", async () => {
  const gpt = await plan("gpt-4o-mini", [], { reasoning_options: { a: 1 } });
  assert.equal(gpt.body.reasoning_options, undefined);
  const claude = await plan("claude-sonnet-4", [], { reasoning_options: { a: 1 } });
  assert.deepEqual(claude.body.reasoning_options, { a: 1 });
});

async function firstAttempt(model: string, provider: string) {
  const answer = await plan(model, [key("byok-1", ORG, provider)]);
  return answer.attempts[0];
}

test("build: OpenAI bearer and the provider model id", async () => {
  const attempt = await firstAttempt("gpt-4o-mini/openai", "openai");
  const built = await call("/ai-gateway/build", {
    attempt,
    key: { ...key("byok-1", ORG, "openai"), secret: "sk-test-not-real" },
    body: { model: "gpt-4o-mini/openai", messages: [] },
    body_mapping: "OPENAI",
    method: "POST",
    org_id: ORG,
    is_streaming: false,
  });
  assert.equal(built.url, "https://api.openai.com/v1/chat/completions");
  assert.equal(built.auth_headers.Authorization, "Bearer sk-test-not-real");
  assert.equal(JSON.parse(built.body).model, attempt.provider_model_id);
  // AttemptExecutor stores the caller's body unless the model's responseFormat
  // is literally "OPENAI"; registry models leave it unset, so it is stored.
  assert.equal(
    built.original_openai_request,
    attempt.endpoint.modelConfig.responseFormat === "OPENAI"
      ? null
      : JSON.stringify({ model: "gpt-4o-mini/openai", messages: [] })
  );
});

test("build: Anthropic x-api-key, Messages body and the original OpenAI request", async () => {
  const attempt = await firstAttempt("claude-sonnet-4/anthropic", "anthropic");
  const body = {
    model: "claude-sonnet-4/anthropic",
    messages: [{ role: "user", content: "hi" }],
    max_tokens: 16,
  };
  const built = await call("/ai-gateway/build", {
    attempt,
    key: { ...key("byok-1", ORG, "anthropic"), secret: "sk-ant-not-real" },
    body,
    body_mapping: "OPENAI",
    method: "POST",
    org_id: ORG,
    is_streaming: false,
  });
  assert.equal(built.url, "https://api.anthropic.com/v1/messages");
  assert.equal(built.auth_headers["x-api-key"], "sk-ant-not-real");
  assert.equal(JSON.parse(built.body).max_tokens, 16);
  assert.deepEqual(JSON.parse(built.original_openai_request), body);
});

test("build: preview origin only where a local target is allowed", async () => {
  const attempt = await firstAttempt("gpt-4o-mini/openai", "openai");
  const input = {
    attempt,
    key: { ...key("byok-1", ORG, "openai"), secret: "sk-test-not-real" },
    body: { model: "gpt-4o-mini", messages: [] },
    body_mapping: "OPENAI",
    method: "POST",
    org_id: ORG,
  };
  const origin = "http://127.0.0.1:18080";
  const preview = await call("/ai-gateway/build", input, {
    ENVIRONMENT: "preview",
    ALLOW_LOCAL_PROVIDER_TARGETS: "1",
    EXPERIENTIAL_PREVIEW_PROVIDER_ORIGIN: origin,
  });
  assert.equal(preview.url, `${origin}/v1/chat/completions`);
  const production = await call("/ai-gateway/build", input, {
    ENVIRONMENT: "production",
    ALLOW_LOCAL_PROVIDER_TARGETS: "1",
    EXPERIENTIAL_PREVIEW_PROVIDER_ORIGIN: origin,
  });
  assert.equal(production.url, "https://api.openai.com/v1/chat/completions");
});

test("gate: disallow list refuses PTB only; context_editing stripped off anthropic", async () => {
  const answer = await plan("gpt-4o-mini", [
    key("byok-1", ORG, "openai"),
    key("house-oai", HOUSE, "openai"),
  ]);
  const [byok, ptb] = answer.attempts;
  const disallow = [{ provider: "openai", model: "*" }];
  const body = {
    model: "gpt-4o-mini",
    messages: [{ role: "user", content: "hi" }],
    context_editing: { x: 1 },
  };
  const refused = await call("/ai-gateway/gate", {
    attempt: ptb,
    body: { model: body.model, messages: body.messages },
    body_mapping: "OPENAI",
    disallow,
  });
  assert.equal(refused.error.type, "disallowed");
  assert.equal(refused.error.statusCode, 400);
  const admitted = await call("/ai-gateway/gate", {
    attempt: byok,
    body,
    body_mapping: "OPENAI",
    disallow,
  });
  assert.equal(admitted.error, null);
  assert.equal(admitted.body.context_editing, undefined);
});

test("summarize: Helicone's status priority", async () => {
  const s = async (errors: unknown[]) => {
    const { statusCode, message, code } = await call("/ai-gateway/summarize", {
      errors,
    });
    return { statusCode, message, code };
  };
  assert.deepEqual(
    await s([
      { type: "request_failed", statusCode: 429, message: "slow" },
      { type: "insufficient_credit_limit", statusCode: 429, message: "x" },
    ]),
    { statusCode: 429, message: "Insufficient credits", code: "request_failed" }
  );
  assert.deepEqual(
    await s([
      { type: "invalid_format", statusCode: 400, message: "bad" },
      { type: "request_failed", statusCode: 502, message: "upstream" },
    ]),
    { statusCode: 500, message: "upstream", code: "request_failed" }
  );
  assert.deepEqual(
    await s([{ type: "request_failed", statusCode: 401, message: "no" }]),
    { statusCode: 401, message: "Authentication failed", code: "request_failed" }
  );
  assert.deepEqual(await s([]), {
    statusCode: 500,
    message: "All attempts failed",
    code: "all_attempts_failed",
  });
});

test("summarize: errorForwarder's envelope bytes, param only for the caller", async () => {
  const errors = [{ source: "a/openai/byok", message: "m", type: "invalid_format", statusCode: 400 }];
  const answer = await call("/ai-gateway/summarize", { errors });
  assert.equal(
    answer.body,
    '{"success":false,"error":{"code":"request_failed","message":"m","details":[{"source":"a/openai/byok","message":"m","type":"invalid_format","statusCode":400}],"param":null}}'
  );
  assert.equal(answer.log_body, answer.body.replace(',"param":null', ""));
});

test("usage: Helicone's usage processor reads the provider's answer", async () => {
  const raw = JSON.stringify({
    id: "c",
    object: "chat.completion",
    model: "gpt-4o-mini",
    choices: [],
    usage: { prompt_tokens: 1000, completion_tokens: 500, total_tokens: 1500 },
  });
  const answer = await call("/ai-gateway/usage", {
    provider: "openai",
    provider_model_id: "gpt-4o-mini",
    raw_response: raw,
    is_stream: false,
  });
  assert.equal(answer.usage.input, 1000);
  assert.equal(answer.usage.output, 500);
  const none = await call("/ai-gateway/usage", {
    provider: "no-such-provider",
    provider_model_id: "x",
    raw_response: raw,
  });
  assert.equal(none.usage, null);
});

test("map: an Anthropic answer becomes a chat completion", async () => {
  const attempt = await firstAttempt("claude-sonnet-4/anthropic", "anthropic");
  const upstream = JSON.stringify({
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-sonnet-4-20250514",
    content: [{ type: "text", text: "hello" }],
    stop_reason: "end_turn",
    usage: { input_tokens: 3, output_tokens: 1 },
  });
  const response = await handleAiGatewaySidecar(
    new Request("http://127.0.0.1/ai-gateway/map", {
      method: "POST",
      headers: {
        "x-aigw-status": "200",
        "x-aigw-headers": JSON.stringify({ "content-type": "application/json" }),
        "x-aigw-attempt": JSON.stringify(attempt),
        "x-aigw-body-mapping": "OPENAI",
      },
      body: upstream,
    })
  );
  assert.ok(response);
  assert.equal(response.headers.get("x-aigw-mapped"), "1");
  const mapped = await response.json();
  assert.equal(mapped.object, "chat.completion");
  assert.equal(mapped.choices[0].message.content, "hello");
});

test("models: the registry list without explicit-routing-only models", async () => {
  const response = await handleAiGatewaySidecar(
    new Request("http://127.0.0.1/ai-gateway/models")
  );
  assert.ok(response);
  const listed = await response.json();
  assert.equal(listed.object, "list");
  assert.ok(listed.data.some((m: any) => m.id === "gpt-4o-mini"));
});

test("routes outside /ai-gateway/ are not the sidecar's", async () => {
  assert.equal(
    await handleAiGatewaySidecar(new Request("http://127.0.0.1/price")),
    null
  );
});

test("GET /ai-gateway/healthz answers ok (the proxy's readiness probe)", async () => {
  const response = await handleAiGatewaySidecar(
    new Request("http://127.0.0.1/ai-gateway/healthz", { method: "GET" })
  );
  assert.ok(response);
  assert.equal(response.status, 200);
  assert.equal(await response.text(), "ok");
});
