import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";

// A fake pg-promise database: records which statements ran inside which
// transaction, and lets a test make the first statement of a transaction
// (the mode guard) fail as it would on the other database.
type Call = { tx: number | null; sql: string; params?: unknown[] };
const calls: Call[] = [];
let txCount = 0;
let guardFails: number[] = [];
// Statement failures to inject: [tx number, SQL substring, SQLSTATE].
let statementFails: Array<[number, string, string]> = [];
let commitFails: number[] = [];
const commits: number[] = [];
const rollbacks: number[] = [];

function pgError(code: string, message: string) {
  return Object.assign(new Error(message), { code });
}

function fakeTask(tx: number) {
  const t: any = {
    any: async (sql: string, params?: unknown[]) => {
      calls.push({ tx, sql, params });
      const fail = statementFails.find(([n, text]) => n === tx && sql.includes(text));
      if (fail) {
        throw pgError(fail[2], "cannot execute INSERT in a read-only transaction");
      }
      if (sql.includes("RETURNING id")) {
        return [{ id: `id-${calls.length}` }];
      }
      return [];
    },
    one: async (sql: string) => {
      calls.push({ tx, sql });
      if (sql.includes("postgres_mode_guard") && guardFails.includes(tx)) {
        throw new Error('invalid input syntax for type boolean: "postgres-mode-mismatch:on_ours=false"');
      }
      return { postgres_mode_guard: true };
    },
    oneOrNone: async (sql: string, params?: unknown[]) => {
      calls.push({ tx, sql, params });
      return { id: "version" };
    },
    none: async (sql: string, params?: unknown[]) => {
      calls.push({ tx, sql, params });
      return null;
    },
    tx: async (fn: (inner: any) => Promise<unknown>) => fn(t), // a savepoint in the same transaction
  };
  return t;
}

jest.mock("../pgpClient", () => ({
  HELICONE_PGP: jest.fn(),
  HELICONE_DB: {
    any: async (sql: string, params?: unknown[]) => {
      calls.push({ tx: null, sql, params });
      return [];
    },
    tx: async (fn: (t: any) => Promise<unknown>) => {
      txCount += 1;
      const n = txCount;
      let result: unknown;
      try {
        result = await fn(fakeTask(n));
      } catch (error) {
        rollbacks.push(n);
        throw error;
      }
      if (commitFails.includes(n)) {
        throw pgError("08006", "server closed the connection unexpectedly"); // during COMMIT
      }
      commits.push(n);
      return result;
    },
  },
}));
jest.mock("../../../resetPromptCache", () => ({ resetPromptCache: jest.fn() }));

import { dbExecute } from "../dbExecute";
import { dbExecuteInMode, runInMode } from "../modeTransaction";
import {
  authUsersTable,
  isExperientialPostgres,
  setPoolerModeReaderForTests,
} from "../../../db/experientialPostgres";
import { PoolerModeReader, PoolerState } from "../../../../../../../packages/common/postgres/poolerMode";
import { S3Client } from "../s3Client";
import { transactionScope } from "../transactionScope";
import { Prompt2025Manager } from "../../../../managers/prompt/PromptManager";

const saved = { ...process.env };
let state: PoolerState;
let reader: PoolerModeReader;

beforeEach(() => {
  calls.length = 0;
  txCount = 0;
  guardFails = [];
  statementFails = [];
  commitFails = [];
  commits.length = 0;
  rollbacks.length = 0;
  process.env.SUPABASE_DATABASE_URL = "postgres://pooler/helicone";
  process.env.POSTGRES_BACKEND = "pooler";
  state = { mode: "experiential", paused: false, epoch: 1 };
  reader = new PoolerModeReader({ readState: async () => state, intervalMs: 5, log: () => undefined });
  setPoolerModeReaderForTests(reader);
});

afterEach(() => {
  process.env = { ...saved };
  setPoolerModeReaderForTests(null);
  jest.restoreAllMocks();
});

