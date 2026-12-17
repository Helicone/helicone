/**
 * Dashboard reads of canary orgs, served by Experiential's jawn.
 *
 * SENDER (Helicone's jawn): after authentication, a request of an org whose
 * stage (lib/experiential/orgCutovers.ts) is "ours_reads" or "ours" is
 * reverse-proxied to HELICONE_CANARY_PROXY_URL (Experiential's jawn behind a
 * dedicated ingress), carrying the caller's own credentials plus
 * X-Helicone-Canary-Secret (HELICONE_CANARY_PROXY_SECRET) and
 * X-Helicone-Canary-Org (the org this jawn authenticated). Async-log routes
 * (/v1/trace/...) stay here (they route per org themselves) and so do admin
 * routes. Without the URL and secret nothing is forwarded: an org on a reads
 * stage is served here and the mismatch is logged. A failed forward answers
 * 502, never a silent local answer (an "ours" org's logs are no longer in
 * Helicone's ClickHouse).
 *
 * RECEIVER (Experiential's jawn, HELICONE_CANARY_RECEIVER=true): every request
 * but liveness and readiness must carry the secret (compared in constant
 * time), and after authentication X-Helicone-Canary-Org must be the org the
 * receiver itself authenticated; anything else is 403. While canarying, the
 * receiver runs on Helicone's Postgres and Helicone's request, prompt and HQL
 * buckets, with Experiential's ClickHouse: canaryReceiverConfigErrors checks
 * each against an explicit HELICONE_CANARY_EXPECT_* value at boot.
 */
import { timingSafeEqual } from "crypto";
import { Readable } from "stream";
import { NextFunction, Request, Response } from "express";
import { OrgCutoverSetting, OrgStage, orgCutovers } from "./orgCutovers";

export const CANARY_SECRET_HEADER = "x-helicone-canary-secret";
export const CANARY_ORG_HEADER = "x-helicone-canary-org";
// The stage Helicone's jawn routed the request at (canaryMirror.ts).
export const CANARY_STAGE_HEADER = "x-helicone-canary-stage";
const FORWARD_TIMEOUT_MS = 120_000;

/** Stages whose dashboard reads Experiential serves. */
export function readsForwarded(stage: OrgStage | null): boolean {
  return stage === "ours_reads" || stage === "ours";
}

/** Paths that are never forwarded (lower-cased, normalized by the caller). */
export function pathStaysLocal(normalizedPath: string): boolean {
  return (
    normalizedPath.startsWith("/v1/trace/") ||
    normalizedPath === "/v1/trace" ||
    normalizedPath.startsWith("/v1/admin")
  );
}

export interface CanaryProxyConfig {
  url: string;
  secret: string;
}

function secretOk(secret: string | undefined): secret is string {
  return secret !== undefined && Buffer.byteLength(secret, "utf8") >= 32;
}

/** The sender's forward target, or null (not configured: nothing forwarded). */
export function canaryProxyConfig(
  env: NodeJS.ProcessEnv = process.env
): CanaryProxyConfig | null {
  const url = env.HELICONE_CANARY_PROXY_URL ?? "";
  const secret = env.HELICONE_CANARY_PROXY_SECRET;
  if (url === "") {
    return null;
  }
  if (!url.startsWith("https://") || !secretOk(secret)) {
    throw new Error(
      "HELICONE_CANARY_PROXY_URL needs https and a 32-byte HELICONE_CANARY_PROXY_SECRET"
    );
  }
  return { url: url.replace(/\/+$/, ""), secret };
}

const HOP_BY_HOP = new Set([
  "connection",
  "keep-alive",
  "proxy-authenticate",
  "proxy-authorization",
  "te",
  "trailer",
  "transfer-encoding",
  "upgrade",
  "host",
  "content-length",
  CANARY_SECRET_HEADER,
  CANARY_ORG_HEADER,
  CANARY_STAGE_HEADER,
]);

/** The forwarded request's headers: the caller's, minus hop-by-hop, plus the canary pair. */
export function forwardHeaders(
  incoming: Request["headers"],
  organizationId: string,
  secret: string,
  stage?: OrgStage
): Headers {
  const headers = new Headers();
  for (const [name, value] of Object.entries(incoming)) {
    if (value === undefined || HOP_BY_HOP.has(name.toLowerCase())) {
      continue;
    }
    headers.set(name, Array.isArray(value) ? value.join(", ") : value);
  }
  headers.set(CANARY_SECRET_HEADER, secret);
  headers.set(CANARY_ORG_HEADER, organizationId);
  if (stage !== undefined) {
    headers.set(CANARY_STAGE_HEADER, stage);
  }
  return headers;
}

