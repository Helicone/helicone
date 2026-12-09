/**
 * Logging a served request survives a Helicone database outage (verify 3 rerun):
 * the key's last known org is used for the log, never for authorization.
 */
import { describe, expect, it, vi } from "vitest";
import { withLoggingFallback } from "../../src/lib/db/loggingAuth";

function memory() {
  let value: string | null = null;
  const writes: string[] = [];
  return {
    writes,
    copy: {
      read: async () => value,
      write: async (v: string) => {
        value = v;
        writes.push(v);
      },
    },
  };
}

const ok = { data: { organizationId: "org-1" } as never, error: null };
const down = { data: null, error: "503 PostgREST" };

describe("withLoggingFallback", () => {
  it("logs under the last known org while the lookup fails", async () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => {});
    const { copy } = memory();
    expect((await withLoggingFallback(ok, copy)).data).toEqual({ organizationId: "org-1" });
    const during = await withLoggingFallback(down as never, copy);
    expect(during.error).toBeNull();
    expect(during.data).toEqual({ organizationId: "org-1" });
    errors.mockRestore();
  });

  it("still fails for a key never seen before", async () => {
    const { copy } = memory();
    expect((await withLoggingFallback(down as never, copy)).error).toBe("503 PostgREST");
  });

  it("rewrites the copy at most hourly", async () => {
    const { copy, writes } = memory();
    await withLoggingFallback(ok, copy, 0);
    await withLoggingFallback(ok, copy, 60_000);
    await withLoggingFallback(ok, copy, 3_600_001);
    expect(writes).toHaveLength(2);
  });
});
