import { describe, expect, test } from "@jest/globals";
import { EventEmitter } from "events";
// eslint-disable-next-line @typescript-eslint/no-var-requires
const Pool = require("pg-pool");
// eslint-disable-next-line @typescript-eslint/no-var-requires
const pgPromise = require("pg-promise");
import {
  discardBrokenClients,
  isBrokenConnectionError,
} from "../common/postgres/brokenConnection";

/** A node-postgres Client stand-in: its queries fail as `failures` says, in order. */
function fakeClientClass(failures: Array<Error | null>) {
  const made: FakeClient[] = [];
  class FakeClient extends EventEmitter {
    _queryable = true;
    _ending = false;
    destroyed = false;
    id = made.length + 1;
    connection = { stream: { destroy: () => { this.destroyed = true; } } };
    constructor() {
      super();
      made.push(this);
    }
    connect(cb?: (err: Error | null) => void) {
      if (cb) return void process.nextTick(() => cb(null));
      return Promise.resolve();
    }
    query(text: unknown, values?: unknown, cb?: (err: Error | null, res?: unknown) => void) {
      const callback = typeof values === "function" ? (values as typeof cb) : cb;
      const failure = failures.shift() ?? null;
      const result = { rows: [{ client: this.id }], rowCount: 1, command: "SELECT", fields: [] };
      if (callback) {
        process.nextTick(() => (failure ? callback(failure) : callback(null, result)));
        return undefined;
      }
      return failure ? Promise.reject(failure) : Promise.resolve(result);
    }
    end(cb?: () => void) {
      this._ending = true;
      if (cb) return void process.nextTick(cb);
      return Promise.resolve();
    }
    release?: (err?: unknown) => void;
  }
  return { FakeClient, made };
}

const timeout = () => new Error("Query read timeout");

describe("a client whose query timed out is never reused", () => {
  test("pg-pool: the next checkout is a fresh client, and the dead socket is destroyed", async () => {
    const { FakeClient, made } = fakeClientClass([timeout(), null]);
    const pool = discardBrokenClients(new Pool({ Client: FakeClient, max: 1 }));
    const first = await pool.connect();
    await expect(first.query("select 1")).rejects.toThrow("Query read timeout");
    first.release();
    const second = await pool.connect();
    expect(second).not.toBe(first);
    expect(made).toHaveLength(2);
    expect(made[0].destroyed).toBe(true);
    second.release();
    await pool.end();
  });

  test("pg-pool without it (the bug): the timed-out client is handed out again", async () => {
    const { FakeClient } = fakeClientClass([timeout(), null]);
    const pool = new Pool({ Client: FakeClient, max: 1 });
    const first = await pool.connect();
    await expect(first.query("select 1")).rejects.toThrow("Query read timeout");
    first.release();
    const second = await pool.connect();
    expect(second).toBe(first);
    second.release();
    await pool.end();
  });

  test("a statement's own error keeps the client: only broken connections are discarded", async () => {
    const statementError = Object.assign(new Error('relation "x" does not exist'), { code: "42P01" });
    const { FakeClient, made } = fakeClientClass([statementError, null]);
    const pool = discardBrokenClients(new Pool({ Client: FakeClient, max: 1 }));
    const first = await pool.connect();
    await expect(first.query("select * from x")).rejects.toThrow("does not exist");
    first.release();
    const second = await pool.connect();
    expect(second).toBe(first);
    expect(made).toHaveLength(1);
    second.release();
    await pool.end();
  });

  test("pg-promise (jawn's HELICONE_DB): a query that timed out does not poison the next one", async () => {
    const { FakeClient, made } = fakeClientClass([timeout(), null]);
    const pgp = pgPromise();
    const db = pgp({ Client: FakeClient, max: 1 } as any);
    discardBrokenClients(db.$pool);
    await expect(db.any("select 1")).rejects.toThrow("Query read timeout");
    const rows = await db.any("select 1");
    expect(rows[0].client).toBe(2); // a new client answered
    expect(made[0].destroyed).toBe(true);
    await db.$pool.end();
    pgp.end();
  });

  test("isBrokenConnectionError: timeouts and connection failures, not statement errors", () => {
    expect(isBrokenConnectionError(timeout())).toBe(true);
    expect(isBrokenConnectionError(new Error("Connection terminated unexpectedly"))).toBe(true);
    expect(isBrokenConnectionError(Object.assign(new Error("x"), { code: "ECONNRESET" }))).toBe(true);
    expect(isBrokenConnectionError(Object.assign(new Error("x"), { code: "08006" }))).toBe(true);
    expect(isBrokenConnectionError(Object.assign(new Error("x"), { code: "57P01" }))).toBe(true);
    expect(isBrokenConnectionError(Object.assign(new Error("canceling statement"), { code: "57014" }))).toBe(false);
    expect(isBrokenConnectionError(Object.assign(new Error("dup"), { code: "23505" }))).toBe(false);
    expect(isBrokenConnectionError(null)).toBe(false);
  });
});
