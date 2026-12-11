const dbQueryClickhouse = jest.fn();
jest.mock("../../../lib/shared/db/dbExecute", () => ({
  ...jest.requireActual("../../../lib/shared/db/dbExecute"),
  dbQueryClickhouse: (...args: unknown[]) => dbQueryClickhouse(...args),
}));

import { RequestManager } from "../RequestManager";
import { ok } from "../../../packages/common/result";

describe("POST /v1/request/count/query", () => {
  it("names the count column and converts ClickHouse's 64-bit string", async () => {
    // ClickHouse answers JSONEachRow UInt64 as a string, under the alias.
    dbQueryClickhouse.mockResolvedValueOnce(ok([{ count: "1234" }]));
    const manager = new RequestManager({
      organizationId: "0fd0cd38-7567-4d38-add4-f45f86a0be51",
    });
    const result = await manager.getRequestCount({ filter: "all" } as any);
    expect(result).toEqual(ok(1234));
    const query = dbQueryClickhouse.mock.calls[0][0] as string;
    expect(query).toMatch(/count\(\*\)\s+AS\s+count/i);
  });

  it("answers 0 for an empty result", async () => {
    dbQueryClickhouse.mockResolvedValueOnce(ok([]));
    const manager = new RequestManager({
      organizationId: "0fd0cd38-7567-4d38-add4-f45f86a0be51",
    });
    expect(await manager.getRequestCount({ filter: "all" } as any)).toEqual(
      ok(0),
    );
  });
});
