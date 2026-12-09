/**
 * Helicone-Fallbacks: forward to each target in turn, each one an attempt.
 *
 * Helicone logged every target it forwarded to as its own request_response_rmt
 * row under one request id. Experiential keeps the attempt the caller is
 * answered from as the request and earlier ones in their own table, so each
 * forward carries an AttemptFinality: false once a later target is tried, true
 * for the one returned (review 1b: a first target answering a real 5xx was
 * stored as a second "final" row and collapsed into the answered one).
 */
import { AttemptFinality } from "../lib/ai-gateway/types";
import { HeliconeFallback } from "../lib/models/HeliconeHeaders";

export interface FallbackRequest {
  remapHeaders(headers: Headers): void;
  setBodyKeyOverride(override: object): void;
  setFallbackFinality(finality: AttemptFinality | undefined): void;
}

export async function runFallbacks(
  request: FallbackRequest,
  forwarder: (targetBaseUrl: string | null) => Promise<Response>,
  fallbacks: HeliconeFallback[]
): Promise<Response | undefined> {
  let previous: AttemptFinality | undefined;
  try {
    for (let i = 0; i < fallbacks.length; i += 1) {
      const {
        "target-url": targetBaseUrl,
        headers,
        onCodes,
        bodyKeyOverride,
      } = fallbacks[i];
      const remappedHeaders = new Headers();
      for (const [key, value] of Object.entries(headers)) {
        remappedHeaders.set(key, value);
      }
      request.remapHeaders(remappedHeaders);
      if (bodyKeyOverride) {
        request.setBodyKeyOverride(bodyKeyOverride);
      }
      const finality = new AttemptFinality(i);
      previous?.resolve(false);
      previous = finality;
      request.setFallbackFinality(finality);
      const response = await forwarder(targetBaseUrl);
      const retry =
        onCodes.find((code) =>
          typeof code === "number"
            ? code === response.status
            : response.status >= code.from && response.status <= code.to
        ) && i !== fallbacks.length - 1;
      if (retry) {
        console.log(targetBaseUrl, "failed, trying next fallback");
      } else {
        response.headers.set("helicone-fallback-index", i.toString());
        return response;
      }
    }
    return undefined;
  } finally {
    previous?.resolve(true);
  }
}
