/**
 * Dashboard ClickHouse writes of an org at stage "ours_reads", applied to
 * Helicone's store too, so a rollback from ours_reads loses nothing.
 *
 * At ours_reads Helicone's jawn forwards the org's dashboard requests to
 * Experiential's jawn (canaryProxy.ts), which writes Experiential's ClickHouse.
 * Every ClickHouse write a dashboard route makes goes through one of four
 * operations, and on the receiver each first asks Helicone's jawn to apply
 * the same operation to Helicone's ClickHouse (POST
 * HELICONE_CANARY_MIRROR_URL/v1/internal/canary/clickhouse-op, the canary
 * secret, the org). Only when Helicone took it does the receiver write its
 * own store; a failed mirror fails the request, so the caller retries and no
 * write exists on Experiential's side alone. Every operation is idempotent
 * (set a property, merge scores, set a tag, set a hidden flag).
 *
 *   operation          routes (public API)                         Helicone side
 *   request_property   PUT /v1/request/{id}/property,              VersionedRequestStore
 *                      POST /v1/session/{id}/feedback              .addPropertyToRequest
 *   scores             POST /v1/request/{id}/score,                ScoreManager.addBatchScores
 *                      POST /v1/request/{id}/feedback              (its scores queue)
 *   session_tag        PUT /v1/session/{id}/tag                    SessionManager.updateSessionTag
 *   hidden_property    POST /v1/property/hide, /v1/property/restore setHiddenProperty
 *
 * Other ClickHouse writers never run for a forwarded dashboard request: the
 * log consumer's (LoggingHandler, RateLimitHandler: the receiver runs no
 * consumer), /v1/admin (never forwarded), and jawn_http_logs (jawn's own
 * request log, not org data). At stage "ours" nothing is mirrored: the org's
 * logs are no longer in Helicone's ClickHouse, so the later write-back of
 * Experiential's tables carries these writes too.
 */
import { AsyncLocalStorage } from "async_hooks";
import {
  CANARY_ORG_HEADER,
  CANARY_SECRET_HEADER,
} from "./canaryProxy";

export { CANARY_STAGE_HEADER } from "./canaryProxy";
export const MIRROR_PATH = "/v1/internal/canary/clickhouse-op";
const MIRROR_TIMEOUT_MS = 8_000;

export type MirrorScore = {
  score_attribute_key: string;
  score_attribute_type: "number" | "boolean";
  score_attribute_value: number;
};

export type MirrorOp =
  | { op: "request_property"; requestId: string; key: string; value: string }
  | {
      op: "scores";
      messages: { requestId: string; scores: MirrorScore[]; createdAt: string }[];
      delayMs?: number;
    }
  | { op: "session_tag"; sessionId: string; tag: string }
  | { op: "hidden_property"; key: string; hidden: boolean };

interface CanaryScope {
  organizationId: string;
  stage: string;
}

const scope = new AsyncLocalStorage<CanaryScope>();

/** On the receiver: run the request with the stage Helicone's jawn routed it at. */
export function runWithCanaryStage<T>(
  organizationId: string,
  stage: string | undefined,
  fn: () => T
): T {
  return scope.run({ organizationId, stage: stage ?? "" }, fn);
}

export interface MirrorTarget {
  url: string;
  secret: string;
}

export function mirrorTarget(env: NodeJS.ProcessEnv = process.env): MirrorTarget | null {
  const url = (env.HELICONE_CANARY_MIRROR_URL ?? "").replace(/\/+$/, "");
  const secret = env.HELICONE_CANARY_PROXY_SECRET ?? "";
  if (!url.startsWith("https://") || Buffer.byteLength(secret, "utf8") < 32) {
    return null;
  }
  return { url, secret };
}

/**
 * Apply `op` to Helicone's ClickHouse first when this request is a forwarded
 * ours_reads request; a no-op everywhere else. Returns an error string when
 * Helicone did not take it (the caller fails the write).
 */
