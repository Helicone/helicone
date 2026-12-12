import { describe, expect, jest, test } from "@jest/globals";
import { EventEmitter } from "events";

jest.mock("../../lib/shared/db/pgpClient", () => ({ HELICONE_DB: {}, HELICONE_PGP: jest.fn() }));
jest.mock("../controlPlane", () => ({ websocketListeners: {} }));
jest.mock("../managers/keys", () => ({ getKeys: jest.fn() }));

import { GatewayKeyListener, ListenClient, ListenConnection } from "../dbListener";

class FakeClient extends EventEmitter {
  queries: string[] = [];
  async query(sql: string) {
    this.queries.push(sql);
    return [];
  }
}

function harness(connectFailures = 0) {
  const clients: FakeClient[] = [];
  let failuresLeft = connectFailures;
  const sent: Array<{ org: string; message: any }> = [];
  const sockets = (org: string) => [{ socket: { send: (message: unknown) => sent.push({ org, message }) } }];
  const keyCalls: string[] = [];
  const sleeps: number[] = [];
  const listener = new GatewayKeyListener({
    connect: async (): Promise<ListenConnection> => {
      if (failuresLeft > 0) {
        failuresLeft--;
        throw new Error("connection refused");
      }
      const client = new FakeClient();
      clients.push(client);
      return { client: client as unknown as ListenClient, release: () => undefined };
    },
    organizationIds: () => ["org-a", "org-b"],
    getListeners: sockets,
    getKeys: (async (org: string) => {
      keyCalls.push(org);
      return { data: [{ user_id: `u-${org}`, api_key_hash: `h-${org}` }], error: null };
    }) as any,
    sleep: async (ms) => {
      sleeps.push(ms);
    },
    log: () => undefined,
    initialBackoffMs: 100,
    maxBackoffMs: 400,
  });
  return { listener, clients, sent, keyCalls, sleeps };
}

const flush = () => new Promise((resolve) => setImmediate(resolve));

describe("GatewayKeyListener", () => {
  test("listens and pushes one organization's keys on a notification", async () => {
    const h = harness();
    await h.listener.start();
    expect(h.clients[0].queries).toEqual(["LISTEN connected_gateways"]);
    expect(h.sent).toEqual([]); // no re-send on the first connection
    h.clients[0].emit("notification", {
      payload: JSON.stringify({ event: "api_key_updated", organization_id: "org-a", op: "INSERT" }),
    });
    await flush();
    expect(h.sent).toEqual([
      {
        org: "org-a",
        message: { _type: "Update", Keys: { data: [{ ownerId: "u-org-a", keyHash: "h-org-a", organizationId: "org-a" }] } },
      },
    ]);
  });

  test("reconnects after the connection ends and re-sends every connected organization's keys", async () => {
    const h = harness();
    await h.listener.start();
    h.clients[0].emit("end");
    await flush();
    await flush();
    expect(h.clients).toHaveLength(2);
    expect(h.clients[1].queries).toEqual(["LISTEN connected_gateways"]);
    expect(h.keyCalls.sort()).toEqual(["org-a", "org-b"]);
    expect(h.sent.map((s) => s.org).sort()).toEqual(["org-a", "org-b"]);
    // The old connection no longer delivers.
    h.clients[0].emit("notification", { payload: JSON.stringify({ event: "api_key_updated", organization_id: "org-a" }) });
    await flush();
    expect(h.sent).toHaveLength(2);
  });

  test("an error reconnects too, with backoff while the database is unreachable", async () => {
    const h = harness();
    await h.listener.start();
    // The next three connects fail before one succeeds.
    let failures = 3;
    const original = (h.listener as any).deps.connect;
    (h.listener as any).deps.connect = async () => {
      if (failures-- > 0) {
        throw new Error("pooler paused");
      }
      return original();
    };
    h.clients[0].emit("error", new Error("terminating connection due to administrator command"));
    for (let i = 0; i < 10; i++) {
      await flush();
    }
    expect(h.sleeps).toEqual([100, 200, 400]);
    expect(h.clients).toHaveLength(2);
    expect(h.sent.map((s) => s.org).sort()).toEqual(["org-a", "org-b"]);
  });

  test("retries the first connection until it succeeds", async () => {
    const h = harness(2);
    await h.listener.start();
    expect(h.sleeps).toEqual([100, 200]);
    expect(h.clients).toHaveLength(1);
    expect(h.sent).toEqual([]);
  });

  test("a pooler repoint re-sends without a reconnect", async () => {
    const h = harness();
    await h.listener.start();
    await h.listener.resendAll("pooler_epoch_2");
    expect(h.sent.map((s) => s.org).sort()).toEqual(["org-a", "org-b"]);
  });
});
