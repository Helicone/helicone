import {
  MeterWindowsSetting,
  STALE_MS,
  experientialWindowsFetch,
  jawnMetersRequest,
  meterWindowsSignature,
  parseWindows,
  windowsFromEnv,
} from "../meterWindows";

// The cutover as runtime windows, the same rule as Experiential's
// explabs/helicone/meter_windows.py: created inside a window is
// Experiential's, outside every window jawn's.
const T = new Date("2026-12-10T00:00:00.000Z");
const S = new Date("2026-12-11T00:00:00.000Z");
const T2 = new Date("2026-12-12T00:00:00.000Z");

describe("meter windows", () => {
  it("signs the same golden vector as Experiential", () => {
    expect(meterWindowsSignature("k".repeat(40), 1796644860)).toBe(
      "d92145e9bd1de672fbd6ad23e4db66ddaa5e3aef4e201d108b8da4a33f507d89"
    );
  });

  it("meters requests outside every window, by creation time", () => {
    const windows = [
      { startsAt: T, stopsAt: S },
      { startsAt: T2, stopsAt: null },
    ];
    expect(jawnMetersRequest(new Date("2026-12-09T23:59:59.999Z"), windows)).toBe(true);
    expect(jawnMetersRequest(T, windows)).toBe(false);
    expect(jawnMetersRequest(S, windows)).toBe(true);
    expect(jawnMetersRequest(new Date("2026-12-11T12:00:00Z"), windows)).toBe(true);
    expect(jawnMetersRequest(T2, windows)).toBe(false);
  });

  it("meters everything with no window, and when the windows are unknown", () => {
    expect(jawnMetersRequest(T, [])).toBe(true);
    expect(jawnMetersRequest(T, null)).toBe(true);
  });

  it("reads STRIPE_METER_CUTOVER_AT as one open window, refusing a bare time", () => {
    expect(windowsFromEnv({} as NodeJS.ProcessEnv)).toEqual([]);
    expect(
      windowsFromEnv({ STRIPE_METER_CUTOVER_AT: "2026-12-10T01:00:00+01:00" } as unknown as NodeJS.ProcessEnv)
    ).toEqual([{ startsAt: T, stopsAt: null }]);
    expect(() =>
      windowsFromEnv({ STRIPE_METER_CUTOVER_AT: "2026-12-10T00:00:00" } as unknown as NodeJS.ProcessEnv)
    ).toThrow();
  });

  it("parses Experiential's answer and refuses a malformed one", () => {
    expect(
      parseWindows({
        windows: [{ starts_at: "2026-12-10T00:00:00Z", stops_at: "2026-12-11T00:00:00Z" }],
      })
    ).toEqual([{ startsAt: T, stopsAt: S }]);
    expect(() => parseWindows({})).toThrow();
    expect(() => parseWindows({ windows: [{ starts_at: "2026-12-10T00:00:00" }] })).toThrow();
  });
});

describe("the runtime setting (no restart)", () => {
  it("meters everything until the first read, then follows every change", async () => {
    let now = 1_000_000;
    let answer = [{ startsAt: T, stopsAt: null as Date | null }];
    const setting = new MeterWindowsSetting(async () => answer, [], () => now);
    expect(setting.current()).toBeNull();
    await setting.refresh();
    expect(setting.current()).toEqual([{ startsAt: T, stopsAt: null }]);
    // The rollback is a write on Experiential's side: the next refresh sees it.
    answer = [{ startsAt: T, stopsAt: S }];
    now += 30_000;
    await setting.refresh();
    expect(setting.current()).toEqual([{ startsAt: T, stopsAt: S }]);
  });

  it("keeps the last windows through a failed read, and meters everything once stale", async () => {
    let now = 1_000_000;
    let fail = false;
    const setting = new MeterWindowsSetting(
      async () => {
        if (fail) throw new Error("down");
        return [{ startsAt: T, stopsAt: null }];
      },
      [],
      () => now
    );
    await setting.refresh();
    fail = true;
    now += 60_000;
    await setting.refresh();
    expect(setting.current()).toEqual([{ startsAt: T, stopsAt: null }]);
    now += STALE_MS;
    expect(setting.current()).toBeNull();
  });

  it("uses STRIPE_METER_CUTOVER_AT where nothing can be read", () => {
    const setting = new MeterWindowsSetting(null, [{ startsAt: T, stopsAt: null }]);
    expect(setting.current()).toEqual([{ startsAt: T, stopsAt: null }]);
    expect(experientialWindowsFetch({} as NodeJS.ProcessEnv)).toBeNull();
  });

  it("reads Experiential's endpoint signed", async () => {
    const seen: string[] = [];
    const fetchImpl = (async (url: string) => {
      seen.push(url);
      return {
        ok: true,
        json: async () => ({ windows: [{ starts_at: "2026-12-10T00:00:00Z", stops_at: null }] }),
      };
    }) as unknown as typeof fetch;
    const read = experientialWindowsFetch(
      {
        EXPERIENTIAL_BILLING_BASE_URL: "https://api.example.test/",
        EXPERIENTIAL_BILLING_KEY: "k".repeat(40),
      } as unknown as NodeJS.ProcessEnv,
      fetchImpl,
      () => 1796644740 * 1000
    );
    expect(await read!()).toEqual([{ startsAt: T, stopsAt: null }]);
    expect(seen[0]).toBe(
      "https://api.example.test/api/helicone/billing/meter-windows?expires=1796644860&signature=d92145e9bd1de672fbd6ad23e4db66ddaa5e3aef4e201d108b8da4a33f507d89"
    );
  });
});
