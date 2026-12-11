/**
 * Helicone-Fallbacks targets are attempts of one request (review 1b failover parity).
 */
import { describe, expect, it, vi } from "vitest";
import { AttemptFinality } from "../../src/lib/ai-gateway/types";
import { runFallbacks } from "../../src/routers/fallbackAttempts";

function request() {
  const finalities: AttemptFinality[] = [];
  return {
    finalities,
    wrapper: {
      remapHeaders: vi.fn(),
      setBodyKeyOverride: vi.fn(),
      setFallbackFinality: (finality: AttemptFinality | undefined) => {
        if (finality) finalities.push(finality);
      },
    },
  };
}

const targets = [
  { "target-url": "http://127.0.0.1:18081", headers: {}, onCodes: [{ from: 500, to: 599 }] },
  { "target-url": "http://127.0.0.1:18080", headers: {}, onCodes: [{ from: 500, to: 599 }] },
];

describe("runFallbacks", () => {
  it("marks a first target that answered a real 5xx non-final and the answered one final", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { finalities, wrapper } = request();
    const forwarder = vi.fn(async (target: string | null) =>
      target === "http://127.0.0.1:18081"
        ? new Response("upstream down", { status: 503 })
        : Response.json({ ok: true })
    );
    const response = await runFallbacks(wrapper, forwarder, targets);
    expect(response?.status).toBe(200);
    expect(response?.headers.get("helicone-fallback-index")).toBe("1");
    expect(finalities.map((f) => f.index)).toEqual([0, 1]);
    expect(await finalities[0].final).toBe(false);
    expect(await finalities[1].final).toBe(true);
  });

  it("a single target answered at once is final", async () => {
    const { finalities, wrapper } = request();
    await runFallbacks(wrapper, async () => Response.json({ ok: true }), targets);
    expect(finalities).toHaveLength(1);
    expect(await finalities[0].final).toBe(true);
  });

  it("the last target is final even when it fails", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const { finalities, wrapper } = request();
    const response = await runFallbacks(
      wrapper,
      async () => new Response("", { status: 502 }),
      targets
    );
    expect(response?.status).toBe(502);
    expect(await finalities[0].final).toBe(false);
    expect(await finalities[1].final).toBe(true);
  });
});
