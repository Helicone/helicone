import { jawnMetersRequest, meterCutoverAt } from "../StripeLogHandler";

// The same instant T on both sides, by creation time. Experiential's side is
// explabs/helicone/stripe_meter.py (MeterSyncSettings.cutover_at), tested with
// the mirror cases: created before T is jawn's, at or after T is Experiential's.
describe("shared Stripe meter cutover", () => {
  const T = "2026-12-10T00:00:00.000Z";
  const env = { STRIPE_METER_CUTOVER_AT: T } as unknown as NodeJS.ProcessEnv;

  it("meters requests created before T, whenever they are processed", () => {
    const cutover = meterCutoverAt(env);
    expect(jawnMetersRequest(new Date("2026-12-09T23:59:59.999Z"), cutover)).toBe(true);
  });

  it("never meters a request created at or after T", () => {
    const cutover = meterCutoverAt(env);
    expect(jawnMetersRequest(new Date(T), cutover)).toBe(false);
    expect(jawnMetersRequest(new Date("2026-12-10T00:00:00.001Z"), cutover)).toBe(false);
  });

  it("meters everything when unset (before the move)", () => {
    expect(meterCutoverAt({} as NodeJS.ProcessEnv)).toBeNull();
    expect(jawnMetersRequest(new Date("2030-01-01T00:00:00Z"), null)).toBe(true);
  });

  it("refuses an instant without a time zone or that is not a time", () => {
    expect(() =>
      meterCutoverAt({ STRIPE_METER_CUTOVER_AT: "2026-12-10T00:00:00" } as unknown as NodeJS.ProcessEnv)
    ).toThrow();
    expect(() =>
      meterCutoverAt({ STRIPE_METER_CUTOVER_AT: "soonZ" } as unknown as NodeJS.ProcessEnv)
    ).toThrow();
    expect(
      meterCutoverAt({ STRIPE_METER_CUTOVER_AT: "2026-12-10T01:00:00+01:00" } as unknown as NodeJS.ProcessEnv)?.toISOString()
    ).toBe(T);
  });
});
