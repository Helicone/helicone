/**
 * Which failed attempts are logged, as on Helicone (verify-2b N3, 2026-12-10).
 *
 * A request's log completes only once its response body has been read
 * (ReadableInterceptor is pull-based). Helicone's own history stores a failed
 * attempt as its own row exactly where the worker reads that attempt's body:
 * the AI Gateway reads every failed attempt to build its error
 * (AttemptExecutor -> buildErrorMessage), and Helicone holds 1,681 such
 * request ids with an openai 401 then an openrouter 403 (and a 404 then 500).
 * A Helicone-Fallbacks target that is skipped is never read, and Helicone's
 * history holds no such attempt; Experiential keeps that parity.
 */
import { describe, expect, it, vi } from "vitest";
import { buildErrorMessage } from "@helicone-package/cost/models/provider-helpers";
import { ReadableInterceptor } from "../../src/lib/util/ReadableInterceptor";
import { runFallbacks } from "../../src/routers/fallbackAttempts";
import { AttemptFinality } from "../../src/lib/ai-gateway/types";

function intercepted(status: number, body: string) {
  const source = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode(body));
      controller.close();
    },
  });
  // A short wait: the test needs "done" quickly, or "timeout" when never read.
  const interceptor = new ReadableInterceptor(source, false, undefined, "done", 300);
  return { interceptor, response: new Response(interceptor.stream, { status }) };
}

describe("a failed attempt's log", () => {
  for (const [provider, status] of [
    ["openai", 401],
    ["openrouter", 403],
    ["openrouter", 404],
    ["openrouter", 500],
  ] as const) {
    it(`completes for an AI Gateway ${status} from ${provider} (its body is read)`, async () => {
      const { interceptor, response } = intercepted(
        status,
        JSON.stringify({ error: { message: "denied" } })
      );
      const built = await buildErrorMessage(
        { provider } as Parameters<typeof buildErrorMessage>[0],
        response
      );
      expect(built.error).toBeNull();
      const completed = await interceptor.waitForStream();
      expect(completed.reason).toBe("done");
      expect(completed.body.join("")).toContain("denied");
    });
  }

  it("never completes for a skipped Helicone-Fallbacks target (parity: Helicone stores none)", async () => {
    vi.spyOn(console, "log").mockImplementation(() => {});
    const skipped = intercepted(401, JSON.stringify({ error: { message: "bad key" } }));
    const finalities: AttemptFinality[] = [];
    const forwarder = vi.fn(async (target: string | null) =>
      target === "http://127.0.0.1:18081" ? skipped.response : Response.json({ ok: true })
    );
    const response = await runFallbacks(
      {
        remapHeaders: vi.fn(),
        setBodyKeyOverride: vi.fn(),
        setFallbackFinality: (finality: AttemptFinality | undefined) => {
          if (finality) finalities.push(finality);
        },
      },
      forwarder,
      [
        { "target-url": "http://127.0.0.1:18081", headers: {}, onCodes: [401] },
        { "target-url": "http://127.0.0.1:18080", headers: {}, onCodes: [401] },
      ]
    );
    expect(response?.status).toBe(200);
    expect(await finalities[0].final).toBe(false);
    // Unread: only the interceptor's own deadline ends the wait (30 minutes in
    // the worker, past any background work Cloudflare allows), never "done".
    const outcome = await skipped.interceptor.waitForStream();
    expect(outcome.reason).toBe("timeout");
  }, 10_000);
});
