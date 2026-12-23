# @helicone/helpers

Log LLM calls to Helicone from Node.js without going through the proxy, and use Helicone prompts directly from code.

## Installation

```bash
npm install @helicone/helpers openai
```

`openai` is a peer dependency. The logger itself works with any provider.

## Setup

Create an API key in [Helicone](https://helicone.ai/developer) and export it with your provider key:

```bash
export HELICONE_API_KEY=<your Helicone API key>
export OPENAI_API_KEY=<your OpenAI API key>
```

The examples below share this setup:

```typescript
import { HeliconeManualLogger } from "@helicone/helpers";
import OpenAI from "openai";

const openai = new OpenAI();
const helicone = new HeliconeManualLogger({
  apiKey: process.env.HELICONE_API_KEY!,
  // headers: { "Helicone-Property-App": "my-app" }, // sent with every log
});
```

## Logging requests

### Wrap a call: `logRequest`

Runs your function, logs what you pass to `appendResults`, and returns the function's result.

```typescript
const request = {
  model: "gpt-4o-mini",
  messages: [{ role: "user" as const, content: "Say hello" }],
};

const completion = await helicone.logRequest(
  request,
  async (resultRecorder) => {
    const response = await openai.chat.completions.create(request);
    resultRecorder.appendResults(response);
    return response;
  },
  { "Helicone-User-Id": "user-123" }, // optional headers
  "OPENAI" // optional provider, see below
);
```

If your function throws, the error is rethrown and nothing is logged. Use `logBuilder` to log failures.

### Log a finished call: `logSingleRequest`

```typescript
const request = {
  model: "gpt-4o-mini",
  messages: [{ role: "user" as const, content: "Say hello" }],
};

const start = Date.now();
const response = await openai.chat.completions.create(request);

await helicone.logSingleRequest(request, JSON.stringify(response), {
  additionalHeaders: { "Helicone-User-Id": "user-123" },
  latencyMs: Date.now() - start,
});
```

### Log a stream: `logSingleStream` and `logStream`

Split the stream so your app and the logger can each read it.

```typescript
const request = {
  model: "gpt-4o-mini",
  messages: [{ role: "user" as const, content: "Tell me a story" }],
  stream: true as const,
};

const stream = await openai.chat.completions.create(request);
const [forApp, forLog] = stream.tee();

const logged = helicone.logSingleStream(request, forLog.toReadableStream(), {
  "Helicone-User-Id": "user-123",
});

for await (const chunk of forApp) {
  process.stdout.write(chunk.choices[0]?.delta?.content ?? "");
}
await logged;
```

`logStream` does the same around a function: attach the logging copy with `attachStream` and return the other one. Its promise resolves only after the attached copy has been read to the end.

```typescript
const forApp = await helicone.logStream(request, async (resultRecorder) => {
  const stream = await openai.chat.completions.create(request);
  const [forApp, forLog] = stream.tee();
  resultRecorder.attachStream(forLog.toReadableStream());
  return forApp;
});
```

### Streams with error logging: `logBuilder`

Returns a `HeliconeLogBuilder`, which also records failures and cancelled streams.

```typescript
const request = {
  model: "gpt-4o-mini",
  messages: [{ role: "user" as const, content: "Tell me a story" }],
  stream: true as const,
};

const log = helicone.logBuilder(request, { "Helicone-User-Id": "user-123" });

try {
  const stream = await openai.chat.completions.create(request);
  for await (const chunk of log.toReadableStream(stream)) {
    process.stdout.write(chunk); // newline-delimited JSON
  }
} catch (error) {
  log.setError(error);
  throw error;
} finally {
  await log.sendLog();
}
```

For a call that doesn't stream, use `log.setResponse(JSON.stringify(response))` instead of `toReadableStream`.

### Tools, vector DBs and other events

Pass a request with `_type` set to `"tool"`, `"vector_db"` or `"data"` to log a step that isn't an LLM call:

```typescript
await helicone.logRequest(
  { _type: "tool", toolName: "get_weather", input: { city: "Paris" } },
  async (resultRecorder) => {
    const result = { temperature: 18 };
    resultRecorder.appendResults(result);
    return result;
  }
);
```

## Providers

The last argument of `logRequest` picks the logging route. It is case-insensitive.

| Provider                       | Route                |
| ------------------------------ | -------------------- |
| `"OPENAI"`                     | `/oai/v1/log`        |
| `"ANTHROPIC"`                  | `/anthropic/v1/log`  |
| `"GOOGLE"`                     | `/googleapis/v1/log` |
| anything else (`"X"`), or none | `/custom/v1/log`     |

Set `loggingEndpoint` in the constructor to send logs somewhere other than `https://api.worker.helicone.ai`.

## Prompts

`HeliconePromptManager` fetches a saved prompt and fills in its variables:

```typescript
import { HeliconePromptManager } from "@helicone/helpers";

const prompts = new HeliconePromptManager({
  apiKey: process.env.HELICONE_API_KEY!,
});

const { body, errors } = await prompts.getPromptBody({
  prompt_id: "abc123",
  model: "gpt-4o-mini",
  inputs: { customer_name: "Alice" },
});

if (errors.length > 0) console.warn(errors);
const response = await openai.chat.completions.create(body);
```

See the [prompt SDK docs](https://docs.helicone.ai/features/advanced-usage/prompts/sdk) for versions, environments and partials.

## Links

- [TypeScript manual logger docs](https://docs.helicone.ai/getting-started/integration-method/manual-logger-typescript)
- [Issues](https://github.com/Helicone/helicone/issues)
- [Discord](https://discord.gg/zsSTcH2qhG)

## License

Apache-2.0
