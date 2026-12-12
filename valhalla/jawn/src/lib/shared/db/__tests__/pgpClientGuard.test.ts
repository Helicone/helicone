import { describe, expect, test } from "@jest/globals";
import { HELICONE_DB, PoolUseInTransactionError } from "../pgpClient";
import { transactionScope } from "../transactionScope";

describe("no second pool checkout inside a runInMode transaction", () => {
  test("every pool method throws, by name, inside a transaction scope", () => {
    const scope = { t: {} as any, mode: "experiential" as const, afterCommit: [] };
    for (const method of ["any", "one", "none", "oneOrNone", "query", "tx", "task", "connect", "multi"]) {
      expect(() => transactionScope.run(scope, () => (HELICONE_DB as any)[method])).toThrow(
        PoolUseInTransactionError
      );
    }
  });

  test("outside one the pool is the pool", () => {
    expect(typeof HELICONE_DB.any).toBe("function");
    expect(typeof (HELICONE_DB as any).$config).toBe("object");
  });
});
