/**
 * POST /v1/internal/proxy-keys/verify: the worker's proxy-key verification on
 * Experiential's Postgres (the worker cannot run libsodium). Body
 * `{ proxyKey, storedHash }` (the stored column value); answers
 * `{ verified: boolean }`. Only for a caller holding the server's manual access
 * key (constant-time, fails closed when unset).
 */
import type { Request, Response } from "express";
import { matchesManualAccessKey } from "../../utils/manualAccessKey";
import { verifyProxyKey } from "../../../../../packages/common/proxyKeys/nodeProxyKeys";

export async function verifyProxyKeyRoute(req: Request, res: Response): Promise<void> {
  if (!matchesManualAccessKey(req.headers.authorization?.replace(/^Bearer\s+/i, ""))) {
    res.status(401).json({ error: "Unauthorized" });
    return;
  }
  const { proxyKey, storedHash } = (req.body ?? {}) as { proxyKey?: unknown; storedHash?: unknown };
  if (typeof proxyKey !== "string" || typeof storedHash !== "string" || proxyKey.length > 512 || storedHash.length > 1024) {
    res.status(400).json({ error: "proxyKey and storedHash are required strings" });
    return;
  }
  try {
    res.json({ verified: await verifyProxyKey(proxyKey, storedHash) });
  } catch (error) {
    // The hash queue timed out or libsodium failed: not a verdict.
    console.error(`proxy_key_verify_failed ${String(error)}`);
    res.status(503).json({ error: "Proxy key verification unavailable" });
  }
}
