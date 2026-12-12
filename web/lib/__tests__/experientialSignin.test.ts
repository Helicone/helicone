// Run with: npx tsx --test lib/__tests__/experientialSignin.test.ts
import { afterEach, describe, it } from "node:test";
import assert from "node:assert/strict";
import {
  experientialSigninRedirect,
  experientialSigninTarget,
} from "../experientialSignin";

describe("experientialSigninTarget", () => {
  const base = "https://platform.experientiallabs.ai";

  it("does nothing while the variable is unset", () => {
    assert.equal(
      experientialSigninTarget(undefined, "signin", "a@b.com"),
      null,
    );
    assert.equal(experientialSigninTarget("", "signin", undefined), null);
  });

  it("sends sign-in, sign-up and reset to Experiential's sign-in with the email", () => {
    for (const door of ["signin", "signup", "reset"] as const) {
      assert.deepEqual(
        experientialSigninTarget(base, door, "Pat@Acme.com"),
        "https://platform.experientiallabs.ai/signin?email=Pat%40Acme.com",
      );
    }
  });

  it("sends SSO to the signed-out SSO door", () => {
    assert.deepEqual(
      experientialSigninTarget(base, "sso", "pat@acme.com"),
      "https://platform.experientiallabs.ai/auth/sso?email=pat%40acme.com",
    );
  });

  it("drops a malformed email and refuses a non-https or pathful base", () => {
    assert.deepEqual(
      experientialSigninTarget(base, "signin", "not an email"),
      "https://platform.experientiallabs.ai/signin",
    );
    assert.equal(
      experientialSigninTarget(
        "http://platform.experientiallabs.ai",
        "signin",
        undefined,
      ),
      null,
    );
    assert.equal(
      experientialSigninTarget(
        "https://evil.example/path",
        "signin",
        undefined,
      ),
      null,
    );
    assert.equal(
      experientialSigninTarget("not a url", "signin", undefined),
      null,
    );
  });
});

describe("experientialSigninRedirect", () => {
  const saved = process.env.EXPERIENTIAL_SIGNIN_URL;
  afterEach(() => {
    if (saved === undefined) delete process.env.EXPERIENTIAL_SIGNIN_URL;
    else process.env.EXPERIENTIAL_SIGNIN_URL = saved;
  });

  it("is a temporary redirect only when configured", () => {
    delete process.env.EXPERIENTIAL_SIGNIN_URL;
    assert.equal(experientialSigninRedirect({ query: {} }, "signin"), null);
    process.env.EXPERIENTIAL_SIGNIN_URL =
      "https://platform.experientiallabs.ai";
    assert.deepEqual(
      experientialSigninRedirect(
        { query: { email: "pat@acme.com" } },
        "signin",
      ),
      {
        redirect: {
          destination:
            "https://platform.experientiallabs.ai/signin?email=pat%40acme.com",
          permanent: false,
        },
      },
    );
  });
});
