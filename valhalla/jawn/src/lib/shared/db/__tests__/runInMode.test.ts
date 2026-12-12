import { afterEach, beforeEach, describe, expect, jest, test } from "@jest/globals";

// A fake pg-promise database: records which statements ran inside which
// transaction, and lets a test make the first statement of a transaction
// (the mode guard) fail as it would on the other database.
type Call = { tx: number | null; sql: string; params?: unknown[] };
const calls: Call[] = [];
let txCount = 0;
let guardFails: number[] = [];

function fakeTask(tx: number) {
  const t: any = {
    any: async (sql: string, params?: unknown[]) => {
      calls.push({ tx, sql, params });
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
      return fn(fakeTask(txCount));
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
import { Prompt2025Manager } from "../../../../managers/prompt/PromptManager";

const saved = { ...process.env };
let state: PoolerState;
let reader: PoolerModeReader;

beforeEach(() => {
  calls.length = 0;
  txCount = 0;
  guardFails = [];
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
