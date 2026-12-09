/**
 * The logging-only fallback for a key's org (DBWrapper.getAuthParamsForLogging).
 */
import { AuthParams } from "../dbLogger/DBLoggable";
import { Result, ok } from "../util/results";

// Not an authorization cache (cacheKeys.ts holds those): the org a key LOGS
// under, kept a week and rewritten at most hourly, read only when the live
// lookup fails for a request that was already served.
export const LOGGING_AUTH_PREFIX = "authParamsLog1-";
export const LOGGING_AUTH_TTL_SECONDS = 7 * 24 * 3600;
export const LOGGING_AUTH_REFRESH_SECONDS = 3600;

export interface LoggingCopy {
  read(): Promise<string | null>;
  write(value: string): Promise<void>;
}

/**
 * ``fresh`` when the live lookup answered (and the stored copy refreshed at most
 * hourly, or when the org changed), else the stored copy, else ``fresh``'s error.
 */
export async function withLoggingFallback(
  fresh: Result<AuthParams, string>,
  copy: LoggingCopy,
  now: number = Date.now()
): Promise<Result<AuthParams, string>> {
  let stored: { params: AuthParams; at: number } | null = null;
  try {
    const raw = await copy.read();
    stored = raw ? JSON.parse(raw) : null;
  } catch (error) {
    console.error(`Logging auth copy unreadable: ${error}`);
  }
  if (fresh.error === null) {
    if (
      stored === null ||
      stored.params.organizationId !== fresh.data.organizationId ||
      now - stored.at > LOGGING_AUTH_REFRESH_SECONDS * 1000
    ) {
      try {
        await copy.write(JSON.stringify({ params: fresh.data, at: now }));
      } catch (error) {
        console.error(`Logging auth copy not stored: ${error}`);
      }
    }
    return fresh;
  }
  if (stored !== null) {
    console.error(
      `Auth lookup failed (${fresh.error}); logging under the last known org`
    );
    return ok(stored.params);
  }
  return fresh;
}
