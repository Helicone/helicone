import { HELICONE_DB, HELICONE_PGP } from "../lib/shared/db/pgpClient";
import {
  isPoolerPostgres,
  listenDatabaseUrl,
  onPoolerEpochChange,
} from "../lib/db/experientialPostgres";
import { SecretManager } from "@helicone-package/secrets/SecretManager";
import { websocketListeners } from "./controlPlane";
import { getKeys } from "./managers/keys";

interface BroadcastPayload {
  event: "api_key_updated";
  organization_id: string;
  api_key_id?: number;
  op: "INSERT" | "UPDATE" | "DELETE";
}

/** The part of a pg client the listener uses. */
export interface ListenClient {
  on(event: "notification", fn: (message: { payload?: string }) => void): unknown;
  on(event: "error", fn: (error: Error) => void): unknown;
  on(event: "end", fn: () => void): unknown;
  removeAllListeners(event?: string): unknown;
  query(sql: string): Promise<unknown>;
}

export interface ListenConnection {
  client: ListenClient;
  /** Releases the connection (closes it for a direct connection). */
  release(): void;
}

export interface GatewaySocket {
  socket: { send(message: unknown): void };
}

export interface GatewayKeyListenerDeps {
  connect: () => Promise<ListenConnection>;
  organizationIds: () => string[];
  getListeners: (organizationId: string) => GatewaySocket[];
  getKeys: typeof getKeys;
  sleep?: (ms: number) => Promise<void>;
  log?: (message: string) => void;
  initialBackoffMs?: number;
  maxBackoffMs?: number;
}

/**
 * LISTEN connected_gateways and push an organization's keys to its connected
 * gateways on every change.
 *
 * The connection can drop (a database restart, or the switch pooler's
 * repoint, which ends every session). The listener then reconnects with
 * backoff and re-sends the full key set of every organization with a
 * connected gateway: notifications sent while it was down are lost, so a
 * gateway may otherwise keep a revoked key or miss a new one. A pooler repoint
 * (a new `/state` epoch) also triggers the full re-send.
 */
export class GatewayKeyListener {
  private current: ListenConnection | null = null;
  private stopped = false;
  private reconnecting = false;
  private connectedOnce = false;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly log: (message: string) => void;
  private readonly initialBackoffMs: number;
  private readonly maxBackoffMs: number;

  constructor(private readonly deps: GatewayKeyListenerDeps) {
    this.sleep = deps.sleep ?? ((ms) => new Promise((resolve) => setTimeout(resolve, ms)));
    this.log = deps.log ?? ((message) => console.warn(message));
    this.initialBackoffMs = deps.initialBackoffMs ?? 250;
    this.maxBackoffMs = deps.maxBackoffMs ?? 10000;
  }

  /** Connects (retrying until it succeeds) and starts listening. */
  async start(): Promise<void> {
    await this.connectWithRetry();
  }

  stop(): void {
    this.stopped = true;
    this.dropCurrent();
  }

  /** Sends the full key set to every organization with a connected gateway. */
  async resendAll(reason: string): Promise<void> {
    const organizationIds = this.deps.organizationIds();
    this.log(`gateway_keys_resend reason=${reason} organizations=${organizationIds.length}`);
    await Promise.all(organizationIds.map((organizationId) => this.sendKeys(organizationId)));
  }

  async sendKeys(organizationId: string): Promise<void> {
    const listeners = this.deps.getListeners(organizationId);
    if (listeners.length === 0) {
      return;
    }
    const keys = await this.deps.getKeys(organizationId);
    if (keys.error || !keys.data || keys.data.length === 0) {
      return;
    }
    listeners.forEach((listener) => {
      listener.socket.send({
        _type: "Update",
        Keys: {
          data: keys.data!.map((key) => ({
            ownerId: key.user_id,
            keyHash: key.api_key_hash,
            organizationId,
          })),
        },
      });
    });
  }

  private async handleNotification(message: { payload?: string }): Promise<void> {
    let payload: BroadcastPayload;
    try {
      payload = JSON.parse(message.payload ?? "");
    } catch {
      this.log("gateway_keys_notification_unparseable");
      return;
    }
    if (payload.event === "api_key_updated") {
      await this.sendKeys(payload.organization_id);
    }
  }

  private dropCurrent(): void {
    const current = this.current;
    this.current = null;
    if (current) {
      current.client.removeAllListeners("notification");
      current.client.removeAllListeners("end");
      // Keep an error handler: an unhandled 'error' event would crash the process.
      current.client.removeAllListeners("error");
      current.client.on("error", () => undefined);
      try {
        current.release();
      } catch {
        // already closed
      }
    }
  }

  private onLost(reason: string): void {
    if (this.stopped || this.reconnecting) {
      return;
    }
    this.log(`gateway_keys_listener_lost reason=${reason}`);
    this.dropCurrent();
    void this.connectWithRetry();
  }

  private async connectWithRetry(): Promise<void> {
    this.reconnecting = true;
    let backoff = this.initialBackoffMs;
    try {
      while (!this.stopped) {
        try {
          const connection = await this.deps.connect();
          connection.client.on("notification", (message) => {
            void this.handleNotification(message).catch((error) =>
              this.log(`gateway_keys_push_failed ${String(error)}`)
            );
          });
          connection.client.on("error", (error) => this.onLost(`error: ${error.message}`));
          connection.client.on("end", () => this.onLost("end"));
          await connection.client.query("LISTEN connected_gateways");
          this.current = connection;
          const reconnected = this.connectedOnce;
          this.connectedOnce = true;
          this.reconnecting = false;
          if (reconnected) {
            // Notifications sent while the connection was down are lost.
            await this.resendAll("reconnect");
          }
          return;
        } catch (error) {
          this.log(
            `gateway_keys_listener_connect_failed retry_in_ms=${backoff} ${String(error)}`
          );
          this.dropCurrent();
          await this.sleep(backoff);
          backoff = Math.min(backoff * 2, this.maxBackoffMs);
        }
      }
    } finally {
      this.reconnecting = false;
    }
  }
}

function connectForListen(): () => Promise<ListenConnection> {
  const listenUrl = listenDatabaseUrl();
  const poolUrl = SecretManager.getSecret("SUPABASE_DATABASE_URL", "DATABASE_URL");
  // A separate LISTEN URL (the pooler's session-mode alias) gets its own
  // direct connection; otherwise, as before, a connection from jawn's pool.
  const listenDb =
    listenUrl && listenUrl !== poolUrl ? HELICONE_PGP({ connectionString: listenUrl }) : null;
  return async () => {
    const connected = listenDb
      ? await listenDb.connect({ direct: true })
      : await HELICONE_DB.connect();
    return {
      client: connected.client as unknown as ListenClient,
      release: () => {
        void connected.done();
      },
    };
  };
}

// LISTEN to connected_gateways (see GatewayKeyListener).
export const startDBListener = async () => {
  const listener = new GatewayKeyListener({
    connect: connectForListen(),
    organizationIds: () => websocketListeners.organizationIds(),
    getListeners: (organizationId) => websocketListeners.getListeners(organizationId),
    getKeys,
  });
  if (isPoolerPostgres()) {
    onPoolerEpochChange((epoch) => {
      void listener.resendAll(`pooler_epoch_${epoch}`);
    });
  }
  await listener.start();
  return listener;
};
