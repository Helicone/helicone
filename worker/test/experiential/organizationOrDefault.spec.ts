/**
 * A Helicone database outage must not drop logs (verify 3, E5b).
 */
import { describe, expect, it, vi } from "vitest";
import { organizationOrDefault } from "../../src/lib/dbLogger/DBLoggable";

describe("organizationOrDefault", () => {
  it("returns the org when the database answers", async () => {
    const org = { tier: "pro", id: "o1", percentLog: 50_000, freeLimitExceeded: null };
    const db = { getOrganization: vi.fn(async () => ({ data: org, error: null })) };
    expect(await organizationOrDefault(db as never, "o1")).toEqual(org);
  });

  it("logs with defaults when the database refuses or throws", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const refusing = {
      getOrganization: vi.fn(async () => ({ data: null, error: "503 PostgREST" })),
    };
    const throwing = {
      getOrganization: vi.fn(async () => {
        throw new Error("ECONNREFUSED");
      }),
    };
    for (const db of [refusing, throwing]) {
      expect(await organizationOrDefault(db as never, "o2")).toEqual({
        tier: "unknown",
        id: "o2",
        percentLog: 100_000,
        freeLimitExceeded: null,
      });
    }
    errors.mockRestore();
  });
});
