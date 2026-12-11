import { OpenAIStreamProcessor } from "../openAIStreamProcessor";

describe("OpenAIStreamProcessor", () => {
  const usage = { input_tokens: 5, output_tokens: 2, total_tokens: 7 };

  it.each([
    ["completed", { usage }],
    [
      "incomplete",
      {
        incomplete_details: { reason: "max_output_tokens" },
        usage,
      },
    ],
    ["failed", { error: { code: "server_error", message: "Request failed" } }],
  ])("preserves the %s Responses API result", async (status, details) => {
    const response = { id: "resp_test", status, output: [], ...details };
    const events = [
      {
        type: "response.created",
        response: { id: response.id, status: "in_progress", output: [] },
      },
      { type: `response.${status}`, response },
    ];
    const responseBody = events
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`
      )
      .join("");

    const result = await new OpenAIStreamProcessor().parse({ responseBody });

    expect(result.error).toBeNull();
    expect(result.data?.processedBody).toEqual({
      ...response,
      streamed_data: events,
    });
    if ("usage" in response) {
      expect(result.data?.usage).toMatchObject({
        promptTokens: 5,
        completionTokens: 2,
        totalTokens: 7,
      });
    }
  });
});
