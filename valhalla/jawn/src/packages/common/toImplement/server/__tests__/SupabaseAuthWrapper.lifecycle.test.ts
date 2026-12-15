import { expect, jest, test } from "@jest/globals";
import { SupabaseAuthWrapper } from "../SupabaseAuthWrapper";

jest.mock("../../../../../lib/cache/kvCache", () => ({ KVCache: class {} }));
jest.mock("../../../../../lib/shared/db/dbExecute", () => ({
  dbExecute: jest.fn(),
}));
jest.mock("@helicone-package/secrets/SecretManager", () => ({
  SecretManager: {
    getSecret: (name: string) =>
      name === "SUPABASE_CREDS"
        ? JSON.stringify({
            url: "https://supabase.invalid",
            service_role_key: "test-service-role-key",
          })
        : undefined,
  },
}));

test("request-scoped Supabase clients leave no background refresh timers", async () => {
  // Use the real SDK. In Node even an unref'ed interval retains its auth client.
  jest.useFakeTimers();
  try {
    const clients = Array.from(
      { length: 10 },
      () => new SupabaseAuthWrapper().supabaseServer.client.auth,
    );
    expect(new Set(clients).size).toBe(clients.length);
    await Promise.all(clients.map((auth) => auth.initialize()));
    await jest.advanceTimersByTimeAsync(1);
    expect(jest.getTimerCount()).toBe(0);
  } finally {
    jest.useRealTimers();
  }
});
