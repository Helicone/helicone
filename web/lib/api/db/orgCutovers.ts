/**
 * The per-org canary map on web: which orgs' dashboard ClickHouse reads are
 * served by Experiential's ClickHouse (through the relay) instead of
 * Helicone's.
 *
 * The same signed read as jawn (valhalla/jawn/src/lib/experiential/
 * orgCutovers.ts): `GET {EXPERIENTIAL_BILLING_BASE_URL}/api/helicone/
 * org-cutovers`, HMAC-SHA256 (hex) under EXPERIENTIAL_BILLING_KEY over
 * `helicone-org-cutovers.v1\n<expires>`, reading `orgs`. Serverless functions
 * cannot keep a timer, so the map is refreshed on read once it is
 * REFRESH_MS old (one refresh at a time, bounded by TIMEOUT_MS). A failed read
 * keeps the last good map; an instance that has never read it treats every
 * org as Helicone's. Without the base URL, the key, HELICONE_CH_RELAY_URL and
 * HELICONE_CH_RELAY_KEY nothing is read and nothing changes.
 */
import { createHmac } from "crypto";

export const ORG_CUTOVERS_PATH = "/api/helicone/org-cutovers";
const LABEL = "helicone-org-cutovers.v1";
const SIGNED_SECONDS = 120;
const TIMEOUT_MS = 2_000;
export const REFRESH_MS = 30_000;

export type OrgStage = "dual" | "ours_reads" | "ours";
const STAGES: readonly string[] = ["dual", "ours_reads", "ours"];
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function orgCutoversSignature(key: string, expires: number): string {
  return createHmac("sha256", key).update(`${LABEL}\n${expires}`).digest("hex");
}

export function parseOrgCutovers(body: unknown): Map<string, OrgStage> {
  const orgs = (body as { orgs?: unknown })?.orgs;
  if (orgs === null || typeof orgs !== "object" || Array.isArray(orgs)) {
    throw new Error("org cutovers answer has no orgs map");
  }
  const map = new Map<string, OrgStage>();
  for (const [raw, stage] of Object.entries(orgs as Record<string, unknown>)) {
    const org = raw.toLowerCase();
    if (UUID.test(org) && STAGES.includes(stage as string)) {
      map.set(org, stage as OrgStage);
    }
  }
  return map;
}

export function readsOnExperiential(stage: OrgStage | null): boolean {
  return stage === "ours_reads" || stage === "ours";
}

export interface RelayTarget {
  url: string;
  key: string;
}

/** The relay web reads Experiential's ClickHouse through, or null. */
export function relayTarget(
  env: NodeJS.ProcessEnv = process.env,
): RelayTarget | null {
  const url = (env.HELICONE_CH_RELAY_URL ?? "").replace(/\/+$/, "");
  const key = env.HELICONE_CH_RELAY_KEY ?? "";
  if (!url.startsWith("https://") || Buffer.byteLength(key, "utf8") < 32) {
    return null;
  }
  return { url, key };
}

type Fetcher = typeof fetch;

export class OrgCutoverReader {
  private map = new Map<string, OrgStage>();
  private lastRead = Number.NEGATIVE_INFINITY;
  private pending: Promise<void> | null = null;

  constructor(
    private readonly env: NodeJS.ProcessEnv = process.env,
    private readonly fetchImpl: Fetcher = fetch,
    private readonly now: () => number = Date.now,
  ) {}

  configured(): boolean {
    const base = this.env.EXPERIENTIAL_BILLING_BASE_URL ?? "";
    const key = this.env.EXPERIENTIAL_BILLING_KEY ?? "";
    return (
      base.startsWith("https://") &&
      Buffer.byteLength(key, "utf8") >= 32 &&
      relayTarget(this.env) !== null
    );
  }

  private async read(): Promise<void> {
    const base = (this.env.EXPERIENTIAL_BILLING_BASE_URL ?? "").replace(/\/+$/, "");
    const key = this.env.EXPERIENTIAL_BILLING_KEY ?? "";
    const expires = Math.floor(this.now() / 1000) + SIGNED_SECONDS;
    const params = new URLSearchParams({
      expires: String(expires),
      signature: orgCutoversSignature(key, expires),
    });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), TIMEOUT_MS);
    try {
      const response = await this.fetchImpl(
        `${base}${ORG_CUTOVERS_PATH}?${params.toString()}`,
        { signal: controller.signal },
      );
      if (!response.ok) {
        throw new Error(`Experiential answered ${response.status}`);
      }
      this.map = parseOrgCutovers(await response.json());
      this.lastRead = this.now();
    } catch (error) {
      // Keep the last good map; try again on the next read.
      console.error(`org_cutovers_read_failed: ${error}`);
      this.lastRead = this.now() - REFRESH_MS + 5_000;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** The org's stage, refreshing the map first when it is due. */
  async stage(organizationId: string): Promise<OrgStage | null> {
    if (!this.configured()) {
      return null;
    }
    if (this.now() - this.lastRead >= REFRESH_MS) {
      this.pending ??= this.read().finally(() => {
        this.pending = null;
      });
      await this.pending;
    }
    return this.map.get(organizationId.toLowerCase()) ?? null;
  }
}

let reader: OrgCutoverReader | null = null;

/** Whether this org's ClickHouse reads go through the relay (this instance's map). */
export async function clickhouseReadsRelayed(
  organizationId: string,
): Promise<boolean> {
  reader ??= new OrgCutoverReader();
  return readsOnExperiential(await reader.stage(organizationId));
}
