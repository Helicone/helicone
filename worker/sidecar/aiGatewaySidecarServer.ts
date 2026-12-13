/**
 * Node entry for Experiential's AI-gateway sidecar (aiGatewaySidecar.ts).
 *
 * Binds loopback only (`AIGW_SIDECAR_HOST`, default 127.0.0.1;
 * `AIGW_SIDECAR_PORT`, default 8797): the sidecar receives provider secrets
 * on /build, so it must never be reachable from outside its pod. The host
 * sidecar of Experiential's Helicone proxy service may mount
 * handleAiGatewaySidecar beside its own routes instead of running this.
 */
import { createServer, IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { handleAiGatewaySidecar } from "../src/lib/experiential/aiGatewaySidecar";
import { secretAdmits } from "../src/lib/experiential/logBuilderServer";

const host = process.env.AIGW_SIDECAR_HOST ?? "127.0.0.1";
const port = Number(process.env.AIGW_SIDECAR_PORT ?? "8797");
// Experiential's container supervisor generates this per start and gives the
// proxy the same value: a loopback request without it (another process, a
// proxy upstream-guard regression) never reaches /build.
const secret = process.env.AIGW_SIDECAR_SECRET;

function toRequest(req: IncomingMessage): Request {
  const headers = new Headers();
  for (const [name, value] of Object.entries(req.headers)) {
    if (typeof value === "string") {
      headers.set(name, value);
    } else if (Array.isArray(value)) {
      for (const item of value) headers.append(name, item);
    }
  }
  const hasBody = req.method !== "GET" && req.method !== "HEAD";
  return new Request(`http://${host}:${port}${req.url ?? "/"}`, {
    method: req.method,
    headers,
    body: hasBody
      ? (Readable.toWeb(req) as unknown as ReadableStream)
      : undefined,
    duplex: "half",
  } as RequestInit);
}

async function send(res: ServerResponse, response: Response): Promise<void> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    headers[name] = value;
  });
  res.writeHead(response.status, headers);
  if (response.body) {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      res.write(chunk);
    }
  }
  res.end();
}

createServer(async (req, res) => {
  if (!secretAdmits(secret, req.headers["x-explabs-sidecar-secret"])) {
    req.resume();
    res.writeHead(401, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "unauthorized" }));
    return;
  }
  try {
    const response =
      (await handleAiGatewaySidecar(toRequest(req), process.env)) ??
      new Response(JSON.stringify({ error: "not found" }), { status: 404 });
    await send(res, response);
  } catch (error) {
    // Never echo the error: a /build failure may carry a provider secret.
    console.error(
      "ai-gateway sidecar error",
      error instanceof Error ? error.name : "unknown"
    );
    if (!res.headersSent) {
      res.writeHead(500, { "content-type": "application/json" });
    }
    res.end(JSON.stringify({ error: "internal" }));
  }
}).listen(port, host, () => {
  console.log(`ai-gateway sidecar on ${host}:${port}`);
});
