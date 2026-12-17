/**
 * web's credentials for Experiential's ClickHouse relay (the relay holds the
 * dashboard login and runs on Experiential's cluster; it pins the same scheme):
 * Basic `<org uuid>:<expires>.<signature>`, the signature HMAC-SHA256 (hex)
 * under HELICONE_CH_RELAY_KEY over `helicone-ch-relay.v1\n<org>\n<expires>`.
 * The relay takes the organization from the signature alone and sets the
 * database, the organization setting, the quota key and the organization
 * header itself.
 */
import { createHmac } from "crypto";
import { createClient as clickhouseCreateClient } from "@clickhouse/client";
import type { RelayTarget } from "./orgCutovers";

const LABEL = "helicone-ch-relay.v1";

export function relaySignature(key: string, org: string, expires: number): string {
  return createHmac("sha256", key)
    .update(`${LABEL}\n${org}\n${expires}`)
    .digest("hex");
}

export function relayPassword(
  key: string,
  org: string,
  nowMs: number,
  ttlSeconds = 120,
): string {
  const expires = Math.floor(nowMs / 1000) + ttlSeconds;
  return `${expires}.${relaySignature(key, org.toLowerCase(), expires)}`;
}

/** A ClickHouse client for ONE query of `orgId`, through the relay. */
export function relayClient(
  relay: RelayTarget,
  orgId: string,
  now: number = Date.now(),
) {
  return clickhouseCreateClient({
    host: relay.url,
    username: orgId.toLowerCase(),
    password: relayPassword(relay.key, orgId, now),
  });
}
