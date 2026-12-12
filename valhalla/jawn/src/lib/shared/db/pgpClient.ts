import pgPromise from "pg-promise";
import { SecretManager } from "@helicone-package/secrets/SecretManager";

export const HELICONE_PGP = pgPromise();

/**
 * Behind the switch pooler (POSTGRES_BACKEND=pooler) a switch pauses the
 * pooler for a bounded time; a connection attempt or query that waits it out
 * must not time out first, so both bounds sit above the pause bound.
 * Otherwise node-postgres's defaults apply, as before.
 */
export const POOLER_CLIENT_TIMEOUT_MS = 25000;
const poolerTimeouts =
  process.env.POSTGRES_BACKEND === "pooler"
    ? {
        connectionTimeoutMillis: POOLER_CLIENT_TIMEOUT_MS,
        query_timeout: POOLER_CLIENT_TIMEOUT_MS,
      }
    : {};

export const HELICONE_DB = HELICONE_PGP({
  ...poolerTimeouts,
  connectionString: SecretManager.getSecret(
    "SUPABASE_DATABASE_URL", // TODO remove supabase URL eventually
    "DATABASE_URL"
  ),
  ssl:
    process.env.VERCEL_ENV && process.env.VERCEL_ENV !== "development"
      ? {
          rejectUnauthorized: true,
          ca: SecretManager.getSecret("SUPABASE_SSL_CERT_CONTENTS")
            ?.split("\\n")
            .join("\n"),
        }
      : undefined,
});
