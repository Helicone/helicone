import { describe, expect, test } from "@jest/globals";
import { ClickhouseClientWrapper } from "../ClickhouseWrapper";
import { publicHqlError } from "../experientialClickhouse";

const ENV = {
  CLICKHOUSE_HOST: "http://127.0.0.1:1",
  CLICKHOUSE_USER: "u",
  CLICKHOUSE_PASSWORD: "p",
  CLICKHOUSE_HQL_USER: "h",
  CLICKHOUSE_HQL_PASSWORD: "p",
};

describe("publicHqlError (verify-2b N6)", () => {
  test("drops the analysed query, so the row policy never shows", () => {
    const raw =
      "Value passed to 'throwIf' function is non-zero: while executing 'FUNCTION throwIf(1_UInt8 :: 0) -> throwIf(1_UInt8) UInt8 : 1'. In scope SELECT count() FROM request_response_rmt WHERE (source = getSetting('SQL_explabs_source')) AND (organization_id = toUUID(getSetting('SQL_helicone_organization_id'))) AND (getClientHTTPHeader('X-Helicone-Organization-Id') = 'x'). (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO) (version 26.6.1.1)";
    const shown = publicHqlError(raw);
    expect(shown).toBe(
      "Value passed to 'throwIf' function is non-zero (FUNCTION_THROW_IF_VALUE_IS_NON_ZERO)"
    );
    expect(shown).not.toMatch(/SQL_|getSetting|getClientHTTPHeader|version/);
  });

  test("keeps a plain syntax or column error readable", () => {
    expect(
      publicHqlError(
        "Unknown expression identifier `nope` in scope SELECT nope FROM request_response_rmt. (UNKNOWN_IDENTIFIER) (version 26.6.1.1)"
      )
    ).toBe("Unknown expression identifier `nope` (UNKNOWN_IDENTIFIER)");
    expect(
      publicHqlError(
        "Syntax error: failed at position 8 (FROM): FROM request_response_rmt. Expected one of: ... (SYNTAX_ERROR) (version 26.6.1.1)"
      )
    ).toBe(
      "Syntax error: failed at position 8 (FROM): FROM request_response_rmt. Expected one of: ... (SYNTAX_ERROR)"
    );
  });

  test("a message that still names something internal is generic", () => {
    expect(
      publicHqlError(
        "Not enough privileges. To execute this query, it's necessary to have the grant SELECT ON explabs.helicone_stripe_meter_sent. (ACCESS_DENIED) (version 26.6.1.1)"
      )
    ).toBe("Error executing query (ACCESS_DENIED)");
    expect(
      publicHqlError("Setting SQL_explabs_source = 'https://x.supabase.co' is read-only")
    ).toBe("Error executing query");
  });
});

describe("cross-organization reads (verify-2b N8)", () => {
  test("experiential answers no rows without sending a query", async () => {
    const wrapper = new ClickhouseClientWrapper(ENV, "experiential");
    // No organization scope and an unreachable host: a sent query would error.
    const result = await wrapper.dbQueryAcrossOrganizations<{ n: number }>(
      "SELECT 1 AS n",
      []
    );
    expect(result).toEqual({ data: [], error: null });
  });
});
