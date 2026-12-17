/**
 * The per-org canary map, shared with Experiential.
 *
 * Experiential's control plane answers `GET /api/helicone/org-cutovers`,
 * signed with HMAC-SHA256 (hex) under EXPERIENTIAL_BILLING_KEY over
 * `helicone-org-cutovers.v1\n<expires>` (the meter windows' scheme; both sides
 * pin one golden vector), with `{"orgs": {<org id>: stage}, "worker_orgs":
 * {...}, "read_at": ...}`. jawn and web read `orgs`; the worker reads
 * `worker_orgs` (its own copy, in KV). Experiential orders the two maps, so
 * jawn never has to.
 *
 * Stages: "dual" (async logs to both sinks, Helicone authoritative),
 * "ours_reads" (that, plus dashboard reads served by Experiential's jawn),
 * "ours" (async logs to Experiential only, with the consumer message so the
 * side effects run there, plus reads). An org absent from the map is
 * Helicone's: behavior exactly as before this file.
 *
 * Read every REFRESH_MS. A failed read keeps the last good map; a process that
 * has never read it treats every org as Helicone's. Without
 * EXPERIENTIAL_BILLING_BASE_URL (https) and a 32-byte EXPERIENTIAL_BILLING_KEY
 * nothing is read (the EU jawn), and nothing changes.
 */
import { createHmac } from "crypto";
import type { LogSinkMode } from "./experientialLogs";

export const ORG_CUTOVERS_PATH = "/api/helicone/org-cutovers";
const LABEL = "helicone-org-cutovers.v1";
const SIGNED_SECONDS = 120;
const TIMEOUT_MS = 5000;
export const REFRESH_MS = 30_000;

export const ORG_STAGES = ["dual", "ours_reads", "ours"] as const;
export type OrgStage = (typeof ORG_STAGES)[number];
export type OrgCutoverMap = ReadonlyMap<string, OrgStage>;

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function orgCutoversSignature(key: string, expires: number): string {
  return createHmac("sha256", key).update(`${LABEL}\n${expires}`).digest("hex");
}

/** Experiential's answer, validated: the `orgs` map. Bad rows are logged and dropped. */
export function parseOrgCutovers(body: unknown): OrgCutoverMap {
  const orgs = (body as { orgs?: unknown })?.orgs;
  if (orgs === null || typeof orgs !== "object" || Array.isArray(orgs)) {
    throw new Error("org cutovers answer has no orgs map");
  }
  const map = new Map<string, OrgStage>();
  for (const [rawOrg, stage] of Object.entries(orgs as Record<string, unknown>)) {
    const org = rawOrg.toLowerCase();
    if (!UUID.test(org) || !(ORG_STAGES as readonly unknown[]).includes(stage)) {
      console.error(`org_cutover_row_refused org=${rawOrg} stage=${String(stage)}`);
      continue;
    }
    map.set(org, stage as OrgStage);
  }
  return map;
}

export type OrgCutoversFetch = () => Promise<OrgCutoverMap>;

/** A signed read of the map, or null where this jawn is not configured. */
export function experientialOrgCutoversFetch(
  env: NodeJS.ProcessEnv = process.env,
  fetchImpl: typeof fetch = fetch,
  now: () => number = Date.now
): OrgCutoversFetch | null {
  const base = env.EXPERIENTIAL_BILLING_BASE_URL ?? "";
  const key = env.EXPERIENTIAL_BILLING_KEY ?? "";
  if (!base.startsWith("https://") || Buffer.byteLength(key, "utf8") < 32) {
    return null;
  }
  return async () => {
    const expires = Math.floor(now() / 1000) + SIGNED_SECONDS;
    const params = new URLSearchParams({
      expires: String(expires),
      signature: orgCutoversSignature(key, expires),
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await fetchImpl(
        `${base.replace(/\/+$/, "")}${ORG_CUTOVERS_PATH}?${params.toString()}`,
        { signal: controller.signal }
      );
      if (!response.ok) {
        throw new Error(`Experiential answered ${response.status}`);
      }
      return parseOrgCutovers(await response.json());
    } finally {
      clearTimeout(timeout);
    }
  };
}

/** The map this process routes by, refreshed in the background. */
export class OrgCutoverSetting {
  private map: OrgCutoverMap = new Map();
  private timer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly fetchMap: OrgCutoversFetch | null) {}

  /** Whether a map can be read at all (configured). */
  enabled(): boolean {
    return this.fetchMap !== null;
  }

  stage(organizationId: string): OrgStage | null {
    return this.map.get(organizationId.toLowerCase()) ?? null;
  }

  async refresh(): Promise<void> {
    if (this.fetchMap === null) {
      return;
    }
    try {
      this.map = await this.fetchMap();
    } catch (error) {
      // Keep the last good map.
      console.error(`org_cutovers_read_failed: ${error}`);
    }
  }

  start(): void {
    if (this.fetchMap === null || this.timer !== null) {
      return;
    }
    void this.refresh();
    this.timer = setInterval(() => void this.refresh(), REFRESH_MS);
    this.timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }
}

let setting: OrgCutoverSetting | null = null;

/** This process's setting (started on first use). */
export function orgCutovers(): OrgCutoverSetting {
  if (setting === null) {
    setting = new OrgCutoverSetting(experientialOrgCutoversFetch());
    setting.start();
  }
  return setting;
}

/** Whether Experiential's log ingest is configured on this jawn. */
export function ingestConfigured(env: NodeJS.ProcessEnv = process.env): boolean {
  return Boolean(env.EXPERIENTIAL_INGEST_URL && env.EXPERIENTIAL_INGEST_SECRET);
}

/**
 * The async-log sink for an org: the env's LOG_SINK where the org is not in
 * the map (or the ingest is not configured, which is logged), else "both" for
 * dual / ours_reads and "experiential" for ours. Never moves an org backwards
 * from an env that already sends everything to Experiential.
 */
export function asyncLogModeForStage(
  base: LogSinkMode,
  stage: OrgStage | null,
  ingest: boolean
): LogSinkMode {
  if (stage === null || base === "experiential") {
    return base;
  }
  if (!ingest) {
    console.error(`org_cutover_ignored reason=ingest_unconfigured stage=${stage}`);
    return base;
  }
  return stage === "ours" ? "experiential" : "both";
}

/** The sink for this org's async log on this process. */
export function asyncLogModeForOrg(
  base: LogSinkMode,
  organizationId: string,
  cutovers: OrgCutoverSetting = orgCutovers(),
  env: NodeJS.ProcessEnv = process.env
): LogSinkMode {
  return asyncLogModeForStage(base, cutovers.stage(organizationId), ingestConfigured(env));
}

/** Whether this process may ever send an async log to Experiential (starts the outbox drain). */
export function experientialLogsPossible(
  base: LogSinkMode,
  env: NodeJS.ProcessEnv = process.env
): boolean {
  return base !== "sqs" || (experientialOrgCutoversFetch(env) !== null && ingestConfigured(env));
}
