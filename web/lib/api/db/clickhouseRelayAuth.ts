/**
 * web's credentials for the ClickHouse relay (the relay itself is
 * valhalla/jawn/src/lib/experiential/clickhouseRelay.ts, which pins the same
 * scheme): Basic `<org uuid>:<expires>.<signature>`, the signature
 * HMAC-SHA256 (hex) under HELICONE_CH_RELAY_KEY over
 * `helicone-ch-relay.v1\n<org>\n<expires>`.
 */
import { createHmac } from "crypto";
import { createClient as clickhouseCreateClient } from "@clickhouse/client";
import {
  MissingClickhouseOrgError,
  currentClickhouseOrg,
} from "./experientialClickhouse";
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

/** A ClickHouse client for ONE query of the current org, through the relay. */
export function relayClient(relay: RelayTarget, now: number = Date.now()) {
  const orgId = currentClickhouseOrg();
  if (!orgId) {
    throw new MissingClickhouseOrgError();
  }
  return clickhouseCreateClient({
    host: relay.url,
    username: orgId,
    password: relayPassword(relay.key, orgId, now),
  });
}
