/**
 * Request and response bodies from Experiential's body storage.
 *
 * With HELICONE_BODY_STORE=experiential, a request's bodies are not in any S3
 * bucket jawn can read: Experiential keeps them encrypted per organization.
 * Where jawn used to hand out a pre-signed S3 URL for
 * `organizations/<org>/requests/<id>/(raw_)request_response_body`, it signs a
 * link to Experiential's body route instead. The route checks the signature,
 * reads the body through Experiential's one body reader (so consent,
 * retention and erasure decide at read time) and answers the same
 * `{"request": ..., "response": ...}` document, with any-origin CORS, so the
 * dashboard and jawn's own server-side fetches read it unchanged.
 *
 * The signature is HMAC-SHA256 (hex) with the key shared with Experiential
 * (EXPERIENTIAL_BODY_LINK_KEY, at least 32 bytes) over
 * `helicone-body-link.v1\n<org uuid, lower case>\n<request id>\n<expires>`.
 * Experiential's side is explabs/helicone/body_links.py; both pin one golden
 * vector in their tests. Unset (the default), bodies come from S3 as before.
 */
import { createHmac } from "crypto";

export const BODY_LINK_PATH = "/api/helicone/bodies";
const LABEL = "helicone-body-link.v1";
// Experiential refuses a link living longer than a day, as S3 URLs were 24 h.
const LINK_SECONDS = 23 * 3600;
const REQUEST_BODY_KEY =
  /^organizations\/([0-9a-fA-F-]{36})\/requests\/([^/]+)\/(?:raw_)?request_response_body$/;

export function isExperientialBodyStore(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const value = env.HELICONE_BODY_STORE ?? "s3";
  if (value !== "s3" && value !== "experiential") {
    throw new Error(`Unknown HELICONE_BODY_STORE: ${value}`);
  }
  return value === "experiential";
}

export function bodyLinkSignature(
  key: string,
  orgId: string,
  requestId: string,
  expires: number,
): string {
  return createHmac("sha256", key)
    .update(`${LABEL}\n${orgId.toLowerCase()}\n${requestId}\n${expires}`)
    .digest("hex");
}

export function experientialBodyLink(
  orgId: string,
  requestId: string,
  env: NodeJS.ProcessEnv = process.env,
  now: Date = new Date(),
): string {
  const base = env.EXPERIENTIAL_BODY_LINK_BASE_URL;
  const key = env.EXPERIENTIAL_BODY_LINK_KEY ?? "";
  if (!base || !base.startsWith("https://")) {
    throw new Error("EXPERIENTIAL_BODY_LINK_BASE_URL must be an https URL");
  }
  if (Buffer.byteLength(key) < 32) {
    throw new Error("EXPERIENTIAL_BODY_LINK_KEY must be at least 32 bytes");
  }
  const expires = Math.floor(now.getTime() / 1000) + LINK_SECONDS;
  const params = new URLSearchParams({
    org: orgId.toLowerCase(),
    request: requestId,
    expires: String(expires),
    signature: bodyLinkSignature(key, orgId, requestId, expires),
  });
  return `${base.replace(/\/+$/, "")}${BODY_LINK_PATH}?${params.toString()}`;
}

/** The (org, request) of a request-body object key, or null for any other key. */
export function requestBodyKeyParts(
  objectKey: string,
): { orgId: string; requestId: string } | null {
  const match = REQUEST_BODY_KEY.exec(objectKey);
  return match ? { orgId: match[1], requestId: match[2] } : null;
}
