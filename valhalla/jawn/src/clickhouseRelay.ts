/**
 * Entry point of the ClickHouse relay (lib/experiential/clickhouseRelay.ts),
 * run from the jawn image on Experiential's cluster:
 * `node dist/valhalla/jawn/src/clickhouseRelay.js`.
 */
import { createServer } from "http";
import { relayConfig, relayHandler } from "./lib/experiential/clickhouseRelay";

const config = relayConfig();
// The canary map, read now and every 30 s; the last good map is kept.
config.cutovers.start();
const handler = relayHandler(config);
const port = parseInt(process.env.HELICONE_CH_RELAY_PORT ?? "8124");
createServer((req, res) => void handler(req, res)).listen(port, "0.0.0.0", () => {
  console.log(`ClickHouse relay on :${port}`);
});
