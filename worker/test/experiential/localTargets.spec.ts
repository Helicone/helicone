/**
 * The gateway path's local provider allowance: preview only, never production.
 */
import { describe, expect, it, vi } from "vitest";
import wranglerToml from "../../wrangler.toml?raw";
import { localProviderTargetAllowed } from "../../src/lib/security/localProviderTargets";

/** The [vars] / [env.<name>.vars] blocks of wrangler.toml, as name -> key -> value. */
function wranglerVars(): Map<string, Map<string, string>> {
  const blocks = new Map<string, Map<string, string>>();
  let current: Map<string, string> | undefined = new Map();
  blocks.set("top-level", current);
  for (const line of wranglerToml.split("\n")) {
    const header = line.match(/^\[(.+)\]\s*$/);
    if (header) {
      const env = header[1].match(/^env\.([^.]+)\.vars$/);
      current = env ? new Map() : header[1] === "vars" ? blocks.get("top-level") : undefined;
      if (env && current) {
        blocks.set(env[1], current);
      }
      continue;
    }
    const pair = line.match(/^\s*([A-Z_]+)\s*=\s*"([^"]*)"/);
    if (pair && current) {
      current.set(pair[1], pair[2]);
    }
  }
  return blocks;
}

describe("localProviderTargetAllowed", () => {
  const preview = { ENVIRONMENT: "development", ALLOW_LOCAL_PROVIDER_TARGETS: "1" };

  it("allows a loopback origin only with the flag in a non-production environment", () => {
    expect(localProviderTargetAllowed(preview, "http://127.0.0.1:8790")).toBe(true);
    expect(
      localProviderTargetAllowed({ ...preview, ALLOW_LOCAL_PROVIDER_TARGETS: undefined }, "http://127.0.0.1:8790")
    ).toBe(false);
    expect(
      localProviderTargetAllowed({ ...preview, ALLOW_LOCAL_PROVIDER_TARGETS: "true" }, "http://127.0.0.1:8790")
    ).toBe(false);
    expect(localProviderTargetAllowed(undefined, "http://127.0.0.1:8790")).toBe(false);
  });

  it("is refused in production whatever the flag says", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const environment of ["production", "", "staging"]) {
      expect(
        localProviderTargetAllowed(
          { ENVIRONMENT: environment, ALLOW_LOCAL_PROVIDER_TARGETS: "1" },
          "http://127.0.0.1:8790"
        )
      ).toBe(false);
    }
    errors.mockRestore();
  });

  it("allows nothing but a loopback origin", () => {
    for (const origin of [
      "http://localhost:8790",
      "http://127.0.0.2:8790",
      "https://127.0.0.1:8790",
      "http://127.0.0.1",
      "http://127.0.0.1:8790.evil.com",
      "http://10.0.0.1:80",
      "https://api.openai.com",
    ]) {
      expect(localProviderTargetAllowed(preview, origin)).toBe(false);
    }
  });

  it("no production configuration in wrangler.toml can enable it", () => {
    const blocks = wranglerVars();
    expect(blocks.get("production")?.get("ENVIRONMENT")).toBe("production");
    expect(blocks.get("production_staging")?.get("ENVIRONMENT")).toBe("production");
    for (const [, vars] of blocks) {
      expect(vars.has("ALLOW_LOCAL_PROVIDER_TARGETS")).toBe(false);
    }
  });
});
