/**
 * The log builder as a loopback HTTP service: the sidecar of Experiential's
 * Helicone proxy service (one per pod, Node, bundled by
 * worker/log-builder/build.mjs). It holds no credential and makes no
 * outbound call: it only turns a finished request into the worker's HeliconeLog.
 *
 *   POST /v1/build   body: LogBuildInput   -> 200 {"log": HeliconeLog | null}
 *                    or {"async": AsyncLogBuildInput} (the manual logger)
 *                                          -> 422 {"error": "..."} (input refused)
 *   POST /v1/async-check body: AsyncLogRequest -> 200 AsyncLogCheck (logAsync's refusals, request id)
 *   POST /v1/price   body: PriceInput      -> 200 PriceAnswer (Helicone's PTB hold and cost)
 *   GET  /healthz                          -> 200 "ok"
 *
 * Binds LOG_BUILDER_HOST (default 127.0.0.1, a sidecar) on LOG_BUILDER_PORT
 * (default 8790). Run as its own cluster-private service (Experiential's
 * explabs-hc-log-builder app) it binds 0.0.0.0; it holds no credential either way.
 */
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import {
  AsyncLogBuildInput,
  AsyncLogRequest,
  buildAsyncHeliconeLog,
  buildHeliconeLog,
  checkAsyncLog,
  LogBuildError,
  LogBuildInput,
} from "./logBuilder";
import { price, PriceInput } from "./pricing";

const MAX_BODY_BYTES = 64 * 1024 * 1024;

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of request) {
    size += (chunk as Buffer).length;
    if (size > MAX_BODY_BYTES) {
      throw new LogBuildError("input too large");
    }
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks).toString("utf8");
}

function reply(response: ServerResponse, status: number, body: unknown): void {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  response.writeHead(status, {
    "content-type": typeof body === "string" ? "text/plain" : "application/json",
    "content-length": Buffer.byteLength(text),
  });
  response.end(text);
}

export function logBuilderServer() {
  return createServer(async (request, response) => {
    try {
      if (request.method === "GET" && request.url === "/healthz") {
        reply(response, 200, "ok");
        return;
      }
      if (request.method === "POST" && request.url === "/v1/price") {
        reply(response, 200, price(JSON.parse(await readBody(request)) as PriceInput));
        return;
      }
      if (request.method === "POST" && request.url === "/v1/async-check") {
        const input = JSON.parse(await readBody(request)) as AsyncLogRequest;
        reply(response, 200, await checkAsyncLog(input));
        return;
      }
      if (request.method !== "POST" || request.url !== "/v1/build") {
        reply(response, 404, { error: "not found" });
        return;
      }
      const input = JSON.parse(await readBody(request)) as
        | LogBuildInput
        | { async: AsyncLogBuildInput };
      const log =
        "async" in input
          ? await buildAsyncHeliconeLog(input.async)
          : await buildHeliconeLog(input);
      reply(response, 200, { log });
    } catch (error) {
      if (error instanceof LogBuildError || error instanceof SyntaxError) {
        reply(response, 422, { error: String(error.message) });
        return;
      }
      console.error("log builder failed:", error);
      reply(response, 500, { error: "build failed" });
    }
  });
}

if (process.env.LOG_BUILDER_MAIN === "1") {
  const port = Number(process.env.LOG_BUILDER_PORT ?? "8790");
  const host = process.env.LOG_BUILDER_HOST ?? "127.0.0.1";
  logBuilderServer().listen(port, host, () => {
    console.log(`log builder listening on ${host}:${port}`);
  });
}
