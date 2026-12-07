import {
  bodyLinkSignature,
  experientialBodyLink,
  isExperientialBodyStore,
  requestBodyKeyParts,
} from "../experientialBodyLinks";

// Experiential's explabs/helicone/body_links_test.py pins the same vector.
const GOLDEN =
  "0c21e4a81b90fea3ab2658e94f102925f2cc7d2966844e2384ac97dfdd0478ae";

describe("Experiential body links", () => {
  it("signs exactly as Experiential checks", () => {
    expect(
      bodyLinkSignature(
        "k".repeat(32),
        "00000000-0000-4000-8000-000000000001",
        "11111111-1111-4111-8111-111111111111",
        1_800_000_000,
      ),
    ).toBe(GOLDEN);
    // The organization is signed in lower case, as Experiential formats UUIDs.
    expect(
      bodyLinkSignature(
        "k".repeat(32),
        "00000000-0000-4000-8000-00000000000A",
        "r",
        1,
      ),
    ).toBe(
      bodyLinkSignature(
        "k".repeat(32),
        "00000000-0000-4000-8000-00000000000a",
        "r",
        1,
      ),
    );
  });

  it("builds a link that lives under a day", () => {
    const now = new Date("2026-12-07T00:00:00Z");
    const link = new URL(
      experientialBodyLink(
        "00000000-0000-4000-8000-000000000001",
        "req-1",
        {
          EXPERIENTIAL_BODY_LINK_BASE_URL: "https://api.example.test/",
          EXPERIENTIAL_BODY_LINK_KEY: "k".repeat(32),
        } as NodeJS.ProcessEnv,
        now,
      ),
    );
    expect(link.origin + link.pathname).toBe(
      "https://api.example.test/api/helicone/bodies",
    );
    const expires = Number(link.searchParams.get("expires"));
    expect(expires - now.getTime() / 1000).toBeLessThan(24 * 3600);
    expect(link.searchParams.get("signature")).toBe(
      bodyLinkSignature(
        "k".repeat(32),
        "00000000-0000-4000-8000-000000000001",
        "req-1",
        expires,
      ),
    );
  });

  it("refuses a missing or short key and a non-https base", () => {
    const org = "00000000-0000-4000-8000-000000000001";
    expect(() =>
      experientialBodyLink(org, "r", {
        EXPERIENTIAL_BODY_LINK_BASE_URL: "https://a.test",
        EXPERIENTIAL_BODY_LINK_KEY: "short",
      } as NodeJS.ProcessEnv),
    ).toThrow();
    expect(() =>
      experientialBodyLink(org, "r", {
        EXPERIENTIAL_BODY_LINK_BASE_URL: "http://a.test",
        EXPERIENTIAL_BODY_LINK_KEY: "k".repeat(32),
      } as NodeJS.ProcessEnv),
    ).toThrow();
  });

  it("recognizes request body keys only", () => {
    const org = "00000000-0000-4000-8000-000000000001";
    expect(
      requestBodyKeyParts(
        `organizations/${org}/requests/abc/request_response_body`,
      ),
    ).toEqual({ orgId: org, requestId: "abc" });
    expect(
      requestBodyKeyParts(
        `organizations/${org}/requests/abc/raw_request_response_body`,
      ),
    ).toEqual({ orgId: org, requestId: "abc" });
    expect(
      requestBodyKeyParts(
        `organizations/${org}/datasets/d/requests/abc/request_response_body`,
      ),
    ).toBeNull();
  });

  it("defaults to S3 and refuses an unknown store", () => {
    expect(isExperientialBodyStore({} as NodeJS.ProcessEnv)).toBe(false);
    expect(
      isExperientialBodyStore({
        HELICONE_BODY_STORE: "experiential",
      } as NodeJS.ProcessEnv),
    ).toBe(true);
    expect(() =>
      isExperientialBodyStore({
        HELICONE_BODY_STORE: "gcs",
      } as NodeJS.ProcessEnv),
    ).toThrow();
  });
});