/** The request body as received (the raw bytes body-parser kept, else the parsed body). */
export function forwardBody(req: Request): string | Blob | undefined {
  if (req.method === "GET" || req.method === "HEAD") {
    return undefined;
  }
  const raw = (req as { rawBody?: string }).rawBody;
  if (typeof raw === "string") {
    return raw;
  }
  if (Buffer.isBuffer(req.body)) {
    return new Blob([new Uint8Array(req.body)]);
  }
  if (req.body === undefined || (typeof req.body === "object" && Object.keys(req.body).length === 0)) {
    return undefined;
  }
  return JSON.stringify(req.body);
}

const RESPONSE_DROPPED = new Set([
  "connection",
  "keep-alive",
  "transfer-encoding",
  "content-length",
  "content-encoding",
]);

/** Forward one request and stream the answer back. */
export async function forwardToCanary(
  req: Request,
  res: Response,
  organizationId: string,
  config: CanaryProxyConfig,
  fetchImpl: typeof fetch = fetch,
  stage?: OrgStage
): Promise<void> {
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), FORWARD_TIMEOUT_MS);
  try {
    const upstream = await fetchImpl(`${config.url}${req.originalUrl}`, {
      method: req.method,
      headers: forwardHeaders(req.headers, organizationId, config.secret, stage),
      body: forwardBody(req),
      signal: controller.signal,
      redirect: "manual",
    });
    res.status(upstream.status);
    upstream.headers.forEach((value, name) => {
      if (!RESPONSE_DROPPED.has(name.toLowerCase())) {
        res.setHeader(name, value);
      }
    });
    if (upstream.body === null) {
      res.end();
      return;
    }
    await new Promise<void>((resolve, reject) => {
      const body = Readable.fromWeb(upstream.body as any);
      body.on("error", reject);
      res.on("close", resolve);
      body.pipe(res);
    });
  } catch (error) {
    console.error(`canary_forward_failed org=${organizationId} path=${req.path} error=${error}`);
    if (!res.headersSent) {
      res.status(502).json({ error: "Upstream dashboard read failed", trace: "canary.forward" });
    } else {
      res.end();
    }
  } finally {
    clearTimeout(timeout);
  }
}

let senderConfig: CanaryProxyConfig | null | undefined;

/**
 * The sender's decision, after authentication: true when this request was
 * forwarded (the caller must not call next()).
 */
export async function maybeForwardToCanary(
  req: Request,
  res: Response,
  organizationId: string,
  normalizedPath: string,
  cutovers: OrgCutoverSetting = orgCutovers(),
  config: CanaryProxyConfig | null = (senderConfig ??= canaryProxyConfig()),
  fetchImpl: typeof fetch = fetch
): Promise<boolean> {
  if (canaryReceiverEnabled() || !cutovers.enabled()) {
    return false;
  }
  const stage = cutovers.stage(organizationId);
  if (!readsForwarded(stage) || pathStaysLocal(normalizedPath)) {
    return false;
  }
  if (config === null) {
    console.error(`canary_forward_unconfigured org=${organizationId}`);
    return false;
  }
  await forwardToCanary(req, res, organizationId, config, fetchImpl, stage ?? undefined);
  return true;
}

// ---------------------------------------------------------------- receiver

export function canaryReceiverEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return env.HELICONE_CANARY_RECEIVER === "true";
}

