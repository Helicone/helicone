import { meterAsyncLogBeforeCutover } from "../asyncLogMeter";
import { HeliconeLog } from "@helicone-package/cost/experiential/heliconeLog";

// Review B9: an async log stamped before the cutover T but posted after the
// sink switch reached Experiential, which never bills it. jawn meters it.
const T = new Date("2026-12-10T00:00:00.000Z");
const ORG = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";

function log(createdAt: string): HeliconeLog {
  return {
    helicone_org_id: ORG,
    request_id: "My-Request-1",
    request_created_at: createdAt,
    size_bytes: 1234,
  } as unknown as HeliconeLog;
}

describe("async logs before the meter cutover", () => {
  it("meters a log created before T with jawn's identifiers", async () => {
    const sent: unknown[][] = [];
    const outcome = await meterAsyncLogBeforeCutover(log("2026-12-09T23:59:59.999Z"), {
      windows: [{ startsAt: T, stopsAt: null }],
      customerId: async () => "cus_1",
      send: async (events) => {
        sent.push(events);
      },
    });
    expect(outcome).toBe("metered");
    expect(sent[0]).toEqual([
      {
        identifier: `org_${ORG}_request_My-Request-1`,
        event_name: "requests_sum",
        timestamp: "2026-12-09T23:59:59.999Z",
        payload: { stripe_customer_id: "cus_1", value: "1" },
      },
      {
        identifier: `org_${ORG}_byte_My-Request-1`,
        event_name: "bytes_sum",
        timestamp: "2026-12-09T23:59:59.999Z",
        payload: { stripe_customer_id: "cus_1", value: "1234" },
      },
    ]);
  });

  it("leaves a log created at or after T to Experiential, and does nothing without a cutover", async () => {
    const send = jest.fn();
    const deps = { windows: [{ startsAt: T, stopsAt: null }], customerId: async () => "cus_1", send };
    expect(await meterAsyncLogBeforeCutover(log(T.toISOString()), deps)).toBe("not_jawns");
    expect(
      await meterAsyncLogBeforeCutover(log("2026-01-01T00:00:00Z"), { ...deps, windows: [] })
    ).toBe("not_jawns");
    expect(send).not.toHaveBeenCalled();
  });

  it("never fails the SDK call when Stripe or the lookup fails", async () => {
    const outcome = await meterAsyncLogBeforeCutover(log("2026-12-01T00:00:00Z"), {
      windows: [{ startsAt: T, stopsAt: null }],
      customerId: async () => "cus_1",
      send: async () => {
        throw new Error("stripe down");
      },
    });
    expect(outcome).toBe("failed");
  });
});
