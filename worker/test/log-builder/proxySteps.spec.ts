/**
 * The proxy's step endpoints answer what the worker's own code does on the
 * same input: each golden comes from running the worker's function itself
 * (generateHandler with its DB and forwarder stubbed, ant2oai/antStream2oaiStream
 * with fetch stubbed).
 */
import { AddressInfo } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";

const captured: { props?: any; wrapper?: any } = {};
let promptRows: unknown = [];

vi.mock("../../src/lib/db/DBWrapper", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  DBWrapper: class {
    async getAuthParams() {
      return { data: { organizationId: "org-1" }, error: null };
    }
    getClient() {
      const chain: Record<string, unknown> = {};
      for (const name of ["from", "select", "eq", "filter"]) {
        chain[name] = () => chain;
      }
      chain.limit = async () => promptRows;
      return chain;
    }
  },
}));
vi.mock("../../src/routers/gatewayRouter", async (importOriginal) => ({
  ...(await importOriginal<object>()),
  gatewayForwarder: async (props: any, wrapper: any) => {
    captured.props = props;
    captured.wrapper = wrapper;
    return new Response("forwarded");
  },
}));

import { getGenerateRouter } from "../../src/routers/generateRouter";
import {
  generatePlan,
  generateValidate,
  llmmapperRequest,
  llmmapperResponse,
  llmmapperStreamHeaders,
  promptStrip,
  SECRET_PLACEHOLDER,
} from "../../src/lib/experiential/proxySteps";
import { ant2oai } from "../../src/lib/clients/llmmapper/router/oai2ant/nonStream";
import { antStream2oaiStream } from "../../src/lib/clients/llmmapper/router/oai2ant/stream";
import { logBuilderServer } from "../../src/lib/experiential/logBuilderServer";

const KEY = "Bearer sk-helicone-aaaaaaa-aaaaaaa-aaaaaaa-aaaaaaa";
const OPENAI_KEY = "sk-provider-secret-value";

afterEach(() => {
  vi.unstubAllGlobals();
});

function masked(headers: [string, string][]): [string, string][] {
  return headers.map(([n, v]) =>
    ["helicone-auth", "authorization"].includes(n.toLowerCase()) ||
    n.toLowerCase().endsWith("_api_key")
      ? [n, SECRET_PLACEHOLDER]
      : [n, v]
  );
}

describe("promptStrip", () => {
  const url = "https://oai.helicone.ai/v1/chat/completions";
  const body = JSON.stringify({
    model: "gpt-4o",
    messages: [
      {
        role: "user",
        content:
          'Hi <helicone-prompt-input key="name">Ada</helicone-prompt-input>, 1.50 é',
      },
    ],
  });

  it("strips the JSX tags in production mode", async () => {
    const answer = await promptStrip({
      url,
      method: "POST",
      headers: [["helicone-prompt-id", "p1"]],
      body,
    });
    expect(answer).toEqual({
      body: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "Hi Ada, 1.50 é" }],
      }),
    });
  });

  it("forwards the body unchanged without a prompt, overrides aside", async () => {
    expect(await promptStrip({ url, method: "POST", headers: [], body })).toEqual({ body });
    const usage = await promptStrip({
      url,
      method: "POST",
      headers: [["helicone-stream-usage", "true"]],
      body: '{"model":"m","stream":true}',
    });
    expect(usage).toEqual({
      body: '{"model":"m","stream":true,"stream_options":{"include_usage":true}}',
    });
  });

  it("answers what the worker throws", async () => {
    expect(
      await promptStrip({
        url,
        method: "POST",
        headers: [["helicone-prompt-mode", "nope"]],
        body,
      })
    ).toEqual({ thrown: "Invalid prompt mode" });
    const bad = await promptStrip({
      url,
      method: "POST",
      headers: [["helicone-prompt-id", "p1"]],
      body: "{not json",
    });
    expect(bad).toHaveProperty("thrown");
  });
});

