import { describe, expect, it } from "vitest";
import { secretAdmits } from "../../src/lib/experiential/logBuilderServer";

describe("secretAdmits", () => {
  it("admits everything when no secret is configured", () => {
    expect(secretAdmits(undefined, undefined)).toBe(true);
    expect(secretAdmits("", "anything")).toBe(true);
  });

  it("requires the exact secret when one is configured", () => {
    const secret = "s".repeat(32);
    expect(secretAdmits(secret, secret)).toBe(true);
    expect(secretAdmits(secret, [secret])).toBe(true);
    expect(secretAdmits(secret, undefined)).toBe(false);
    expect(secretAdmits(secret, "")).toBe(false);
    expect(secretAdmits(secret, "s".repeat(31))).toBe(false);
    expect(secretAdmits(secret, "t".repeat(32))).toBe(false);
  });
});
