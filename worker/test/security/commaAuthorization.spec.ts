import { describe, expect, it } from "vitest";
import { RequestWrapper } from "../../src/lib/RequestWrapper";
import { buildProviderRequestHeaders } from "../../src/lib/security/outboundHeaders";

const SK = "Bearer sk-helicone-abcdefg-hijklmn-opqrstu-vwxyz12";
const PK = "Bearer pk-helicone-abcdefg-hijklmn-opqrstu-vwxyz12";
const EU = "Bearer sk-helicone-eu-abcdefg-hijklmn-opqrstu-vwxyz12";
const PROVIDER = "Bearer sk-proj-provider-key";

let lastWrapper: any;
function mutate(
  headers: Record<string, string>,
  url = "https://oai.helicone.ai/v1/chat/completions"
): Headers {
  const wrapper = Object.create(RequestWrapper.prototype) as any;
  lastWrapper = wrapper;
  wrapper.url = new URL(url);
  const request = new Request(wrapper.url, { headers });
  const out = wrapper.mutatedAuthorizationHeaders(request);
  (out as any).__url = wrapper.url;
  return out;
}

function expectOutboundClean(headers: Headers) {
  const out = buildProviderRequestHeaders(headers);
  for (const [, value] of out.entries()) {
    expect(value).not.toContain("sk-helicone-");
    expect(value).not.toContain("pk-helicone-");
  }
  return out;
}

