import { NotificationResponseMessage } from "pg-protocol/dist/messages";
import { HELICONE_DB, HELICONE_PGP } from "../lib/shared/db/pgpClient";
import { listenDatabaseUrl } from "../lib/db/experientialPostgres";
import { SecretManager } from "@helicone-package/secrets/SecretManager";
import { websocketListeners } from "./controlPlane";
import { dbExecute } from "../lib/shared/db/dbExecute";
import { getKeys } from "./managers/keys";

interface BroadcastPayload {
  event: "api_key_updated";
  organization_id: string;
  api_key_id?: number;
  op: "INSERT" | "UPDATE" | "DELETE";
}

// LISTEN to connected_gateways. On Experiential's Postgres the SQL pool may be
// a transaction pooler, which drops LISTEN, so the listener holds its own
// session-mode connection (DATABASE_LISTEN_URL).
export const startDBListener = async () => {
  const listenUrl = listenDatabaseUrl();
  const poolUrl = SecretManager.getSecret("SUPABASE_DATABASE_URL", "DATABASE_URL");
  // A session-mode pool URL can carry LISTEN itself; only a different URL
  // needs its own database object.
  const client =
    listenUrl && listenUrl !== poolUrl
      ? await HELICONE_PGP({ connectionString: listenUrl }).connect()
      : await HELICONE_DB.connect();
  await client.client
    .on("notification", async (message: NotificationResponseMessage) => {
      const payload: BroadcastPayload = JSON.parse(message.payload);

      if (payload.event === "api_key_updated") {
        const listeners = websocketListeners.getListeners(
          payload.organization_id
        );

        const keys = await getKeys(payload.organization_id);
        if (keys.error || keys.data?.length === 0) {
          return;
        }

        listeners.forEach((listener) => {
          listener.socket.send({
            _type: "Update",
            Keys: {
              data: keys.data!.map((key) => ({
                ownerId: key.user_id,
                keyHash: key.api_key_hash,
                organizationId: payload.organization_id,
              })),
            },
          });
        });
      }
    })
    .query("LISTEN connected_gateways");
};
