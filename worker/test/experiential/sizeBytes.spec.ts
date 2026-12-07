/**
 * size_bytes is jawn's measure, byte for byte: Helicone's bytes_sum Stripe meter
 * bills it. Pinned to the reference cases of the platform's billing port
 * (explabs/helicone/stripe_meter.py helicone_size_bytes, branch hm/billing).
 */
import { describe, expect, it } from "vitest";
import {
  logSizeBytes,
  processLogBodies,
} from "../../../valhalla/jawn/src/lib/shared/bodyProcessors/processLogBodies";

const utf8 = (text: string) => new TextEncoder().encode(text).length;

describe("logSizeBytes", () => {
  it("is the UTF-8 bytes of {b1: request, b2: response} (billing's reference case)", () => {
    const request = {
      model: "gpt-4o",
      messages: [{ role: "user", content: "héllo" }],
    };
    const response = {
      choices: [{ message: { content: "hi" } }],
      usage: { total_tokens: 3 },
    };
    const text =
      '{"b1":{"model":"gpt-4o","messages":[{"role":"user","content":"héllo"}]},' +
      '"b2":{"choices":[{"message":{"content":"hi"}}],"usage":{"total_tokens":3}}}';
    expect(logSizeBytes(request, response)).toBe(utf8(text));
    // billing's helicone_size_bytes(request, response) == 148
    expect(logSizeBytes(request, response)).toBe(148);
  });

  it("leaves absent bodies out, as JSON.stringify does", () => {
    expect(logSizeBytes(undefined, undefined)).toBe(2); // billing: MISSING, MISSING
  });

  it("follows JavaScript key order and escapes (billing's js_stringify cases)", () => {
    expect(logSizeBytes({ b: 1, "10": 2, "2": 3, "02": 4 }, 1e21)).toBe(
      utf8('{"b1":{"2":3,"10":2,"b":1,"02":4},"b2":1e+21}')
    );
    expect(logSizeBytes({ b: 1, "10": 2, "2": 3, "02": 4 }, 1e21)).toBe(45);
    expect(logSizeBytes('é\n"\u0001', "\ud800")).toBe(
      utf8('{"b1":"é\\n\\"\\u0001","b2":"\\ud800"}')
    );
    expect(logSizeBytes('é\n"\u0001', "\ud800")).toBe(35);
  });
});

describe("processLogBodies", () => {
  it("assembles a streamed answer before it is measured", async () => {
    const stream = [
      'data: {"id":"c","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"role":"assistant","content":"he"}}]}',
      'data: {"id":"c","model":"gpt-4o-mini","choices":[{"index":0,"delta":{"content":"llo"}}]}',
      'data: {"id":"c","model":"gpt-4o-mini","choices":[],"usage":{"prompt_tokens":5,"completion_tokens":2,"total_tokens":7}}',
      "data: [DONE]",
      "",
    ].join("\n\n");
    const processed = await processLogBodies({
      rawRequest: JSON.stringify({
        model: "gpt-4o-mini",
        stream: true,
        messages: [],
      }),
      rawResponse: stream,
      isStream: true,
      provider: "OPENAI",
      status: 200,
      path: "/v1/chat/completions",
      targetUrl: "https://api.openai.com/v1/chat/completions",
      omitRequest: false,
      omitResponse: false,
    });
    expect(JSON.stringify(processed.responseBody)).toContain("hello");
    expect(processed.responseModel).toBe("gpt-4o-mini");
    expect(processed.usage.promptTokens).toBe(5);
    expect(logSizeBytes(processed.requestBody, processed.responseBody)).toBe(
      utf8(
        JSON.stringify({
          b1: processed.requestBody,
          b2: processed.responseBody,
        })
      )
    );
  });

  it("measures {} bodies when the S3 upload was skipped (jawn read nothing)", async () => {
    const processed = await processLogBodies({
      isStream: false,
      provider: "OPENAI",
      status: 200,
      path: "/v1/chat/completions",
      targetUrl: "",
      omitRequest: false,
      omitResponse: false,
    });
    expect(logSizeBytes(processed.requestBody, processed.responseBody)).toBe(
      utf8('{"b1":{},"b2":{}}')
    );
    expect(logSizeBytes(processed.requestBody, processed.responseBody)).toBe(
      17
    );
  });

  it("keeps only the model of an omitted request", async () => {
    const processed = await processLogBodies({
      rawRequest: JSON.stringify({
        model: "gpt-4o",
        messages: [{ role: "user", content: "secret" }],
      }),
      rawResponse: JSON.stringify({ model: "gpt-4o", choices: [] }),
      isStream: false,
      provider: "OPENAI",
      status: 200,
      path: "/v1/chat/completions",
      targetUrl: "",
      omitRequest: true,
      omitResponse: false,
    });
    expect(processed.requestBody).toEqual({ model: "gpt-4o" });
  });
});
