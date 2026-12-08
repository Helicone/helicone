import {
  billingSignature,
  experientialBillingUrl,
  fetchExperientialBalance,
  isExperientialBilling,
  parseExperientialBalance,
} from "../experientialBilling";
import { walletStateFromExperiential } from "../../../../managers/wallet/WalletManager";

const KEY = "k".repeat(40);
const ORG = "11111111-1111-4111-8111-111111111111";
const ENV = {
  HELICONE_BILLING_BACKEND: "experiential",
  EXPERIENTIAL_BILLING_BASE_URL: "https://api.experiential.test/",
  EXPERIENTIAL_BILLING_KEY: KEY,
} as unknown as NodeJS.ProcessEnv;

const MOVED_BODY = {
  moved: true,
  available_nano: 70_000_000_000,
  balance_nano: 71_000_000_000,
  transfer: { amount_nano: 74_500_000_000, transferred_at: "2026-12-08T00:00:00Z" },
  history: [
    {
      id: "l1",
      created_at: "2026-12-08T00:00:00Z",
      entry_type: "grant",
      source: "migration",
      reason: null,
      amount_nano: 74_500_000_000,
    },
  ],
};

describe("Experiential billing reads", () => {
  it("signs the same golden vector as Experiential", () => {
    // explabs/helicone/billing_links_test.py pins the same vector.
    expect(billingSignature(KEY, ORG, 1796644860)).toBe(
      "5f26b3fc8c642143a83a7f63b2e465f4225d398059690cd09578fdcf4065eda1",
    );
  });

  it("is off unless configured, and refuses an unknown backend", () => {
    expect(isExperientialBilling({} as NodeJS.ProcessEnv)).toBe(false);
    expect(isExperientialBilling(ENV)).toBe(true);
    expect(() =>
      isExperientialBilling({ HELICONE_BILLING_BACKEND: "x" } as unknown as NodeJS.ProcessEnv),
    ).toThrow();
  });

  it("builds a short-lived signed URL for one org", () => {
    const now = new Date("2026-12-07T12:00:00Z");
    const url = new URL(experientialBillingUrl(ORG.toUpperCase(), ENV, now));
    expect(url.origin + url.pathname).toBe(
      "https://api.experiential.test/api/helicone/billing/balance",
    );
    expect(url.searchParams.get("org")).toBe(ORG);
    const expires = Number(url.searchParams.get("expires"));
    expect(expires - now.getTime() / 1000).toBeLessThanOrEqual(300);
    expect(url.searchParams.get("signature")).toBe(billingSignature(KEY, ORG, expires));
  });

  it("refuses a weak key or a non-https base", () => {
    expect(() =>
      experientialBillingUrl(ORG, { ...ENV, EXPERIENTIAL_BILLING_KEY: "short" }),
    ).toThrow();
    expect(() =>
      experientialBillingUrl(ORG, { ...ENV, EXPERIENTIAL_BILLING_BASE_URL: "http://x" }),
    ).toThrow();
  });

  it("parses moved and unmoved answers and rejects malformed ones", () => {
    expect(parseExperientialBalance({ moved: false })).toEqual({ moved: false });
    const moved = parseExperientialBalance(MOVED_BODY);
    expect(moved.moved && moved.availableNano).toBe(70_000_000_000);
    expect(() => parseExperientialBalance({ moved: true })).toThrow();
    expect(() =>
      parseExperientialBalance({ ...MOVED_BODY, available_nano: 1.5 }),
    ).toThrow();
  });

  it("maps a moved balance to jawn's wallet state in dollars", () => {
    const moved = parseExperientialBalance(MOVED_BODY);
    if (!moved.moved) throw new Error("expected moved");
    expect(walletStateFromExperiential(moved)).toEqual({
      balance: 71,
      effectiveBalance: 70,
      totalCredits: 74.5,
      totalDebits: 3.5,
      totalEscrow: 1,
      disallowList: [],
    });
  });

  it("reports a failed read as an error, never as a zero balance", async () => {
    const failing = (async () =>
      new Response("nope", { status: 503 })) as unknown as typeof fetch;
    const result = await fetchExperientialBalance(ORG, ENV, failing);
    expect(result.error).toContain("503");
    const ok = (async () =>
      new Response(JSON.stringify(MOVED_BODY), { status: 200 })) as unknown as typeof fetch;
    const moved = await fetchExperientialBalance(ORG, ENV, ok);
    expect(moved.error).toBeNull();
  });
});
