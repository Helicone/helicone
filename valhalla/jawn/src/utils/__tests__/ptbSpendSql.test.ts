import { ptbSpendSql } from "../cacheTokenAdjustments";

describe("pass-through spend source", () => {
  const original = process.env.CLICKHOUSE_BACKEND;
  afterEach(() => {
    if (original === undefined) {
      delete process.env.CLICKHOUSE_BACKEND;
    } else {
      process.env.CLICKHOUSE_BACKEND = original;
    }
  });

  it("keeps Helicone's rollup on Helicone's own ClickHouse", () => {
    delete process.env.CLICKHOUSE_BACKEND;
    const sql = ptbSpendSql();
    expect(sql).toContain("organization_ptb_spend_mv FINAL");
    expect(sql).not.toContain("request_response_rmt");
  });

  it("sums the compatibility table on Experiential's backend", () => {
    process.env.CLICKHOUSE_BACKEND = "experiential";
    const sql = ptbSpendSql();
    expect(sql).toContain("request_response_rmt FINAL");
    expect(sql).toContain("is_passthrough_billing = true");
  });
});
