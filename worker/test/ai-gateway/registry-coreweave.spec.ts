import { afterEach, beforeEach, describe, it, vi } from "vitest";
import { setSupabaseTestCase } from "../setup";
import { runGatewayTest } from "./test-framework";

describe("CoreWeave BYOK chat completions", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  afterEach(() => {
    setSupabaseTestCase(undefined);
  });

  it.each([
    ["gpt-oss-20b", "openai/gpt-oss-20b"],
    ["llama-3.1-8b-instruct", "meta-llama/Llama-3.1-8B-Instruct"],
  ])("routes %s to its upstream model ID", (model, providerModelId) =>
    runGatewayTest({
      model: `${model}/coreweave`,
      expected: {
        providers: [
          {
            url: "https://api.inference.wandb.ai/v1/chat/completions",
            response: "success",
            model: providerModelId,
            expects: {
              headers: { Authorization: "Bearer test-coreweave-api-key" },
              escrowInfo: false,
            },
          },
        ],
        finalStatus: 200,
      },
    })
  );

  it("requires an enabled Forge key even when Helicone credits are available", async () => {
    setSupabaseTestCase({ byokEnabled: false, creditsEnabled: true });
    await runGatewayTest({
      model: "gpt-oss-20b/coreweave",
      expected: {
        providers: [],
        finalStatus: 500,
        responseContains: "No available providers",
      },
    });
  });
});
