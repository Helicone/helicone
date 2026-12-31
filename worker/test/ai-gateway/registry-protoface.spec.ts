import { beforeEach, describe, it, vi } from "vitest";
import "../setup";
import { runGatewayTest } from "./test-framework";

const models = [
  ["deepseek-v4.1-flash-1214", "deepseek/deepseek-v4.1-flash-1214"],
  ["kimi-k3.1-pro", "moonshotai/kimi-k3.1-pro"],
  ["glm-5.3", "z-ai/glm-5.3"],
  ["glm-5.3-flash", "z-ai/glm-5.3-flash"],
] as const;

describe("Protoface BYOK registry", () => {
  beforeEach(() => vi.clearAllMocks());

  it.each(models)(
    "routes %s with the exact API model ID and customer key",
    (model, apiModel) =>
      runGatewayTest({
        model: `${model}/protoface`,
        expected: {
          providers: [
            {
              url: "https://llm.protoface.com/v1/chat/completions",
              response: "success",
              model: apiModel,
              expects: {
                headers: { Authorization: "Bearer test-protoface-api-key" },
                escrowInfo: false,
              },
            },
          ],
          finalStatus: 200,
        },
      })
  );
});
