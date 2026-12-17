/**
 * The ClickHouse relay: Helicone's web (on Vercel) reading Experiential's
 * ClickHouse for canary orgs.
 *
 * Experiential's ClickHouse admits the jawn dashboard login only from the
 * cluster's networks, so this small service runs there and holds that login
 * (HELICONE_JAWN_CLICKHOUSE_USERNAME / _PASSWORD); web never sees it. web
 * speaks ClickHouse's HTTP interface to the relay with Basic credentials
 * `<org uuid>:<expires>.<signature>`, the signature HMAC-SHA256 (hex) under
 * HELICONE_CH_RELAY_KEY over `helicone-ch-relay.v1\n<org>\n<expires>`, valid
 * for at most MAX_SIGNED_SECONDS. The org comes from that signature only:
 * the relay sets `database=helicone_compat`, `SQL_helicone_organization_id`,
 * `quota_key` and the `X-Helicone-Organization-Id` header itself and passes
 * no client value for any of them.
 *
 * What passes: `GET /ping`, and `POST /` with a SELECT (or WITH ... SELECT) in
 * the body (no SETTINGS clause) and only these URL parameters: `param_*` (query parameters),
 * `query_id`, `wait_end_of_query`, `enable_http_compression`, `database`
 * (overwritten). Any other setting is refused, so nothing raises the login's
 * limits (the login's own profile pins max_execution_time 60 s, 4 GiB, 8
 * threads, 48 concurrent); the relay caps its own in-flight queries below that.
 *
 * And only for an org Experiential's canary map (orgCutovers.ts, the signed
 * map jawn polls; EXPERIENTIAL_BILLING_BASE_URL / _KEY) has at "ours_reads" or
 * "ours": any other org is 403, so a leaked key reads only canary orgs' data.
 * The map is read every 30 s and the last good one kept; before the first read
 * it is empty and every org is refused.
 */
import { createHmac, timingSafeEqual } from "crypto";
import { IncomingMessage, ServerResponse } from "http";
import {
  OrgCutoverSetting,
  experientialOrgCutoversFetch,
} from "./orgCutovers";

export const RELAY_LABEL = "helicone-ch-relay.v1";
export const MAX_SIGNED_SECONDS = 300;
export const COMPAT_DATABASE = "helicone_compat";
export const ORG_HEADER = "X-Helicone-Organization-Id";
const MAX_BODY_BYTES = 1_000_000;
const UPSTREAM_TIMEOUT_MS = 65_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ALLOWED_PARAMS = new Set([
  "query_id",
  "wait_end_of_query",
  "enable_http_compression",
  "database",
]);

export function relaySignature(key: string, org: string, expires: number): string {
  return createHmac("sha256", key).update(`${RELAY_LABEL}\n${org}\n${expires}`).digest("hex");
}

/** web's credentials for one query (the password half of Basic auth). */
export function relayPassword(key: string, org: string, nowMs: number, ttlSeconds = 120): string {
  const expires = Math.floor(nowMs / 1000) + ttlSeconds;
  return `${expires}.${relaySignature(key, org.toLowerCase(), expires)}`;
}

/** The org a request's Basic credentials prove, or null. */
export function verifiedOrg(
  authorization: string | undefined,
  key: string,
  nowMs: number
): string | null {
  if (!authorization?.startsWith("Basic ")) {
    return null;
  }
  const decoded = Buffer.from(authorization.slice(6), "base64").toString("utf8");
  const colon = decoded.indexOf(":");
  if (colon < 0) {
    return null;
  }
  const org = decoded.slice(0, colon).toLowerCase();
  const [expiresText, signature, ...rest] = decoded.slice(colon + 1).split(".");
  if (!UUID.test(org) || rest.length > 0 || !/^\d{1,12}$/.test(expiresText ?? "")) {
    return null;
  }
  const expires = Number(expiresText);
  const now = Math.floor(nowMs / 1000);
  if (expires < now || expires > now + MAX_SIGNED_SECONDS) {
    return null;
  }
  const expected = Buffer.from(relaySignature(key, org, expires), "utf8");
  const given = Buffer.from(signature ?? "", "utf8");
  if (expected.length !== given.length || !timingSafeEqual(expected, given)) {
    return null;
  }
  return org;
}

/** The upstream URL parameters, or the reason the client's are refused. */
export function upstreamParams(
  search: URLSearchParams,
  org: string
): URLSearchParams | string {
  const out = new URLSearchParams();
  for (const [name, value] of search.entries()) {
    if (name.startsWith("param_")) {
      out.append(name, value);
    } else if (!ALLOWED_PARAMS.has(name)) {
      return `parameter ${name} is not relayed`;
    } else if (name !== "database" && name !== "enable_http_compression") {
      out.set(name, value);
    }
  }
  out.set("database", COMPAT_DATABASE);
  out.set("SQL_helicone_organization_id", org);
  out.set("quota_key", org);
  return out;
}

/** Whether a query text is a read (SELECT, or WITH ... ), after leading comments. */
export function isReadQuery(query: string): boolean {
  const text = query.replace(/^(\s+|--[^\n]*\n|\/\*[\s\S]*?\*\/)+/, "");
  return /^(select|with)\b/i.test(text);
}

/**
 * Whether a query text names settings (a SETTINGS clause, or SET): web's
 * queries never do, and a query must not change what the login allows.
 * Crude on purpose: a false match only refuses a query.
 */
