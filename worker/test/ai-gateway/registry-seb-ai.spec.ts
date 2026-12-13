import { describe, it, beforeEach, vi } from "vitest";
import "../setup";
import { runGatewayTest } from "./test-framework";
import { createOpenAIMockResponse } from "../test-utils";

// Define auth expectations for Seb AI provider
// Seb AI authenticates with an `X-API-Key` header instead of the
// standard `Authorization: Bearer <key>` header.
const sebAIAuthExpectations = {
  headers: {
    "X-API-Key": /^test-seb-ai-api-key$/,
  },
};

describe("Seb AI Registry Tests", () => {
  beforeEach(() => {
    // Clear all mocks between tests
    vi.clearAllMocks();
  });

  describe("BYOK Tests - seb-ai-s1", () => {
    describe("seb-ai-s1", () => {
      it("should handle seb-ai provider", () =>
        runGatewayTest({
          model: "seb-ai-s1/seb-ai",
          expected: {
            providers: [
              {
                url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
                response: "success",
                model: "seb-ai-s1",
                data: createOpenAIMockResponse("seb-ai-s1"),
                expects: sebAIAuthExpectations,
              },
            ],
            finalStatus: 200,
          },
        }),
      );
    });

    describe("seb-ai-s1-pro", () => {
      it("should handle seb-ai provider", () =>
        runGatewayTest({
          model: "seb-ai-s1-pro/seb-ai",
          expected: {
            providers: [
              {
                url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
                response: "success",
                model: "seb-ai-s1-pro",
                data: createOpenAIMockResponse("seb-ai-s1-pro"),
                expects: sebAIAuthExpectations,
              },
            ],
            finalStatus: 200,
          },
        }),
      );
    });
  });

  describe("BYOK Tests - seb-ai-s2", () => {
    describe("seb-ai-s2", () => {
      it("should handle seb-ai provider", () =>
        runGatewayTest({
          model: "seb-ai-s2/seb-ai",
          expected: {
            providers: [
              {
                url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
                response: "success",
                model: "seb-ai-s2",
                data: createOpenAIMockResponse("seb-ai-s2"),
                expects: sebAIAuthExpectations,
              },
            ],
            finalStatus: 200,
          },
        }),
      );
    });
  });

  describe("BYOK Tests - seb-ai-coder", () => {
    describe("seb-ai-coder", () => {
      it("should handle seb-ai provider", () =>
        runGatewayTest({
          model: "seb-ai-coder/seb-ai",
          expected: {
            providers: [
              {
                url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
                response: "success",
                model: "seb-ai-coder",
                data: createOpenAIMockResponse("seb-ai-coder"),
                expects: sebAIAuthExpectations,
              },
            ],
            finalStatus: 200,
          },
        }),
      );
    });
  });

  describe("BYOK Tests - seb-ai-s3", () => {
    describe("seb-ai-s3", () => {
      it("should handle seb-ai provider", () =>
        runGatewayTest({
          model: "seb-ai-s3/seb-ai",
          expected: {
            providers: [
              {
                url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
                response: "success",
                model: "seb-ai-s3",
                data: createOpenAIMockResponse("seb-ai-s3"),
                expects: sebAIAuthExpectations,
              },
            ],
            finalStatus: 200,
          },
        }),
      );
    });
  });

  describe("BYOK Tests - seb-ai-s4", () => {
    describe("seb-ai-s4", () => {
      it("should handle seb-ai provider", () =>
        runGatewayTest({
          model: "seb-ai-s4/seb-ai",
          expected: {
            providers: [
              {
                url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
                response: "success",
                model: "seb-ai-s4",
                data: createOpenAIMockResponse("seb-ai-s4"),
                expects: sebAIAuthExpectations,
              },
            ],
            finalStatus: 200,
          },
        }),
      );
    });

    describe("seb-ai-s4-1", () => {
      it("should handle seb-ai provider", () =>
        runGatewayTest({
          model: "seb-ai-s4-1/seb-ai",
          expected: {
            providers: [
              {
                url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
                response: "success",
                model: "seb-ai-s4-1",
                data: createOpenAIMockResponse("seb-ai-s4-1"),
                expects: sebAIAuthExpectations,
              },
            ],
            finalStatus: 200,
          },
        }),
      );
    });
  });

  describe("Tool Calling Tests", () => {
    it("should handle tool calls with seb-ai provider", () =>
      runGatewayTest({
        model: "seb-ai-s3/seb-ai",
        request: {
          body: {
            messages: [
              {
                role: "user",
                content: "What is the weather in San Francisco?",
              },
            ],
            tools: [
              {
                type: "function",
                function: {
                  name: "get_weather",
                  description: "Get the weather for a location",
                  parameters: {
                    type: "object",
                    properties: {
                      location: {
                        type: "string",
                        description: "The location to get the weather for",
                      },
                    },
                    required: ["location"],
                  },
                },
              },
            ],
            tool_choice: "auto",
            temperature: 0.7,
            max_tokens: 1000,
          },
        },
        expected: {
          providers: [
            {
              url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
              response: "success",
              model: "seb-ai-s3",
              data: createOpenAIMockResponse("seb-ai-s3"),
              expects: {
                ...sebAIAuthExpectations,
                bodyContains: [
                  "tools",
                  "tool_choice",
                  "get_weather",
                  "temperature",
                  "max_tokens",
                ],
              },
            },
          ],
          finalStatus: 200,
        },
      }),
    );
  });

  describe("Reasoning Tests", () => {
    it("should handle reasoning parameter with seb-ai provider", () =>
      runGatewayTest({
        model: "seb-ai-s3/seb-ai",
        request: {
          body: {
            messages: [
              {
                role: "user",
                content: "Think step by step: what is 2 + 2?",
              },
            ],
            reasoning: { type: "step_by_step" },
            temperature: 0.7,
          },
        },
        expected: {
          providers: [
            {
              url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
              response: "success",
              model: "seb-ai-s3",
              data: createOpenAIMockResponse("seb-ai-s3"),
              expects: {
                ...sebAIAuthExpectations,
                bodyContains: ["reasoning", "step_by_step", "temperature"],
              },
            },
          ],
          finalStatus: 200,
        },
      }),
    );
  });

  describe("Error Handling Tests", () => {
    it("should handle authentication failure from seb-ai", () =>
      runGatewayTest({
        model: "seb-ai-s3/seb-ai",
        expected: {
          providers: [
            {
              url: "https://sebaioffical.lovable.app/api/sebaiapi/chat/completions",
              response: "failure",
              statusCode: 401,
              errorMessage: "Invalid API key",
            },
          ],
          finalStatus: 401,
        },
      }),
    );
  });
});