function urlHost(value: string | undefined): string | null {
  if (!value) {
    return null;
  }
  try {
    return new URL(value).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Boot checks for the receiver: Experiential's ClickHouse, Helicone's
 * Postgres and Helicone's buckets, each named explicitly.
 */
export function canaryReceiverConfigErrors(
  env: NodeJS.ProcessEnv = process.env
): string[] {
  if (!canaryReceiverEnabled(env)) {
    return [];
  }
  const errors: string[] = [];
  if (!secretOk(env.HELICONE_CANARY_PROXY_SECRET)) {
    errors.push("HELICONE_CANARY_RECEIVER needs a 32-byte HELICONE_CANARY_PROXY_SECRET");
  }
  if (
    !(env.EXPERIENTIAL_BILLING_BASE_URL ?? "").startsWith("https://") ||
    !secretOk(env.EXPERIENTIAL_BILLING_KEY)
  ) {
    errors.push(
      "HELICONE_CANARY_RECEIVER needs the canary map (EXPERIENTIAL_BILLING_BASE_URL https and a 32-byte EXPERIENTIAL_BILLING_KEY): it serves only orgs at ours_reads or ours"
    );
  }
  if (!(env.HELICONE_CANARY_MIRROR_URL ?? "").startsWith("https://")) {
    errors.push(
      "HELICONE_CANARY_RECEIVER needs HELICONE_CANARY_MIRROR_URL (https, Helicone's jawn: ours_reads dashboard writes go there too)"
    );
  }
  if (env.CLICKHOUSE_BACKEND !== "experiential") {
    errors.push("HELICONE_CANARY_RECEIVER needs CLICKHOUSE_BACKEND=experiential");
  }
  if ((env.POSTGRES_BACKEND ?? "helicone") !== "helicone") {
    errors.push("HELICONE_CANARY_RECEIVER needs POSTGRES_BACKEND=helicone (Helicone's Postgres)");
  }
  if (env.SQS_ENABLED === "true") {
    errors.push("HELICONE_CANARY_RECEIVER cannot run consumers (SQS_ENABLED=true)");
  }
  const expectedHost = env.HELICONE_CANARY_EXPECT_POSTGRES_HOST?.trim().toLowerCase();
  const actualHost = urlHost(env.SUPABASE_DATABASE_URL || env.DATABASE_URL);
  if (!expectedHost) {
    errors.push("HELICONE_CANARY_RECEIVER needs HELICONE_CANARY_EXPECT_POSTGRES_HOST");
  } else if (actualHost !== expectedHost) {
    errors.push(
      `HELICONE_CANARY_RECEIVER: the database host is ${actualHost ?? "unset"}, expected ${expectedHost}`
    );
  }
  const buckets: [string, string | undefined][] = [
    ["S3_BUCKET_NAME", env.S3_BUCKET_NAME],
    ["S3_PROMPT_BUCKET_NAME", env.S3_PROMPT_BUCKET_NAME],
    // HqlStore defaults to "hql-store"; the receiver must name it.
    ["HQL_STORE_BUCKET", env.HQL_STORE_BUCKET],
  ];
  for (const [name, actual] of buckets) {
    const expected = env[`HELICONE_CANARY_EXPECT_${name}`]?.trim();
    if (!expected) {
      errors.push(`HELICONE_CANARY_RECEIVER needs HELICONE_CANARY_EXPECT_${name}`);
    } else if (actual !== expected) {
      errors.push(`HELICONE_CANARY_RECEIVER: ${name} is ${actual ?? "unset"}, expected ${expected}`);
    }
  }
  return errors;
}

export function secretMatches(given: unknown, secret: string): boolean {
  if (typeof given !== "string") {
    return false;
  }
  const a = Buffer.from(given, "utf8");
  const b = Buffer.from(secret, "utf8");
  return a.length === b.length && timingSafeEqual(a, b);
}

const RECEIVER_OPEN_PATHS = new Set(["/healthcheck", "/readyz"]);

/** App-level gate on the receiver: no secret, no answer. */
export function canaryReceiverGate(env: NodeJS.ProcessEnv = process.env) {
  const enabled = canaryReceiverEnabled(env);
  const secret = env.HELICONE_CANARY_PROXY_SECRET ?? "";
  return (req: Request, res: Response, next: NextFunction): void => {
    if (!enabled || RECEIVER_OPEN_PATHS.has(req.path)) {
      next();
      return;
    }
    if (!secretMatches(req.headers[CANARY_SECRET_HEADER], secret)) {
      res.status(403).json({ error: "Forbidden", trace: "canary.secret" });
      return;
    }
    next();
  };
}

/** After authentication on the receiver: the forwarded org must be the one authenticated. */
export function canaryReceiverOrgOk(
  req: Request,
  organizationId: string,
  env: NodeJS.ProcessEnv = process.env,
  cutovers: () => OrgCutoverSetting = orgCutovers
): boolean {
  if (!canaryReceiverEnabled(env)) {
    return true;
  }
  const claimed = req.headers[CANARY_ORG_HEADER];
  if (typeof claimed !== "string" || claimed.toLowerCase() !== organizationId.toLowerCase()) {
    return false;
  }
  // Only an org the canary map has at a reads stage: a leaked secret (or a
  // forward from a stale map) never reads any other org's data here. Before
  // the first read the map is empty, so nothing is served (fail closed).
  return readsForwarded(cutovers().stage(organizationId));
}