describe("generate", () => {
  const url = "https://generate.helicone.ai/";
  const callerHeaders: [string, string][] = [
    ["helicone-auth", KEY],
    ["content-type", "application/json"],
    ["OPENAI_API_KEY", OPENAI_KEY],
  ];
  const row = {
    id: "ver-1",
    metadata: { provider: "openai", isProduction: true },
    helicone_template: {
      model: "o3-mini",
      temperature: 0.2,
      messages: [
        { role: "system", content: "be brief" },
        {
          role: "user",
          content: 'Hi <helicone-prompt-input key="name" />',
        },
      ],
    },
  };

  async function runWorker(body: object, rows: unknown) {
    promptRows = rows;
    captured.props = captured.wrapper = undefined;
    let handler: any;
    getGenerateRouter({ all: (_p: string, h: any) => (handler = h) } as any);
    const { RequestWrapper } = await import("../../src/lib/RequestWrapper");
    const request = new Request(url, {
      method: "POST",
      headers: new Headers(callerHeaders),
      body: JSON.stringify(body),
    });
    const wrapper = (await RequestWrapper.create(request, {} as Env)).data!;
    return (await handler(request, wrapper, {} as Env, {} as ExecutionContext)) as Response;
  }

  async function runSteps(body: object, prompt: any) {
    const facts = {
      url,
      method: "POST",
      headers: masked(callerHeaders),
      body: JSON.stringify(body),
    };
    const validated = await generateValidate({ ...facts, auth: null });
    if ("refusal" in validated) {
      return validated;
    }
    return await generatePlan({ ...facts, params: validated.params, prompt });
  }

  it("plans the request the worker forwards", async () => {
    const body = {
      promptId: "greet",
      inputs: { name: "Ada" },
      chat: ["first", "second", "third"],
      stream: true,
      properties: { userId: "u1", sessionId: "s1", cache: true },
    };
    const worker = await runWorker(body, { data: [{ prompts_versions: [row] }], error: null });
    expect(await worker.text()).toBe("forwarded");
    const steps = await runSteps(body, { row });
    expect(steps).toHaveProperty("plan");
    const plan = (steps as any).plan;
    expect(plan.targetUrl).toBe(captured.props.targetBaseUrl);
    expect(plan.body).toBe(await captured.wrapper.unsafeGetBodyText());
    expect(plan.promptInputs).toEqual({ name: "Ada" });
    expect(plan.keyHeader).toBe("OPENAI_API_KEY");
    expect(plan.authHeader).toEqual({ name: "Authorization", prefix: "Bearer " });
    const filled = plan.headers.map(([n, v]: [string, string]) => [
      n,
      n === "helicone-auth" ? KEY : n === "authorization" ? `Bearer ${OPENAI_KEY}` : v,
    ]);
    expect(filled).toEqual([...captured.wrapper.getHeaders().entries()]);
    expect(captured.wrapper.promptSettings.promptInputs).toEqual({ name: "Ada" });
  });

  it("refuses as the worker does, word for word", async () => {
    const cases: Array<[object, unknown, any]> = [
      [{ promptId: "" }, { data: [], error: null }, { none: true }],
      [{ promptId: "greet", version: 7 }, { data: [], error: null }, { none: true }],
      [{ promptId: "greet" }, { data: null, error: { message: "x" } }, { dbError: true }],
      [
        { promptId: "greet" },
        { data: [{ prompts_versions: [{ ...row, metadata: {} }] }], error: null },
        { row: { ...row, metadata: {} } },
      ],
      [
        { promptId: "greet" },
        {
          data: [{ prompts_versions: [{ ...row, metadata: { provider: "anthropic" } }] }],
          error: null,
        },
        { row: { ...row, metadata: { provider: "anthropic" } } },
      ],
    ];
    for (const [body, rows, prompt] of cases) {
      const worker = await runWorker(body, rows);
      const steps: any = await runSteps(body, prompt);
      expect(steps).toHaveProperty("refusal");
      expect(steps.refusal.status).toBe(worker.status);
      expect(steps.refusal.body).toBe(await worker.text());
      expect(steps.refusal.headers).toEqual([...worker.headers.entries()]);
    }
  });

  it("composes the auth refusal", async () => {
    const answer: any = await generateValidate({
      url,
      method: "POST",
      headers: [],
      body: "{}",
      auth: { code: "auth_error", message: "invalid auth key" },
    });
    expect(answer.refusal.status).toBe(401);
    expect(answer.refusal.body).toBe(
      '{"error":{"message":"invalid auth key","code":"auth_error"},"success":false}'
    );
  });
});

