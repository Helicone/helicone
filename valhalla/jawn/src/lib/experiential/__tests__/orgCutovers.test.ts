import {
  ORG_CUTOVERS_PATH,
  OrgCutoverSetting,
  asyncLogModeForOrg,
  asyncLogModeForStage,
  experientialLogsPossible,
  experientialOrgCutoversFetch,
  orgCutoversSignature,
  parseOrgCutovers,
} from "../orgCutovers";

const ORG = "6f1c1f9e-1f2a-4b6e-9d0c-2b8f0f3a7e11";
const OTHER = "0b7a2c55-9a43-4c1e-8f7e-3d2e1c0b9a88";
const KEY = "k".repeat(32);
const ENV = {
  EXPERIENTIAL_BILLING_BASE_URL: "https://api.example.test/",
  EXPERIENTIAL_BILLING_KEY: KEY,
  EXPERIENTIAL_INGEST_URL: "https://ingest.example.test",
  EXPERIENTIAL_INGEST_SECRET: "s",
} as NodeJS.ProcessEnv;

function settingWith(map: Record<string, string>): Promise<OrgCutoverSetting> {
  const s = new OrgCutoverSetting(async () => parseOrgCutovers({ orgs: map }));
  return s.refresh().then(() => s);
}

describe("org cutovers", () => {
  beforeEach(() => jest.spyOn(console, "error").mockImplementation(() => {}));
  afterEach(() => jest.restoreAllMocks());

  it("signs the golden vector agreed with Experiential", () => {
    expect(orgCutoversSignature(KEY, 1767225600)).toBe(
      "058d8a104aba8f9c1ed2000724ef89ad66faff5c68757e57af21e366e85d883f"
    );
  });

  it("reads orgs (not worker_orgs), lower-cases ids, drops bad rows", () => {
    const map = parseOrgCutovers({
      orgs: { [ORG.toUpperCase()]: "ours", "not-a-uuid": "dual", [OTHER]: "bogus" },
      worker_orgs: { [OTHER]: "ours" },
    });
    expect([...map.entries()]).toEqual([[ORG, "ours"]]);
    expect(() => parseOrgCutovers({ worker_orgs: {} })).toThrow();
  });

  it("maps stages to the async-log sink; an unmapped org keeps the env's", () => {
    for (const base of ["sqs", "both", "experiential"] as const) {
      expect(asyncLogModeForStage(base, null, true)).toBe(base);
    }
    expect(asyncLogModeForStage("sqs", "dual", true)).toBe("both");
    expect(asyncLogModeForStage("sqs", "ours_reads", true)).toBe("both");
    expect(asyncLogModeForStage("sqs", "ours", true)).toBe("experiential");
    expect(asyncLogModeForStage("both", "ours", true)).toBe("experiential");
    expect(asyncLogModeForStage("experiential", "dual", true)).toBe("experiential");
    // No ingest configured: nothing moves.
    expect(asyncLogModeForStage("sqs", "ours", false)).toBe("sqs");
  });

  it("routes per org through the setting", async () => {
    const s = await settingWith({ [ORG]: "dual" });
    expect(asyncLogModeForOrg("sqs", ORG, s, ENV)).toBe("both");
    expect(asyncLogModeForOrg("sqs", ORG.toUpperCase(), s, ENV)).toBe("both");
    expect(asyncLogModeForOrg("sqs", OTHER, s, ENV)).toBe("sqs");
  });

  it("before the first read every org is Helicone's; a failed read keeps the last good map", async () => {
    let fail = false;
    const s = new OrgCutoverSetting(async () => {
      if (fail) throw new Error("down");
      return parseOrgCutovers({ orgs: { [ORG]: "ours" } });
    });
    expect(s.stage(ORG)).toBeNull();
    await s.refresh();
    expect(s.stage(ORG)).toBe("ours");
    fail = true;
    await s.refresh();
    expect(s.stage(ORG)).toBe("ours");
  });

  it("is not configured without an https base and a 32-byte key (EU jawn)", () => {
    expect(experientialOrgCutoversFetch({} as NodeJS.ProcessEnv)).toBeNull();
    expect(
      experientialOrgCutoversFetch({ ...ENV, EXPERIENTIAL_BILLING_BASE_URL: "http://x" })
    ).toBeNull();
    expect(
      experientialOrgCutoversFetch({ ...ENV, EXPERIENTIAL_BILLING_KEY: "short" })
    ).toBeNull();
    const s = new OrgCutoverSetting(null);
    expect(s.enabled()).toBe(false);
    expect(asyncLogModeForOrg("sqs", ORG, s, ENV)).toBe("sqs");
  });

  it("fetches the signed path and refuses a non-2xx", async () => {
    const urls: string[] = [];
    const fetchImpl = (async (url: string) => {
      urls.push(url);
      return { ok: true, json: async () => ({ orgs: { [ORG]: "ours_reads" } }) };
    }) as unknown as typeof fetch;
    const read = experientialOrgCutoversFetch(ENV, fetchImpl, () => 1767225480_000)!;
    const map = await read();
    expect(map.get(ORG)).toBe("ours_reads");
    expect(urls).toEqual([
      `https://api.example.test${ORG_CUTOVERS_PATH}?expires=1767225600&signature=058d8a104aba8f9c1ed2000724ef89ad66faff5c68757e57af21e366e85d883f`,
    ]);
    const refusing = experientialOrgCutoversFetch(
      ENV,
      (async () => ({ ok: false, status: 403 })) as unknown as typeof fetch
    )!;
    await expect(refusing()).rejects.toThrow("403");
  });

  it("starts the outbox drain only where a log can reach the ingest", () => {
    expect(experientialLogsPossible("sqs", {} as NodeJS.ProcessEnv)).toBe(false);
    expect(experientialLogsPossible("both", {} as NodeJS.ProcessEnv)).toBe(true);
    expect(experientialLogsPossible("sqs", ENV)).toBe(true);
    expect(
      experientialLogsPossible("sqs", { ...ENV, EXPERIENTIAL_INGEST_URL: undefined })
    ).toBe(false);
  });
});
