/**
 * Helicone's four best-effort side effects (PostHog, Lytix, Segment, webhooks)
 * on Experiential's log consumer (lib/experiential/experientialConsumer.ts).
 *
 * Helicone's own consumer fired them without awaiting and deleted the queue
 * message first, so a stopping pod lost whatever was still in flight (and
 * posthog-node's buffer, which nothing flushed). Here the consumer awaits
 * them, bounded per message, before it deletes the message; a message whose
 * side effects did not finish is not deleted and comes back (at least once).
 *
 * A destination that answered with an error (a customer's webhook endpoint,
 * an invalid PostHog key) is a finished attempt, as on Helicone, which never
 * retried any of the four: redelivering for it would fire the message's other
 * side effects again, up to the queue's maxReceiveCount times.
 *
 * A redelivered message fires its side effects again. They carry stable ids
 * so a receiver can merge the copies: the webhook body's request_id (Helicone's
 * payload has no other idempotency field), Lytix's logId (the request id),
 * Segment's messageId and PostHog's event uuid (both derived from the request
 * id below).
 */
import { createHash } from "crypto";

/** Milliseconds one message's side effects may take before it is left for redelivery. */
export function sideEffectsTimeoutMs(
  env: NodeJS.ProcessEnv = process.env
): number {
  const raw = env.EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS ?? "150";
  const seconds = Number(raw);
  if (!Number.isInteger(seconds) || seconds < 1 || seconds > 600) {
    throw new Error(
      "EXPERIENTIAL_SIDE_EFFECTS_TIMEOUT_SECONDS must be an integer from 1 to 600"
    );
  }
  return seconds * 1000;
}

/** A UUID fixed by (kind, request id): the same event gets the same id on every delivery. */
export function stableEventUuid(kind: string, requestId: string): string {
  const hex = createHash("sha256")
    .update(`${kind}:${requestId}`)
    .digest("hex")
    .slice(0, 32)
    .split("");
  // RFC 9562 layout: version 8 (custom), variant 10xx.
  hex[12] = "8";
  hex[16] = ((parseInt(hex[16], 16) & 0x3) | 0x8).toString(16);
  const s = hex.join("");
  return `${s.slice(0, 8)}-${s.slice(8, 12)}-${s.slice(12, 16)}-${s.slice(16, 20)}-${s.slice(20)}`;
}

/** Segment's messageId for one request's event (at most 100 characters). */
export function segmentMessageId(requestId: string): string {
  return `helicone-request-${requestId}`.slice(0, 100);
}

export type SideEffectsVerdict =
  | { done: true }
  | { done: false; reason: "timeout" | "error" | "draining"; detail?: string };

/** Run every side effect; done only when all finished within the bound. */
export async function awaitSideEffects(
  effects: Array<() => Promise<unknown>>,
  timeoutMs: number
): Promise<SideEffectsVerdict> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<SideEffectsVerdict>((resolve) => {
    timer = setTimeout(
      () => resolve({ done: false, reason: "timeout" }),
      timeoutMs
    );
  });
  const all = Promise.all(effects.map((effect) => effect())).then(
    (): SideEffectsVerdict => ({ done: true }),
    (error: unknown): SideEffectsVerdict => ({
      done: false,
      reason: "error",
      detail: error instanceof Error ? error.message : String(error),
    })
  );
  try {
    return await Promise.race([all, timeout]);
  } finally {
    clearTimeout(timer);
  }
}