describe("runInMode on POSTGRES_BACKEND=pooler", () => {
  test("reads the mode once and runs every statement in one guarded transaction", async () => {
    await reader.poll();
    const seen: string[] = [];
    await runInMode(async (mode) => {
      await dbExecute("INSERT INTO a VALUES ($1)", [1]);
      state = { mode: "helicone", paused: false, epoch: 2 };
      await reader.poll(); // a repoint observed mid-write does not change this write's mode
      seen.push(mode, String(isExperientialPostgres()));
      await dbExecute(`SELECT * FROM ${authUsersTable(mode)}`, []);
    });
    expect(txCount).toBe(1);
    expect(calls.map((c) => c.tx)).toEqual([1, 1, 1]);
    expect(calls[0].sql).toContain("postgres_mode_guard");
    expect(calls[0].sql).toContain("= true");
    expect(calls[2].sql).toContain("helicone.users");
    expect(seen).toEqual(["experiential", "true"]);
  });

  test("a mismatch rolls back before the work and rebuilds it in the pooler's new mode", async () => {
    await reader.poll();
    guardFails = [1];
    const modes: string[] = [];
    const switched = setTimeout(() => {
      state = { mode: "helicone", paused: false, epoch: 2 };
      void reader.poll();
    }, 20);
    await runInMode(async (mode) => {
      modes.push(mode);
      await dbExecute(`SELECT id FROM ${authUsersTable(mode)}`, []);
    });
    clearTimeout(switched);
    expect(modes).toEqual(["helicone"]); // the first attempt's work never ran
    expect(txCount).toBe(2);
    const work = calls.filter((c) => !c.sql.includes("postgres_mode_guard"));
    expect(work).toEqual([{ tx: 2, sql: "SELECT id FROM auth.users", params: [] }]);
  });

  test("waits while the pooler is paused, then runs in the mode it resumed with", async () => {
    state = { mode: "helicone", paused: true, epoch: 1 };
    await reader.poll();
    setTimeout(() => {
      state = { mode: "experiential", paused: false, epoch: 2 };
      void reader.poll();
    }, 20);
    const result = await dbExecuteInMode<{ id: string }>((mode) => [
      `SELECT id FROM ${authUsersTable(mode)} WHERE email = $1`,
      ["a@b"],
    ]);
    expect(result.error).toBeNull();
    expect(calls.map((c) => c.sql)).toEqual([
      expect.stringContaining("= true"),
      "SELECT id FROM helicone.users WHERE email = $1",
    ]);
  });

  test("a prompt create (prompt, version with its body, environment) lands in one transaction", async () => {
    await reader.poll();
    jest.spyOn(S3Client.prototype, "store").mockResolvedValue({ data: "ok", error: null });
    const manager = new Prompt2025Manager({ organizationId: "11111111-1111-1111-1111-111111111111", userId: "u" } as any);
    const result = await manager.createPrompt({
      name: "p",
      tags: [],
      promptBody: { model: "m", messages: [] } as any,
    });
    expect(result.error).toBeNull();
    expect(txCount).toBe(1);
    expect(new Set(calls.map((c) => c.tx))).toEqual(new Set([1]));
    const sql = calls.map((c) => c.sql.replace(/\s+/g, " "));
    expect(sql[0]).toContain("postgres_mode_guard");
    expect(sql.some((q) => q.includes("INSERT INTO prompts_2025 "))).toBe(true);
    expect(sql.some((q) => q.includes("INSERT INTO prompts_2025_versions") && q.includes("prompt_body"))).toBe(true);
    expect(sql.some((q) => q.includes("UPDATE prompts_2025_versions SET environments"))).toBe(true);
  });
});

