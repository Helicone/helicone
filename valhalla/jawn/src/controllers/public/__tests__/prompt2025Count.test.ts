const totalPrompts = jest.fn();
jest.mock("../../../managers/prompt/PromptManager", () => ({
  Prompt2025Manager: jest.fn().mockImplementation(() => ({ totalPrompts })),
}));

import { Prompt2025Controller } from "../prompt2025Controller";
import { err, ok } from "../../../packages/common/result";

const request = { authParams: { organizationId: "org" } } as any;

describe("GET /v1/prompt-2025/count", () => {
  it("answers 200 with 0 for an organization with no prompts", async () => {
    totalPrompts.mockResolvedValueOnce(ok(0));
    const controller = new Prompt2025Controller();
    const result = await controller.getPrompt2025Count(request);
    expect(result).toEqual(ok(0));
    expect(controller.getStatus()).toBe(200);
  });

  it("answers 500 when the count cannot be read", async () => {
    totalPrompts.mockResolvedValueOnce(err("db down"));
    const controller = new Prompt2025Controller();
    await controller.getPrompt2025Count(request);
    expect(controller.getStatus()).toBe(500);
  });
});
