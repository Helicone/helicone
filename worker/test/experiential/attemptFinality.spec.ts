/**
 * AI Gateway attempts: each forwarded attempt learns whether it was the final one.
 * Helicone wrote one rmt row per attempt; Experiential keeps the final attempt as
 * the request and earlier ones in their own table, so each log carries this.
 */
import { describe, expect, it } from "vitest";
import { AttemptFinality } from "../../src/lib/ai-gateway/types";

describe("AttemptFinality", () => {
  it("a 401-then-403 failover: the first is non-final, the last final", async () => {
    // What SimpleAIGateway's forwarder does: a later forward settles the earlier one.
    const first = new AttemptFinality(0);
    const second = new AttemptFinality(first.index + 1);
    first.resolve(false);
    // handle() returns: the last forwarded attempt is final.
    second.resolve(true);
    expect([await first.final, await second.final]).toEqual([false, true]);
    expect([first.index, second.index]).toEqual([0, 1]);
  });

  it("settles once: the gateway's final word cannot flip an earlier verdict", async () => {
    const attempt = new AttemptFinality(0);
    attempt.resolve(false);
    attempt.resolve(true);
    expect(await attempt.final).toBe(false);
  });
});