describe("runInMode failures on POSTGRES_BACKEND=pooler", () => {
  const manager = () =>
    new Prompt2025Manager({ organizationId: "11111111-1111-1111-1111-111111111111", userId: "u" } as any);
  const create = () =>
    manager().createPrompt({ name: "p", tags: [], promptBody: { model: "m", messages: [] } as any });

  test("a statement failing mid-transaction with a switch SQLSTATE rolls back and the create is rebuilt", async () => {
    await reader.poll();
    const store = jest.spyOn(S3Client.prototype, "store").mockResolvedValue({ data: "ok", error: null });
    const warn = jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    statementFails = [[1, "INSERT INTO prompts_2025_versions", "25006"]];
    const result = await create();
    expect(result.error).toBeNull();
    expect(rollbacks).toEqual([1]);
    expect(commits).toEqual([2]);
    // The failed attempt wrote no S3 body; the retried one wrote exactly one.
    expect(store).toHaveBeenCalledTimes(1);
    expect(warn.mock.calls.some(([m]) => String(m).includes("sqlstate=25006"))).toBe(true);
    // Nothing ran after the failed statement in the first transaction.
    const firstTx = calls.filter((c) => c.tx === 1).map((c) => c.sql.replace(/\s+/g, " "));
    expect(firstTx[firstTx.length - 1]).toContain("INSERT INTO prompts_2025_versions");
  });

  test("an ambiguous COMMIT is never retried: the caller sees the failure", async () => {
    await reader.poll();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    commitFails = [1];
    let runs = 0;
    await expect(
      runInMode(async () => {
        runs++;
        await dbExecute("INSERT INTO a VALUES (1)", []);
        return { data: "x", error: null };
      })
    ).rejects.toMatchObject({ code: "08006" });
    expect(runs).toBe(1);
    expect(txCount).toBe(1);
  });

  test("S3 runs after COMMIT, outside the transaction, in Helicone's order", async () => {
    await reader.poll();
    const order: string[] = [];
    const db = jest.requireMock("../pgpClient") as any;
    const realTx = db.HELICONE_DB.tx;
    db.HELICONE_DB.tx = async (fn: any) => {
      const value = await realTx(fn);
      order.push("commit");
      return value;
    };
    jest.spyOn(S3Client.prototype, "store").mockImplementation(async () => {
      order.push(transactionScope.getStore() ? "s3-inside-transaction" : "s3");
      return { data: "ok", error: null };
    });
    try {
      const result = await create();
      expect(result.error).toBeNull();
      expect(order).toEqual(["commit", "s3"]);
    } finally {
      db.HELICONE_DB.tx = realTx;
    }
  });

  test("an S3 failure answers the error and leaves the committed rows, as on Helicone", async () => {
    await reader.poll();
    jest.spyOn(S3Client.prototype, "store").mockResolvedValue({ data: null, error: "S3 unavailable" });
    const result = await create();
    expect(result.error).toBe("S3 unavailable");
    expect(txCount).toBe(1);
    expect(commits).toEqual([1]);
    expect(rollbacks).toEqual([]);
  });

  test("an ordinary statement error rolls back and is returned, not retried", async () => {
    await reader.poll();
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    statementFails = [[1, "INSERT INTO prompts_2025 ", "23505"]];
    const store = jest.spyOn(S3Client.prototype, "store").mockResolvedValue({ data: "ok", error: null });
    const result = await create();
    expect(result.error).toBeTruthy();
    expect(txCount).toBe(1);
    expect(rollbacks).toEqual([1]);
    expect(store).not.toHaveBeenCalled();
  });

  test("retries are capped", async () => {
    await reader.poll();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    jest.spyOn(console, "error").mockImplementation(() => undefined);
    statementFails = [1, 2, 3, 4, 5, 6].map((n) => [n, "INSERT INTO a", "57P01"] as [number, string, string]);
    // Keep the bounded waits short: the mode never changes here.
    jest.spyOn(reader, "waitForModeChange").mockResolvedValue(false);
    await expect(
      runInMode(async () => dbExecute("INSERT INTO a VALUES (1)", []))
    ).rejects.toThrow("after 5 attempts");
    expect(txCount).toBe(5);
  });
});