export function namesSettings(query: string): boolean {
  return /\bsettings\b|(^|;)\s*set\b/i.test(query);
}

export interface RelayConfig {
  key: string;
  /** The canary map's signed read (relayConfig refuses to boot without one). */
  cutovers: OrgCutoverSetting;
  clickhouseUrl: string;
  username: string;
  password: string;
  maxInFlight: number;
}

export function relayConfig(env: NodeJS.ProcessEnv = process.env): RelayConfig {
  const key = env.HELICONE_CH_RELAY_KEY ?? "";
  const errors: string[] = [];
  if (Buffer.byteLength(key, "utf8") < 32) {
    errors.push("HELICONE_CH_RELAY_KEY must be at least 32 bytes");
  }
  const clickhouseUrl = (env.CLICKHOUSE_HOST ?? "").replace(/\/+$/, "");
  if (!/^https?:\/\//.test(clickhouseUrl)) {
    errors.push("CLICKHOUSE_HOST must be the ClickHouse HTTP URL");
  }
  const username = env.HELICONE_JAWN_CLICKHOUSE_USERNAME ?? "";
  const password = env.HELICONE_JAWN_CLICKHOUSE_PASSWORD ?? "";
  if (!username || !password) {
    errors.push("the relay needs the jawn dashboard login (HELICONE_JAWN_CLICKHOUSE_USERNAME / _PASSWORD)");
  }
  if ((env.CLICKHOUSE_COMPAT_DATABASE ?? COMPAT_DATABASE) !== COMPAT_DATABASE) {
    errors.push(`the relay serves ${COMPAT_DATABASE} only`);
  }
  const mapRead = experientialOrgCutoversFetch(env);
  if (mapRead === null) {
    errors.push(
      "the relay needs the canary map (EXPERIENTIAL_BILLING_BASE_URL https and a 32-byte EXPERIENTIAL_BILLING_KEY): it serves only orgs at ours_reads or ours"
    );
  }
  const maxInFlight = Number(env.HELICONE_CH_RELAY_MAX_IN_FLIGHT ?? "16");
  if (!Number.isInteger(maxInFlight) || maxInFlight < 1 || maxInFlight > 40) {
    errors.push("HELICONE_CH_RELAY_MAX_IN_FLIGHT must be 1..40 (the login allows 48 concurrent)");
  }
  if (errors.length > 0) {
    throw new Error(errors.join("; "));
  }
  return {
    key,
    cutovers: new OrgCutoverSetting(mapRead),
    clickhouseUrl,
    username,
    password,
    maxInFlight,
  };
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        resolve(null);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function refuse(res: ServerResponse, status: number, message: string): void {
  res.writeHead(status, { "content-type": "text/plain" });
  res.end(message);
}

/** The relay's request handler. */
export function relayHandler(
  config: RelayConfig,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now
) {
  let inFlight = 0;
  const upstreamAuth = `Basic ${Buffer.from(`${config.username}:${config.password}`).toString("base64")}`;
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://relay");
    if (url.pathname === "/healthz") {
      refuse(res, 200, "ok");
      return;
    }
    const org = verifiedOrg(req.headers.authorization, config.key, now());
    if (org === null) {
      refuse(res, 401, "unauthorized");
      return;
    }
    const stage = config.cutovers.stage(org);
    if (stage !== "ours_reads" && stage !== "ours") {
      refuse(res, 403, "organization is not on the canary's reads stage");
      return;
    }
    if (req.method === "GET" && url.pathname === "/ping") {
      refuse(res, 200, "Ok.\n");
      return;
    }
    if (req.method !== "POST" || url.pathname !== "/") {
      refuse(res, 404, "not relayed");
      return;
    }
    const params = upstreamParams(url.searchParams, org);
    if (typeof params === "string") {
      refuse(res, 400, params);
      return;
    }
    const body = await readBody(req);
    if (body === null) {
      refuse(res, 413, "query too large");
      return;
    }
    const query = body.toString("utf8");
    if (!isReadQuery(query) || namesSettings(query)) {
      refuse(res, 400, "only reads without settings are relayed");
      return;
    }
    if (inFlight >= config.maxInFlight) {
      refuse(res, 503, "relay busy");
      return;
    }
    inFlight += 1;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);
    try {
      const upstream = await fetchImpl(`${config.clickhouseUrl}/?${params.toString()}`, {
        method: "POST",
        headers: {
          authorization: upstreamAuth,
          [ORG_HEADER]: org,
          "content-type": "text/plain",
        },
        body: query,
        signal: controller.signal,
      });
      const headers: Record<string, string> = {};
      upstream.headers.forEach((value, name) => {
        const n = name.toLowerCase();
        if (n.startsWith("x-clickhouse-") || n === "content-type") {
          headers[name] = value;
        }
      });
      // fetch has decoded any compression; the body goes back plain.
      const answer = Buffer.from(await upstream.arrayBuffer());
      res.writeHead(upstream.status, headers);
      res.end(answer);
    } catch (error) {
      console.error(`ch_relay_upstream_failed org=${org} error=${error}`);
      if (!res.headersSent) {
        refuse(res, 502, "upstream failed");
      } else {
        res.end();
      }
    } finally {
      clearTimeout(timeout);
      inFlight -= 1;
    }
  };
}