describe("comma-separated Authorization", () => {
  it.each([
    ["missing", {}, null, null],
    ["provider only", { authorization: PROVIDER }, PROVIDER, null],
    ["sk only", { authorization: SK }, SK, null],
  ])("%s unchanged", (_name, headers, auth, heliconeAuth) => {
    const out = mutate(headers as Record<string, string>);
    expect(out.get("authorization")).toBe(auth);
    expect(out.get("helicone-auth")).toBe(heliconeAuth);
  });

  it.each([
    ["provider+sk", `${PROVIDER}, ${SK}`, SK],
    ["sk+provider", `${SK}, ${PROVIDER}`, SK],
    ["provider+pk", `${PROVIDER}, ${PK}`, PK],
    ["provider+eu", `${PROVIDER}, ${EU}`, EU],
    ["provider+sk+pk", `${PROVIDER}, ${SK}, ${PK}`, SK],
    ["sk+provider+pk", `${SK}, ${PROVIDER}, ${PK}`, SK],
    ["no-space", `${PROVIDER},${SK}`, SK],
  ])("%s splits, outbound clean", (_name, authorization, heliconeAuth) => {
    const headers = mutate({ authorization });
    expect(headers.get("authorization")).toBe(PROVIDER);
    expect(headers.get("helicone-auth")).toBe(heliconeAuth);
    const out = expectOutboundClean(headers);
    expect(out.get("authorization")).toBe(PROVIDER);
    expect(out.has("helicone-auth")).toBe(false);
  });

  it("sk+pk no provider: no provider token invented, outbound drops auth", () => {
    const headers = mutate({ authorization: `${SK}, ${PK}` });
    expect(headers.get("helicone-auth")).toBe(SK);
    // Authorization retains original combined value (no provider found);
    // outbound builder must fail closed and drop it entirely.
    const out = expectOutboundClean(headers);
    expect(out.has("authorization")).toBe(false);
  });

  it("provider+sk with helicone-auth throws", () => {
    expect(() =>
      mutate({ authorization: `${PROVIDER}, ${SK}`, "helicone-auth": SK })
    ).toThrow("Cannot have both helicone-auth");
  });

  it("provider only with helicone-auth unchanged, outbound clean", () => {
    const headers = mutate({ authorization: PROVIDER, "helicone-auth": SK });
    expect(headers.get("authorization")).toBe(PROVIDER);
    expect(expectOutboundClean(headers).get("authorization")).toBe(PROVIDER);
  });

  it("SigV4 comma header byte-identical", () => {
    const sigv4 =
      "AWS4-HMAC-SHA256 Credential=AKID/20260101/us-east-1/bedrock/aws4_request, SignedHeaders=host;x-amz-date, Signature=abc123";
    const headers = mutate({ authorization: sigv4 });
    expect(headers.get("authorization")).toBe(sigv4);
    expect(headers.has("helicone-auth")).toBe(false);
  });

  it("path key with provider-only auth is extracted and stripped", () => {
    const headers = mutate(
      { authorization: PROVIDER },
      "https://oai.helicone.ai/sk-helicone-pathkey/v1/chat/completions"
    );
    expect(headers.get("helicone-auth")).toBe("Bearer sk-helicone-pathkey");
    expect((headers as any).__url.pathname).toBe("/v1/chat/completions");
  });

  it("comma auth plus path key: stripped, conflict rejected", () => {
    expect(() =>
      mutate(
        { authorization: `${PROVIDER}, ${SK}` },
        "https://oai.helicone.ai/sk-helicone-pathkey/v1/chat/completions"
      )
    ).toThrow("Cannot have both");
    expect(lastWrapper.url.pathname).toBe("/v1/chat/completions");
    expect(lastWrapper.url.href).not.toContain("sk-helicone-");
  });

  it("path key stripped even when helicone-auth header present", () => {
    const headers = mutate(
      { authorization: PROVIDER, "helicone-auth": SK },
      "https://oai.helicone.ai/sk-helicone-pathkey/v1/chat/completions"
    );
    expect(headers.get("helicone-auth")).toBe(SK);
    expect((headers as any).__url.pathname).toBe("/v1/chat/completions");
    expect((headers as any).__url.href).not.toContain("sk-helicone-");
  });

  it.each([
    ["customer-portal", "Bearer sk-helicone-cp-aaaaaaa-bbbbbbb-ccccccc-ddddddd"],
    ["proxy", "Bearer sk-helicone-proxy-aaaaaaa"],
    ["pk proxy", "Bearer pk-helicone-proxy-aaaaaaa"],
  ])("comma provider + %s key rejected (vault route)", (_n, vaultKey) => {
    expect(() =>
      mutate({ authorization: `${PROVIDER}, ${vaultKey}` })
    ).toThrow("vault");
  });

  it.each([
    ["customer-portal", "Bearer sk-helicone-cp-aaaaaaa-bbbbbbb-ccccccc-ddddddd"],
    ["proxy", "Bearer sk-helicone-proxy-aaaaaaa"],
  ])("%s key alone unchanged for vault resolution", (_n, vaultKey) => {
    const headers = mutate({ authorization: vaultKey });
    expect(headers.get("authorization")).toBe(vaultKey);
    expect(headers.get("helicone-auth")).toBeNull();
  });

  it.each([
    "sk-cp-aaaaaaa-bbbbbbb-ccccccc-ddddddd",
    "sk-eu-cp-aaaaaaa-bbbbbbb-ccccccc-ddddddd",
    "sk%2Dhelicone-pathkey",
  ])("path key %s extracted and stripped", (segment) => {
    const headers = mutate(
      { authorization: PROVIDER },
      `https://oai.helicone.ai/${segment}/v1/chat/completions`
    );
    expect(headers.get("helicone-auth")).toContain("Bearer ");
    expect((headers as any).__url.pathname).toBe("/v1/chat/completions");
    expect((headers as any).__url.href).not.toContain(segment);
  });

  it("two path keys both stripped, first wins", () => {
    const headers = mutate(
      { authorization: PROVIDER },
      "https://oai.helicone.ai/sk-helicone-first/sk-helicone-second/v1/chat"
    );
    expect(headers.get("helicone-auth")).toBe("Bearer sk-helicone-first");
    expect((headers as any).__url.pathname).toBe("/v1/chat");
  });
});
