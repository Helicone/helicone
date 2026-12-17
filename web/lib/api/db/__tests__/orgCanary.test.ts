// Run with: npx tsx --test lib/api/db/__tests__/orgCanary.test.ts
import { describe, it, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";
import { createHmac } from "crypto";
import {
  OrgCutoverReader,
  REFRESH_MS,
  orgCutoversSignature,
  parseOrgCutovers,
  readsOnExperiential,
  relayTarget,
} from "../orgCutovers";
import { relayClient, relayPassword, relaySignature } from "../clickhouseRelayAuth";
import {
  currentClickhouseOrg,
  currentClickhouseRelayed,
  runWithClickhouseOrg,
} from "../experientialClickhouse";

const ORG = "6f1c1f9e-1f2a-4b6e-9d0c-2b8f0f3a7e11";
const OTHER = "0b7a2c55-9a43-4c1e-8f7e-3d2e1c0b9a88";
const ENV = {
  EXPERIENTIAL_BILLING_BASE_URL: "https://api.example.test",
  EXPERIENTIAL_BILLING_KEY: "k".repeat(32),
  HELICONE_CH_RELAY_URL: "https://relay.example.test/",
  HELICONE_CH_RELAY_KEY: "r".repeat(32),
} as unknown as NodeJS.ProcessEnv;

function answering(map: Record<string, string>, calls: string[] = []) {
  return (async (url: string) => {
    calls.push(url);
    return { ok: true, json: async () => ({ orgs: map }) };
  }) as unknown as typeof fetch;
}

describe("web org canary", () => {
  const realError = console.error;
  beforeEach(() => {
    console.error = () => {};
  });
  afterEach(() => {
    console.error = realError;
  });

  it("signs the golden vector agreed with Experiential", () => {
    assert.equal(orgCutoversSignature("k".repeat(32), 1767225600), 
      "058d8a104aba8f9c1ed2000724ef89ad66faff5c68757e57af21e366e85d883f",
    );
  });

  it("reads orgs only, and relays ours_reads and ours", () => {
    const map = parseOrgCutovers({
      orgs: { [ORG]: "ours", [OTHER]: "dual", x: "ours" },
      worker_orgs: { y: "ours" },
    });
    assert.deepEqual(Array.from(map.entries()), [
      [ORG, "ours"],
      [OTHER, "dual"],
    ]);
    assert.equal(readsOnExperiential("ours"), true);
    assert.equal(readsOnExperiential("ours_reads"), true);
    assert.equal(readsOnExperiential("dual"), false);
    assert.equal(readsOnExperiential(null), false);
  });

  it("reads nothing unless the map and the relay are both configured", async () => {
    for (const drop of [
      "EXPERIENTIAL_BILLING_BASE_URL",
      "EXPERIENTIAL_BILLING_KEY",
      "HELICONE_CH_RELAY_URL",
      "HELICONE_CH_RELAY_KEY",
    ]) {
      const calls: string[] = [];
      const reader = new OrgCutoverReader(
        { ...ENV, [drop]: undefined },
        answering({ [ORG]: "ours" }, calls),
      );
      assert.equal(await reader.stage(ORG), null);
      assert.equal((calls).length, 0);
    }
    assert.equal(relayTarget({ ...ENV, HELICONE_CH_RELAY_URL: "http://x" }), null);
  });

  it("refreshes on read when due, keeps the last good map on failure", async () => {
    let t = 1_767_225_480_000;
    const calls: string[] = [];
    let fail = false;
    const fetchImpl = (async (url: string) => {
      calls.push(url);
      if (fail) throw new Error("down");
      return { ok: true, json: async () => ({ orgs: { [ORG]: "ours_reads" } }) };
    }) as unknown as typeof fetch;
    const reader = new OrgCutoverReader(ENV, fetchImpl, () => t);
    assert.equal(await reader.stage(ORG), "ours_reads");
    assert.equal(await reader.stage(OTHER), null);
    assert.deepEqual(calls, [
      `https://api.example.test/api/helicone/org-cutovers?expires=1767225600&signature=058d8a104aba8f9c1ed2000724ef89ad66faff5c68757e57af21e366e85d883f`,
    ]);
    t += REFRESH_MS;
    fail = true;
    assert.equal(await reader.stage(ORG), "ours_reads");
    assert.equal((calls).length, 2);
  });

  it("an instance that has never read the map treats every org as Helicone's", async () => {
    const reader = new OrgCutoverReader(ENV, (async () => {
      throw new Error("down");
    }) as unknown as typeof fetch);
    assert.equal(await reader.stage(ORG), null);
  });

  it("carries the relay flag in the ClickHouse scope, off by default", () => {
    runWithClickhouseOrg(ORG, () => {
      assert.equal(currentClickhouseOrg(), ORG);
      assert.equal(currentClickhouseRelayed(), false);
    });
    runWithClickhouseOrg(ORG.toUpperCase(), () => {
      assert.equal(currentClickhouseOrg(), ORG);
      assert.equal(currentClickhouseRelayed(), true);
    }, true);
    assert.equal(currentClickhouseRelayed(), false);
  });

  it("signs relay credentials for the scoped org, as the relay verifies them", () => {
    const key = "r".repeat(32);
    const password = relayPassword(key, ORG.toUpperCase(), 1_767_225_600_000);
    assert.equal(password, 
      `1767225720.${createHmac("sha256", key).update(`helicone-ch-relay.v1\n${ORG}\n1767225720`).digest("hex")}`,
    );
    assert.equal(relaySignature(key, ORG, 1767225720), password.split(".")[1]);
    const target = relayTarget(ENV)!;
    assert.equal(target.url, "https://relay.example.test");
    assert.throws(() => relayClient(target), /no organization scope/);
    runWithClickhouseOrg(ORG, () => {
      const client = relayClient(target, 1_767_225_600_000) as any;
      const config = client.connection?.config ?? client.config;
      assert.ok(String(config.url).includes("relay.example.test"));
      assert.equal(config.username, ORG);
      assert.equal(config.password, password);
    }, true);
  });
});
