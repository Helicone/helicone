import { describe, expect, it, jest } from "@jest/globals";

// The default resolver (the one whose answers are cached).
const lookup = jest.fn<(host: string, options: unknown) => Promise<{ address: string; family: number }[]>>();
jest.mock("dns/promises", () => ({ lookup: (host: string, options: unknown) => lookup(host, options) }));

// eslint-disable-next-line import/first
import { HOST_UNRESOLVED, validateExternalUrl } from "../ssrfGuard";

describe("validateExternalUrl and DNS", () => {
  it("a failed lookup is no verdict: reported as unresolved and never cached", async () => {
    lookup.mockRejectedValueOnce(new Error("EAI_AGAIN"));
    expect((await validateExternalUrl("https://hooks.cold.example")).error).toBe(HOST_UNRESOLVED);
    // The next lookup succeeds: the host is allowed at once, not refused for a minute.
    lookup.mockResolvedValueOnce([{ address: "93.184.216.34", family: 4 }]);
    expect((await validateExternalUrl("https://hooks.cold.example")).error).toBeNull();
  });

  it("an empty answer is unresolved too; a private address is refused", async () => {
    lookup.mockResolvedValueOnce([]);
    expect((await validateExternalUrl("https://empty.example")).error).toBe(HOST_UNRESOLVED);
    lookup.mockResolvedValueOnce([{ address: "10.0.0.5", family: 4 }]);
    expect((await validateExternalUrl("https://inside.example")).error).toBe("Host is not allowed");
  });
});
