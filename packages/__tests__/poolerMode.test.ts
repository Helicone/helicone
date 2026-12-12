import {
  PoolerModeReader,
  PoolerState,
  PostgresModeUnknownError,
  isModeMismatchError,
  modeGuardSql,
  parsePoolerState,
} from "../common/postgres/poolerMode";

function scripted(answers: Array<PoolerState | null | Error>) {
  let i = 0;
  return async () => {
    const next = answers[Math.min(i, answers.length - 1)];
    i++;
    if (next instanceof Error) {
      throw next;
    }
    return next;
  };
}

const ours = (epoch: number, paused = false): PoolerState => ({ mode: "experiential", paused, epoch });
const helicone = (epoch: number, paused = false): PoolerState => ({ mode: "helicone", paused, epoch });

describe("parsePoolerState", () => {
  it("reads the pooler's document", () => {
    expect(
      parsePoolerState({ target: "ours", paused: false, epoch: 3, changed_at: "2026-12-12T07:00:00Z" })
    ).toEqual({ mode: "experiential", paused: false, epoch: 3 });
    expect(parsePoolerState({ target: "helicone", paused: true, epoch: 0 })).toEqual({
      mode: "helicone",
      paused: true,
      epoch: 0,
    });
  });

  it("never maps an unknown or partial answer to a mode", () => {
    for (const bad of [
      null,
      "ours",
      {},
      { target: "experiential", paused: false, epoch: 1 },
      { target: "OURS", paused: false, epoch: 1 },
      { target: "ours", epoch: 1 },
      { target: "ours", paused: "no", epoch: 1 },
      { target: "ours", paused: false },
      { target: "ours", paused: false, epoch: -1 },
      { target: "ours", paused: false, epoch: 1.5 },
    ]) {
      expect(parsePoolerState(bad)).toBeNull();
    }
  });
});

describe("PoolerModeReader", () => {
  it("is unknown until the first good answer and never guesses", async () => {
    const reader = new PoolerModeReader({ readState: scripted([null, new Error("refused"), ours(1)]), log: () => undefined });
    expect(reader.mode()).toBeNull();
    expect(() => reader.requireMode()).toThrow(PostgresModeUnknownError);
    await reader.poll(); // non-2xx / unreadable
    expect(reader.mode()).toBeNull();
    await reader.poll(); // unreachable
    expect(() => reader.requireMode()).toThrow(PostgresModeUnknownError);
    await reader.poll();
    expect(reader.requireMode()).toBe("experiential");
  });

  it("keeps the last known mode while the pooler is unreachable or stale", async () => {
    let now = 0;
    const logs: string[] = [];
    const reader = new PoolerModeReader({
      readState: scripted([helicone(4), new Error("timeout"), null, new Error("timeout")]),
      now: () => now,
      staleAfterMs: 1000,
      log: (m) => logs.push(m),
    });
    await reader.poll();
    for (let i = 0; i < 3; i++) {
      now += 600;
      await reader.poll();
      expect(reader.mode()).toBe("helicone");
      expect(reader.epoch()).toBe(4);
    }
    expect(reader.ageMs()).toBe(1800);
    expect(logs.some((m) => m.startsWith("postgres_mode_stale mode=helicone"))).toBe(true);
  });

  it("ignores an answer older than one already seen (epoch is monotonic)", async () => {
    const reader = new PoolerModeReader({ readState: scripted([ours(7), helicone(6)]), log: () => undefined });
    await reader.poll();
    await reader.poll();
    expect(reader.mode()).toBe("experiential");
    expect(reader.epoch()).toBe(7);
  });

  it("follows a switch: paused, repointed while paused, then resumed; reports each new epoch", async () => {
    const epochs: number[] = [];
    const reader = new PoolerModeReader({
      readState: scripted([helicone(1), helicone(1, true), ours(2, true), ours(2)]),
      onEpochChange: (state) => epochs.push(state.epoch),
      log: () => undefined,
    });
    await reader.poll();
    expect(reader.paused()).toBe(false);
    await reader.poll();
    expect(reader.paused()).toBe(true);
    expect(reader.mode()).toBe("helicone");
    await reader.poll();
    expect(reader.mode()).toBe("experiential");
    expect(reader.paused()).toBe(true);
    await reader.poll();
    expect(reader.paused()).toBe(false);
    expect(epochs).toEqual([2]);
  });

  it("holds callers while paused and releases them on resume", async () => {
    const reader = new PoolerModeReader({
      readState: scripted([ours(1, true), ours(1, false)]),
      intervalMs: 10,
      log: () => undefined,
    });
    await reader.poll();
    let released = false;
    const waiting = reader.waitUntilServing(2000).then((ok) => {
      released = ok;
    });
    await new Promise((r) => setTimeout(r, 30));
    expect(released).toBe(false);
    await reader.poll();
    await waiting;
    expect(released).toBe(true);
  });

  it("bounds the wait and reports it timed out", async () => {
    const reader = new PoolerModeReader({ readState: scripted([ours(1, true)]), intervalMs: 5, log: () => undefined });
    await reader.poll();
    await expect(reader.waitUntilServing(30)).resolves.toBe(false);
    await expect(reader.waitForModeChange("experiential", 30)).resolves.toBe(false);
  });
});

describe("mode guard", () => {
  it("checks the database's own identity, raising a recognisable error on mismatch", () => {
    expect(modeGuardSql("experiential")).toContain("to_regclass('helicone.organization') IS NOT NULL) = true");
    expect(modeGuardSql("helicone")).toContain("IS NOT NULL) = false");
    expect(isModeMismatchError(new Error('invalid input syntax for type boolean: "postgres-mode-mismatch:on_ours=true"'))).toBe(true);
    expect(isModeMismatchError(new Error("relation does not exist"))).toBe(false);
  });
});