export async function mirrorClickhouseWrite(
  op: MirrorOp,
  target: MirrorTarget | null = mirrorTarget(),
  fetchImpl: typeof fetch = fetch
): Promise<string | null> {
  const current = scope.getStore();
  if (current?.stage !== "ours_reads") {
    return null;
  }
  if (target === null) {
    return "canary mirror is not configured (HELICONE_CANARY_MIRROR_URL)";
  }
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), MIRROR_TIMEOUT_MS);
  try {
    const response = await fetchImpl(`${target.url}${MIRROR_PATH}`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        [CANARY_SECRET_HEADER]: target.secret,
        [CANARY_ORG_HEADER]: current.organizationId,
      },
      body: JSON.stringify(op),
      signal: controller.signal,
    });
    if (!response.ok) {
      const text = await response.text().catch(() => "");
      console.error(`canary_mirror_refused op=${op.op} status=${response.status} ${text.slice(0, 200)}`);
      return `Helicone did not take the ${op.op} write (${response.status})`;
    }
    return null;
  } catch (error) {
    console.error(`canary_mirror_failed op=${op.op} error=${error}`);
    return `Helicone did not take the ${op.op} write`;
  } finally {
    clearTimeout(timeout);
  }
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const shortString = (v: unknown, max = 1024): v is string =>
  typeof v === "string" && v.length > 0 && v.length <= max;

/** A mirrored operation from its JSON, validated, or null. */
export function parseMirrorOp(body: unknown): MirrorOp | null {
  const b = body as Record<string, unknown> | null;
  if (b === null || typeof b !== "object") {
    return null;
  }
  switch (b.op) {
    case "request_property":
      return shortString(b.requestId, 64) && UUID.test(b.requestId) && shortString(b.key) && typeof b.value === "string" && b.value.length <= 16_384
        ? { op: "request_property", requestId: b.requestId, key: b.key, value: b.value }
        : null;
    case "session_tag":
      return shortString(b.sessionId) && typeof b.tag === "string" && b.tag.length <= 1024
        ? { op: "session_tag", sessionId: b.sessionId, tag: b.tag }
        : null;
    case "hidden_property":
      return shortString(b.key) && typeof b.hidden === "boolean"
        ? { op: "hidden_property", key: b.key, hidden: b.hidden }
        : null;
    case "scores": {
      if (!Array.isArray(b.messages) || b.messages.length === 0 || b.messages.length > 1000) {
        return null;
      }
      const messages: { requestId: string; scores: MirrorScore[]; createdAt: string }[] = [];
      for (const m of b.messages as Record<string, unknown>[]) {
        if (!shortString(m?.requestId, 64) || !UUID.test(m.requestId as string) || !Array.isArray(m.scores) || typeof m.createdAt !== "string" || Number.isNaN(Date.parse(m.createdAt))) {
          return null;
        }
        const scores: MirrorScore[] = [];
        for (const s of m.scores as Record<string, unknown>[]) {
          if (!shortString(s?.score_attribute_key) || (s.score_attribute_type !== "number" && s.score_attribute_type !== "boolean") || typeof s.score_attribute_value !== "number" || !Number.isFinite(s.score_attribute_value)) {
            return null;
          }
          scores.push({
            score_attribute_key: s.score_attribute_key as string,
            score_attribute_type: s.score_attribute_type,
            score_attribute_value: s.score_attribute_value,
          });
        }
        messages.push({ requestId: m.requestId as string, scores, createdAt: m.createdAt });
      }
      const delayMs = b.delayMs;
      if (delayMs !== undefined && (typeof delayMs !== "number" || delayMs < 0 || delayMs > 24 * 3600 * 1000)) {
        return null;
      }
      return { op: "scores", messages, ...(delayMs !== undefined ? { delayMs } : {}) };
    }
    default:
      return null;
  }
}