describe("runInMode on Helicone's own deployment", () => {
  test("adds no transaction and no guard (unchanged)", async () => {
    process.env.POSTGRES_BACKEND = "helicone";
    await runInMode(async (mode) => {
      expect(mode).toBe("helicone");
      await dbExecute(`SELECT id FROM ${authUsersTable(mode)}`, []);
    });
    expect(txCount).toBe(0);
    expect(calls).toEqual([{ tx: null, sql: "SELECT id FROM auth.users", params: [] }]);
  });
});

describe("PgBouncer's cached login failure after a resume", () => {
  test("a refused BEGIN is retried; nothing ran in the refused attempt", async () => {
    await reader.poll();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = jest.requireMock("../pgpClient") as any;
    const realTx = db.HELICONE_DB.tx;
    let first = true;
    db.HELICONE_DB.tx = async (fn: any) => {
      if (first) {
        first = false;
        txCount += 1;
        throw Object.assign(
          new Error("server login has been failing, cached error: pause mode (server_login_retry)"),
          { code: "08P01" }
        );
      }
      return realTx(fn);
    };
    try {
      let runs = 0;
      await runInMode(async () => {
        runs++;
        await dbExecute("INSERT INTO a VALUES (1)", []);
      });
      expect(runs).toBe(1);
      expect(txCount).toBe(2);
      expect(commits).toEqual([2]);
    } finally {
      db.HELICONE_DB.tx = realTx;
    }
  });

  test("a statement outside a transaction is sent once more", async () => {
    await reader.poll();
    jest.spyOn(console, "warn").mockImplementation(() => undefined);
    const db = jest.requireMock("../pgpClient") as any;
    const realAny = db.HELICONE_DB.any;
    let refused = 0;
    db.HELICONE_DB.any = async (sql: string, params?: unknown[]) => {
      if (refused === 0) {
        refused++;
        throw Object.assign(new Error("server login has been failing, cached error: pause mode"), { code: "08P01" });
      }
      return realAny(sql, params);
    };
    try {
      const result = await dbExecute("SELECT 1", []);
      expect(result.error).toBeNull();
      expect(refused).toBe(1);
    } finally {
      db.HELICONE_DB.any = realAny;
    }
  });
});

describe("runInMode keeps nothing per call", () => {
  // `gc` without --expose-gc: V8 lets the flag be set at run time, and a fresh
  // context then sees the function.
  function collect(): void {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    require("v8").setFlagsFromString("--expose-gc");
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const gc = require("vm").runInNewContext("gc") as () => void;
    gc();
    gc();
  }

  test("10k prompt creates through runInMode leave the heap flat", async () => {
    await reader.poll();
    // Plain stubs, not jest mocks: a mock records every call's arguments.
    const realStore = S3Client.prototype.store;
    S3Client.prototype.store = (async () => ({ data: "ok", error: null })) as any;
    const manager = new Prompt2025Manager({ organizationId: "11111111-1111-1111-1111-111111111111", userId: "u" } as any);
    const create = async (i: number) => {
      const result = await manager.createPrompt({
        name: `p-${i}`,
        tags: ["t"],
        promptBody: { model: "m", messages: [{ role: "system", content: "x".repeat(2000) }] } as any,
      });
      expect(result.error).toBeNull();
    };
    try {
      for (let i = 0; i < 1000; i++) {
        await create(i);
        calls.length = 0; // the fake's own statement log
        commits.length = 0;
      }
      collect();
      const before = process.memoryUsage().heapUsed;
      for (let i = 0; i < 10000; i++) {
        await create(i);
        calls.length = 0;
        commits.length = 0;
      }
      collect();
      const grown = process.memoryUsage().heapUsed - before;
      expect(transactionScope.getStore()).toBeUndefined();
      // The leak this guards against kept ~75 KB per create (750 MB here).
      expect(grown).toBeLessThan(10 * 1024 * 1024);
    } finally {
      S3Client.prototype.store = realStore;
    }
  }, 120000);
});
