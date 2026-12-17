/**
 * POST /v1/internal/canary/clickhouse-op on Helicone's jawn: apply one
 * dashboard ClickHouse write that Experiential's receiving jawn is about to
 * make for an ours_reads org (canaryMirror.ts) to Helicone's own store,
 * through the same code a request on this jawn would run. Only for a caller
 * holding the canary secret (constant time), for the org it names, never on
 * the receiver itself.
 */
import type { Request, Response } from "express";
import {
  CANARY_ORG_HEADER,
  CANARY_SECRET_HEADER,
  canaryReceiverEnabled,
  secretMatches,
} from "./canaryProxy";
import { MirrorOp, parseMirrorOp } from "./canaryMirror";
import { isExperientialClickhouse } from "../db/experientialClickhouse";

type Done = { error: string | null };

export interface MirrorApply {
  requestProperty(org: string, requestId: string, key: string, value: string): Promise<Done>;
  scores(org: string, op: Extract<MirrorOp, { op: "scores" }>): Promise<Done>;
  sessionTag(org: string, sessionId: string, tag: string): Promise<Done>;
  hiddenProperty(org: string, key: string, hidden: boolean): Promise<Done>;
}

/** The operations as this jawn runs them (Helicone's ClickHouse). */
export async function defaultMirrorApply(): Promise<MirrorApply> {
  const { VersionedRequestStore } = await import("../stores/request/VersionedRequestStore");
  const { ScoreManager } = await import("../../managers/score/ScoreManager");
  const { SessionManager } = await import("../../managers/SessionManager");
  const { setHiddenProperty } = await import("../stores/HiddenPropertyStore");
  const authFor = (org: string) => ({ organizationId: org }) as never;
  return {
    requestProperty: (org, requestId, key, value) =>
      new VersionedRequestStore(org).addPropertyToRequest(requestId, key, value),
    scores: (org, op) =>
      new ScoreManager(authFor(org)).addBatchScores(
        op.messages.map((m) => ({
          requestId: m.requestId,
          organizationId: org,
          scores: m.scores,
          createdAt: new Date(m.createdAt),
        })),
        op.delayMs
      ),
    sessionTag: (org, sessionId, tag) =>
      new SessionManager(authFor(org)).updateSessionTag(sessionId, tag),
    hiddenProperty: (org, key, hidden) => setHiddenProperty(org, key, hidden),
  };
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function canaryMirrorRoute(
  req: Request,
  res: Response,
  env: NodeJS.ProcessEnv = process.env,
  apply: () => Promise<MirrorApply> = defaultMirrorApply
): Promise<void> {
  const secret = env.HELICONE_CANARY_PROXY_SECRET ?? "";
  if (
    Buffer.byteLength(secret, "utf8") < 32 ||
    canaryReceiverEnabled(env) ||
    isExperientialClickhouse(env) ||
    !secretMatches(req.headers[CANARY_SECRET_HEADER], secret)
  ) {
    res.status(403).json({ error: "Forbidden" });
    return;
  }
  const org = req.headers[CANARY_ORG_HEADER];
  if (typeof org !== "string" || !UUID.test(org)) {
    res.status(400).json({ error: "organization required" });
    return;
  }
  const op = parseMirrorOp(req.body);
  if (op === null) {
    res.status(400).json({ error: "invalid operation" });
    return;
  }
  try {
    const run = await apply();
    let done: Done;
    switch (op.op) {
      case "request_property":
        done = await run.requestProperty(org.toLowerCase(), op.requestId, op.key, op.value);
        break;
      case "scores":
        done = await run.scores(org.toLowerCase(), op);
        break;
      case "session_tag":
        done = await run.sessionTag(org.toLowerCase(), op.sessionId, op.tag);
        break;
      case "hidden_property":
        done = await run.hiddenProperty(org.toLowerCase(), op.key, op.hidden);
        break;
    }
    if (done.error) {
      console.error(`canary_mirror_apply_failed op=${op.op} org=${org} error=${done.error}`);
      res.status(502).json({ error: "not applied" });
      return;
    }
    res.json({ ok: true });
  } catch (error) {
    console.error(`canary_mirror_apply_failed op=${op.op} org=${org} error=${error}`);
    res.status(500).json({ error: "not applied" });
  }
}
