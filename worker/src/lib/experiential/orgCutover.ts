/**
 * Per-organization canary of the move to Experiential (US only).
 *
 * Experiential's control table names a stage per Helicone organization; an
 * organization it does not list stays on today's behaviour ("helicone"):
 *
 * - `dual`: logs go to both Helicone (S3 + SQS) and Experiential's ingest
 *   (Experiential's copy without the consumer message, so Helicone's consumer
 *   keeps the side effects);
 * - `ours_reads`: as dual (dashboard reads move, in jawn and web);
 * - `ours`: logs to Experiential only (with the consumer message, so the side
 *   effects run on Experiential's consumer), and the rate-limit buckets, the
 *   response cache and the tier limit on Experiential's state service.
 *
 * Source of truth: Experiential's signed `GET /api/helicone/org-cutovers`
 * (HMAC-SHA256 hex under EXPERIENTIAL_ORG_CUTOVER_KEY, the billing key, over
 * `helicone-org-cutovers.v1\n<expires>`, expires at most 300 s ahead). The
 * worker's minute cron (`syncOrgCutovers`) copies its `worker_orgs` map into
 * WALLET_KV as `org_cutover:<org>` = stage, and deletes the keys of orgs no
 * longer listed; a failed read writes and deletes nothing. Requests read the key
 * through `orgStage` (isolate cache ORG_STAGE_TTL_MS plus KV cacheTtl 60 s), so a
 * change is live everywhere within about two minutes plus the cron period.
 * Experiential orders its two maps so the worker moves first on a promotion and
 * last on a demotion. EU never reads or writes any of this.
 */
import { createHmac } from "crypto";
import type { LogSinkMode } from "./ExperientialLogSink";
import type { StateEnv } from "./stateClient";

export type OrgStage = "dual" | "ours_reads" | "ours";
export const ORG_STAGES: readonly OrgStage[] = ["dual", "ours_reads", "ours"];
export const ORG_CUTOVER_PREFIX = "org_cutover:";
export const ORG_CUTOVER_KEY = (orgId: string) =>
  `${ORG_CUTOVER_PREFIX}${orgId.toLowerCase()}`;
export const ORG_CUTOVER_PATH = "/api/helicone/org-cutovers";
const LABEL = "helicone-org-cutovers.v1";
const SIGNED_SECONDS = 120;
const TIMEOUT_MS = 5_000;
export const ORG_STAGE_TTL_MS = 30_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** A stage, or null for anything else (absent, "helicone", unknown). */
export function parseStage(value: unknown): OrgStage | null {
  return typeof value === "string" && (ORG_STAGES as readonly string[]).includes(value)
    ? (value as OrgStage)
    : null;
}

const stages = new Map<string, { stage: OrgStage | null; at: number }>();

/** Test hook: forget the isolate cache. */
export function resetOrgStageCache(): void {
  stages.clear();
}

/** The organization's stage from WALLET_KV (null = helicone), cached in the isolate. */
export async function orgStage(
  kv: KVNamespace,
  orgId: string,
  now: number = Date.now()
): Promise<OrgStage | null> {
  const id = orgId.toLowerCase();
  const hit = stages.get(id);
  if (hit && now - hit.at < ORG_STAGE_TTL_MS) {
    return hit.stage;
  }
  let stage: OrgStage | null = null;
  try {
    stage = parseStage(await kv.get(ORG_CUTOVER_KEY(id), { cacheTtl: 60 }));
  } catch (error) {
    // A KV failure keeps today's behaviour for this request (not cached).
    console.error(`[org-cutover] stage read failed for ${id}`, error);
    return hit?.stage ?? null;
  }
  stages.set(id, { stage, at: now });
  return stage;
}

/**
 * The log sink for an organization at a stage. A stage only ever adds
 * Experiential to the environment's mode, never removes it.
 */
export function sinkModeForStage(base: LogSinkMode, stage: OrgStage | null): LogSinkMode {
  switch (stage) {
    case null:
      return base;
    case "dual":
    case "ours_reads":
      return base === "experiential" ? "experiential" : "both";
    case "ours":
      return "experiential";
  }
}

/**
 * The state-service modes for an organization at a stage: at `ours` every piece
 * decides on Experiential (when the state service is configured); otherwise the
 * environment's modes, unchanged.
 */
export function stateEnvForStage(base: StateEnv, stage: OrgStage | null): StateEnv {
  if (stage !== "ours" || base.url === null || base.secret === null) {
    return base;
  }
  return {
    ...base,
    rateLimitMode: "experiential",
    cacheMode: "experiential",
    tierMode: "experiential",
  };
}

