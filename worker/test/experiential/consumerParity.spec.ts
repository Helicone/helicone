import { describe, expect, it } from "vitest";
import {
  experientialProperties,
  experientialSkipsBodies,
} from "../../src/lib/experiential/consumerParity";

const DEFAULT = "00000000-0000-0000-0000-000000000000";
const HIT = "6f1c1f9e-1f2a-4b6e-9d0c-2b8f0f3a7e11";

describe("Experiential's copy matches what Helicone's consumer stores", () => {
  it("adds the Stripe integration's cache-hit skip to a cache hit only", () => {
    expect(experientialProperties({ properties: { a: "1" }, cacheReferenceId: HIT })).toEqual({
      a: "1",
      "helicone-stripe-integration-status": "skipped",
      "helicone-stripe-skip-reason": "cache-hit",
    });
    expect(experientialProperties({ properties: { a: "1" }, cacheReferenceId: DEFAULT })).toEqual({ a: "1" });
    expect(experientialProperties({ cacheReferenceId: undefined })).toEqual({});
  });

  it("keeps a cache hit's bodies (jawn reads the referenced request's), unless skipped for the tier or omit headers", () => {
    // The cached call passes S3_ENABLED=false.
    expect(experientialSkipsBodies({ skipS3Storage: false, s3Enabled: false, cacheReferenceId: HIT })).toBe(false);
    expect(experientialSkipsBodies({ skipS3Storage: true, s3Enabled: false, cacheReferenceId: HIT })).toBe(true);
    // Not a cache hit: unchanged.
    expect(experientialSkipsBodies({ skipS3Storage: false, s3Enabled: false, cacheReferenceId: DEFAULT })).toBe(true);
    expect(experientialSkipsBodies({ skipS3Storage: false, s3Enabled: true, cacheReferenceId: DEFAULT })).toBe(false);
    expect(experientialSkipsBodies({ skipS3Storage: true, s3Enabled: true, cacheReferenceId: undefined })).toBe(true);
  });
});
