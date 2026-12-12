import { afterEach, describe, expect, jest, test } from "@jest/globals";

jest.mock("../../../../../../packages/common/proxyKeys/nodeProxyKeys", () => ({
  verifyProxyKey: jest.fn(async (key: string) => key === "sk-helicone-proxy-good"),
}));

import { verifyProxyKeyRoute } from "../verifyRoute";

function call(headers: Record<string, string>, body: unknown) {
  const res: any = { statusCode: 200, body: undefined };
  res.status = (code: number) => {
    res.statusCode = code;
    return res;
  };
  res.json = (value: unknown) => {
    res.body = value;
    return res;
  };
  return verifyProxyKeyRoute({ headers, body } as any, res).then(() => res);
}

const saved = process.env.HELICONE_MANUAL_ACCESS_KEY;
afterEach(() => {
  process.env.HELICONE_MANUAL_ACCESS_KEY = saved;
});

describe("POST /v1/internal/proxy-keys/verify", () => {
  test("refuses without the manual access key, and when none is configured", async () => {
    process.env.HELICONE_MANUAL_ACCESS_KEY = "manual";
    expect((await call({}, { proxyKey: "x", storedHash: "y" })).statusCode).toBe(401);
    expect((await call({ authorization: "Bearer wrong" }, { proxyKey: "x", storedHash: "y" })).statusCode).toBe(401);
    delete process.env.HELICONE_MANUAL_ACCESS_KEY;
    expect((await call({ authorization: "Bearer " }, { proxyKey: "x", storedHash: "y" })).statusCode).toBe(401);
  });

  test("answers the verdict for a valid call (with or without Bearer)", async () => {
    process.env.HELICONE_MANUAL_ACCESS_KEY = "manual";
    const good = await call({ authorization: "Bearer manual" }, { proxyKey: "sk-helicone-proxy-good", storedHash: "00" });
    expect(good.body).toEqual({ verified: true });
    const bad = await call({ authorization: "manual" }, { proxyKey: "sk-helicone-proxy-bad", storedHash: "00" });
    expect(bad.body).toEqual({ verified: false });
  });

  test("rejects malformed bodies", async () => {
    process.env.HELICONE_MANUAL_ACCESS_KEY = "manual";
    expect((await call({ authorization: "manual" }, { proxyKey: 1 })).statusCode).toBe(400);
    expect((await call({ authorization: "manual" }, { proxyKey: "x".repeat(600), storedHash: "00" })).statusCode).toBe(400);
  });
});