export function orgCutoverSignature(key: string, expires: number): string {
  return createHmac("sha256", key).update(`${LABEL}\n${expires}`).digest("hex");
}

/** The `worker_orgs` map of Experiential's answer, validated (org id lower-cased). */
export function parseWorkerOrgs(body: unknown): Map<string, OrgStage> {
  const orgs = (body as { worker_orgs?: unknown } | null)?.worker_orgs;
  if (orgs === null || typeof orgs !== "object" || Array.isArray(orgs)) {
    throw new Error("org cutover answer has no worker_orgs map");
  }
  const out = new Map<string, OrgStage>();
  for (const [orgId, value] of Object.entries(orgs as Record<string, unknown>)) {
    const id = orgId.toLowerCase();
    const stage = parseStage(value);
    if (!UUID.test(id) || stage === null) {
      console.error(`[org-cutover] ignoring row ${orgId}=${String(value)}`);
      continue;
    }
    out.set(id, stage);
  }
  return out;
}

export interface OrgCutoverEnv {
  WALLET_KV?: KVNamespace;
  EXPERIENTIAL_ORG_CUTOVER_URL?: string;
  EXPERIENTIAL_ORG_CUTOVER_KEY?: string;
}

/**
 * Whether this worker reads canary stages at all: the cutover is configured
 * (the URL and key the minute cron syncs with), WALLET_KV is bound and the env
 * is not "off" (the EU environment). Unconfigured, no request reads WALLET_KV
 * for a stage, so every organization runs exactly as without this file.
 */
export function orgCutoverReadable(
  env: OrgCutoverEnv & { ORG_CUTOVER?: string }
): env is OrgCutoverEnv & { ORG_CUTOVER?: string; WALLET_KV: KVNamespace } {
  const base = (env.EXPERIENTIAL_ORG_CUTOVER_URL ?? "").trim();
  return (
    env.ORG_CUTOVER !== "off" &&
    !!env.WALLET_KV &&
    base.startsWith("https://") &&
    (env.EXPERIENTIAL_ORG_CUTOVER_KEY ?? "").length >= 32
  );
}

/** Copy Experiential's worker stages into WALLET_KV; returns what changed, or null when not configured. */
export async function syncOrgCutovers(
  env: OrgCutoverEnv,
  fetcher: typeof fetch = (input, init) => fetch(input, init),
  now: () => number = Date.now
): Promise<{ put: number; deleted: number } | null> {
  const base = (env.EXPERIENTIAL_ORG_CUTOVER_URL ?? "").trim().replace(/\/+$/, "");
  const key = env.EXPERIENTIAL_ORG_CUTOVER_KEY ?? "";
  const kv = env.WALLET_KV;
  if (!base.startsWith("https://") || key.length < 32 || !kv) {
    return null;
  }
  const expires = Math.floor(now() / 1000) + SIGNED_SECONDS;
  const params = new URLSearchParams({
    expires: String(expires),
    signature: orgCutoverSignature(key, expires),
  });
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
  let wanted: Map<string, OrgStage>;
  try {
    const response = await fetcher(`${base}${ORG_CUTOVER_PATH}?${params}`, {
      signal: controller.signal,
    });
    if (!response.ok) {
      throw new Error(`Experiential answered ${response.status}`);
    }
    wanted = parseWorkerOrgs(await response.json());
  } finally {
    clearTimeout(timeout);
  }
  let put = 0;
  for (const [orgId, stage] of wanted) {
    const current = await kv.get(ORG_CUTOVER_KEY(orgId));
    if (current !== stage) {
      await kv.put(ORG_CUTOVER_KEY(orgId), stage);
      put += 1;
    }
  }
  let deleted = 0;
  let cursor: string | undefined;
  do {
    const page = await kv.list({ prefix: ORG_CUTOVER_PREFIX, cursor });
    for (const entry of page.keys) {
      if (!wanted.has(entry.name.slice(ORG_CUTOVER_PREFIX.length))) {
        await kv.delete(entry.name);
        deleted += 1;
      }
    }
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return { put, deleted };
}

/** The state-service modes for one organization: the env's, raised by its stage. */
export async function stateEnvForOrg(
  env: OrgCutoverEnv & { ORG_CUTOVER?: string },
  base: StateEnv,
  orgId: string
): Promise<StateEnv> {
  if (!orgCutoverReadable(env)) {
    return base;
  }
  return stateEnvForStage(base, await orgStage(env.WALLET_KV, orgId));
}