describe("llmmapper", () => {
  const openai = {
    model: "claude-3-5-sonnet-20241022",
    max_tokens: 64,
    messages: [{ role: "user", content: "hi" }],
  };
  const anthropicAnswer = {
    id: "msg_1",
    type: "message",
    role: "assistant",
    model: "claude-3-5-sonnet-20241022",
    content: [{ type: "text", text: "hello" }],
    stop_reason: "end_turn",
    stop_sequence: null,
    usage: { input_tokens: 5, output_tokens: 2 },
  };
  const upstreamHeaders: [string, string][] = [
    ["content-type", "application/json"],
    ["request-id", "req_1"],
    ["content-length", "999"],
  ];

  function stubFetch(answer: () => Response) {
    const calls: any[] = [];
    vi.stubGlobal("fetch", async (url: string, init: any) => {
      calls.push({ url, init });
      return answer();
    });
    return calls;
  }

  it("converts a non-streamed request and answer as ant2oai", async () => {
    for (const [status, body] of [
      [200, JSON.stringify(anthropicAnswer)],
      [400, JSON.stringify({ type: "error", error: { type: "invalid_request_error", message: "no" } })],
      [502, "<html>bad gateway</html>"],
    ] as Array<[number, string]>) {
      const calls = stubFetch(
        () => new Response(body, { status, statusText: "S", headers: upstreamHeaders })
      );
      const worker = await ant2oai({
        body: openai as any,
        headers: new Headers({ Authorization: "Bearer sk-ant-1", "anthropic-version": "2023-01-01" }),
      });
      const request = llmmapperRequest({ body: JSON.stringify(openai) });
      expect(request).toEqual({ stream: false, anthropicBody: calls[0].init.body });
      expect(calls[0].url).toBe("https://api.anthropic.com/v1/messages");
      expect(calls[0].init.headers).toEqual({
        "Content-Type": "application/json",
        "x-api-key": "sk-ant-1",
        "anthropic-version": "2023-01-01",
      });
      const steps: any = await llmmapperResponse({
        status,
        statusText: "S",
        headers: upstreamHeaders,
        body,
      });
      expect(steps.status).toBe(worker.status);
      expect(steps.headers).toEqual([...worker.headers.entries()]);
      if (steps.consumed) {
        expect(worker.bodyUsed).toBe(true);
      } else {
        expect(steps.body).toBe(await worker.text());
      }
    }
    expect(llmmapperRequest({ body: "nope" })).toEqual({ invalid: true });
    expect(llmmapperRequest({ body: "null" })).toEqual({ invalid: true });
  });

  const sse = [
    'event: message_start\ndata: {"type":"message_start","message":{"id":"msg_1","type":"message","role":"assistant","model":"claude-3-5-sonnet-20241022","content":[],"stop_reason":null,"stop_sequence":null,"usage":{"input_tokens":12,"output_tokens":1}}}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"hmm é"}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":0}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":1,"content_block":{"type":"text","text":""}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":1,"delta":{"type":"text_delta","text":"Let me look"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":1}\n\n',
    'event: content_block_start\ndata: {"type":"content_block_start","index":2,"content_block":{"type":"tool_use","id":"toolu_1","name":"get_weather","input":{}}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"{\\"city\\": "}}\n\n',
    'event: content_block_delta\ndata: {"type":"content_block_delta","index":2,"delta":{"type":"input_json_delta","partial_json":"\\"Paris\\"}"}}\n\n',
    'event: content_block_stop\ndata: {"type":"content_block_stop","index":2}\n\n',
    'event: message_delta\ndata: {"type":"message_delta","delta":{"stop_reason":"tool_use","stop_sequence":null},"usage":{"output_tokens":30}}\n\n',
    'event: message_stop\ndata: {"type":"message_stop"}\n\n',
  ].join("");

  it("streams the converter's bytes as antStream2oaiStream does, at any chunking", async () => {
    stubFetch(
      () =>
        new Response(sse, {
          status: 200,
          headers: [
            ["content-type", "text/event-stream"],
            ["content-length", "123"],
            ["request-id", "req_2"],
          ],
        })
    );
    const worker = await antStream2oaiStream({
      body: { ...openai, stream: true } as any,
      headers: new Headers({ Authorization: "Bearer sk-ant-1" }),
    });
    const expected = await worker.text();
    expect(
      llmmapperStreamHeaders({
        status: 200,
        statusText: "",
        headers: [
          ["content-type", "text/event-stream"],
          ["content-length", "123"],
          ["request-id", "req_2"],
        ],
      })
    ).toEqual({ status: worker.status, headers: [...worker.headers.entries()] });

    vi.unstubAllGlobals(); // the real fetch reaches the builder below
    const server = logBuilderServer();
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const port = (server.address() as AddressInfo).port;
    try {
      const bytes = new TextEncoder().encode(sse);
      for (const size of [1, 7, 64, 1000, bytes.length]) {
        const pieces: Uint8Array[] = [];
        for (let i = 0; i < bytes.length; i += size) {
          pieces.push(bytes.slice(i, i + size));
        }
        const body = new ReadableStream<Uint8Array>({
          start(controller) {
            pieces.forEach((p) => controller.enqueue(p));
            controller.close();
          },
        });
        const answer = await fetch(`http://127.0.0.1:${port}/v1/llmmapper/stream`, {
          method: "POST",
          headers: { "x-source-content-type": "text/event-stream" },
          body,
          // @ts-expect-error Node's fetch needs duplex for a streamed body
          duplex: "half",
        });
        expect(answer.status).toBe(200);
        // The converter stamps each chunk's `created` with the current second.
        const unstamped = (text: string) => text.replace(/"created":\d+/g, '"created":0');
        expect(unstamped(await answer.text())).toBe(unstamped(expected));
      }
      const request = await fetch(`http://127.0.0.1:${port}/v1/llmmapper/request`, {
        method: "POST",
        body: JSON.stringify({ body: JSON.stringify({ ...openai, stream: true }) }),
      });
      expect((await request.json()).stream).toBe(true);
    } finally {
      server.close();
    }
  });
});
