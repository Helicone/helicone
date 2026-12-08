/**
 * The worker's async-log route, end to end into a local Experiential stack.
 * Helicone's own Supabase is mocked (one key, one org); everything after
 * authentication is the real worker: DBLoggable, jawn's body processors, the
 * cost registry, the Experiential sink, and the platform's real ingest endpoint.
 */
import { env, SELF } from "cloudflare:test";
import { describe, expect, it, vi } from "vitest";

const ORG = (env as unknown as { E2E_ORG_ID: string }).E2E_ORG_ID;
const REQUEST_ID = (env as unknown as { E2E_REQUEST_ID: string }).E2E_REQUEST_ID;

vi.mock("@supabase/supabase-js", () => ({
  createClient: vi.fn(() => ({
    from: vi.fn((table: string) => {
      const chain: any = {
        select: vi.fn(() => chain),
        eq: vi.fn(() => chain),
        in: vi.fn(() => chain),
        single: vi.fn(() => {
          if (table === "helicone_api_keys") {
            return Promise.resolve({
              data: { id: 4242, organization_id: ORG, soft_delete: false },
              error: null,
            });
          }
          if (table === "organization") {
            return Promise.resolve({
              data: { id: ORG, tier: "pro", percent_to_log: 100000 },
              error: null,
            });
          }
          return Promise.resolve({ data: null, error: null });
        }),
        then: (resolve: any) => resolve({ data: [], error: null }),
      };
      return chain;
    }),
    rpc: vi.fn(() => Promise.resolve({ data: null, error: null })),
  })),
}));

describe("async log into Experiential", () => {
  // Only through run_e2e.sh, which names the harness's org (skipped in the unit run).
  it.skipIf(!ORG)("logs one request through the worker into the platform ingest", async () => {
    const start = Date.now() - 900;
    const response = await SELF.fetch("https://api.worker.helicone.ai/oai/v1/log", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer sk-helicone-e2e0000-0000000-0000000-0000000",
      },
      body: JSON.stringify({
        providerRequest: {
          url: "https://api.openai.com/v1/chat/completions",
          json: {
            model: "gpt-4o-mini",
            messages: [{ role: "user", content: "e2e-marker-question" }],
          },
          meta: {
            "Helicone-Request-Id": REQUEST_ID,
            "Helicone-User-Id": "e2e-user",
            "Helicone-Property-App": "e2e",
            "Helicone-Session-Id": "e2e-session",
            "Helicone-Session-Name": "E2E run",
            "Helicone-Session-Path": "/plan/answer",
          },
        },
        providerResponse: {
          json: {
            id: "chatcmpl-e2e",
            model: "gpt-4o-mini",
            choices: [{ index: 0, message: { role: "assistant", content: "e2e-marker-answer" } }],
            usage: { prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 },
          },
          status: 200,
          headers: {},
        },
        timing: {
          startTime: { seconds: Math.floor(start / 1000), milliseconds: start % 1000 },
          endTime: { seconds: Math.floor(Date.now() / 1000), milliseconds: Date.now() % 1000 },
        },
      }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
  });
});
