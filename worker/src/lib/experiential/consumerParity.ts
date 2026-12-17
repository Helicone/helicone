/**
 * What Helicone's log consumer (jawn) does to a log before storing it, done
 * by the worker on Experiential's copy so the two stores read the same.
 */
import { DEFAULT_UUID } from "@helicone-package/llm-mapper/types";

function isCacheHit(cacheReferenceId: string | null | undefined): boolean {
  return !!cacheReferenceId && cacheReferenceId !== DEFAULT_UUID;
}

/**
 * The properties of Experiential's copy: the request's, plus what jawn's
 * StripeIntegrationHandler adds. It marks every cache hit skipped before it
 * reads any integration setting; its other skip reasons need an active Stripe
 * integration, which canary orgs must not have.
 */
export function experientialProperties(request: {
  properties?: Record<string, string>;
  cacheReferenceId?: string;
}): Record<string, string> {
  const properties = request.properties ?? {};
  if (isCacheHit(request.cacheReferenceId)) {
    return {
      ...properties,
      "helicone-stripe-integration-status": "skipped",
      "helicone-stripe-skip-reason": "cache-hit",
    };
  }
  return properties;
}

/**
 * Whether Experiential's copy goes without bodies. A cache hit never uploads
 * (the cached call passes S3_ENABLED=false), yet jawn's consumer stores it
 * with the referenced request's bodies (S3ReaderHandler): this request and the
 * cached response, both in hand here. So only the free-tier and omit-header
 * skips apply to a cache hit.
 */
export function experientialSkipsBodies(facts: {
  skipS3Storage: boolean;
  s3Enabled: boolean;
  cacheReferenceId: string | null | undefined;
}): boolean {
  if (facts.skipS3Storage) {
    return true;
  }
  return !facts.s3Enabled && !isCacheHit(facts.cacheReferenceId);
}
