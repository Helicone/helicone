/**
 * The live Postgres mode of a jawn or web process behind the switch pooler.
 *
 * With POSTGRES_BACKEND=pooler, jawn's and web's direct SQL goes through a
 * PgBouncer whose control sidecar answers `GET /state` with the database it
 * currently targets: Helicone's own Postgres, or Experiential's (the
 * `helicone` compatibility schema). The SQL each mode needs differs (accounts,
 * proxy-key hashing, prompt bodies, ...), so the process reads the mode from
 * the pooler, never from its own configuration or a restart.
 *
 * Fail-safe rules:
 *   - until the first good answer, the mode is unknown and every caller that
 *     needs it waits (bounded) or fails; nothing guesses;
 *   - an unreachable pooler, a non-2xx answer or an unreadable document keeps
 *     the last known mode (the pooler itself is still routing there);
 *   - only a well-formed answer changes the mode.
 * The switch flips `/state` while the pooler is paused and holds the resume for
 * at least two polls, so every process changes mode before any query runs.
 */

export type PostgresMode = "helicone" | "experiential";

export interface PoolerState {
  mode: PostgresMode;
  /** The pooler holds new queries (a switch is in progress). */
  paused: boolean;
  /** Monotonic; bumped on every repoint. */
  epoch: number;
}

/**
 * Reads the pooler's `/state` document,
 * `{"target":"helicone"|"ours","paused":bool,"epoch":int,"changed_at":"RFC3339"}`.
 * Returns null for anything else: an unknown target is never mapped to a mode.
 */
export function parsePoolerState(document: unknown): PoolerState | null {
  if (typeof document !== "object" || document === null) {
    return null;
  }
  const record = document as Record<string, unknown>;
  let mode: PostgresMode;
  if (record.target === "helicone") {
    mode = "helicone";
  } else if (record.target === "ours") {
    mode = "experiential";
  } else {
    return null;
  }
  if (typeof record.paused !== "boolean") {
    return null;
  }
  if (typeof record.epoch !== "number" || !Number.isSafeInteger(record.epoch) || record.epoch < 0) {
    return null;
  }
  return { mode, paused: record.paused, epoch: record.epoch };
}

export class PostgresModeUnknownError extends Error {
  constructor(message = "The Postgres mode is not known yet (pooler /state not read)") {
    super(message);
    this.name = "PostgresModeUnknownError";
    // Keeps instanceof working when compiled to ES5 (web, some test configs).
    Object.setPrototypeOf(this, PostgresModeUnknownError.prototype);
  }
}

export interface PoolerModeReaderOptions {
  /** Fetches and parses one `/state` answer; throws or returns null when it cannot. */
  readState: () => Promise<PoolerState | null>;
  intervalMs?: number;
  now?: () => number;
  log?: (message: string) => void;
  /** Called (once per new epoch, after the first) when the pooler repointed. */
  onEpochChange?: (state: PoolerState, previousEpoch: number) => void;
  /** After this long without a good answer, the reader logs (once per period) that it is stale. */
  staleAfterMs?: number;
}

type Waiter = { done: () => void };

export class PoolerModeReader {
  private state: PoolerState | null = null;
  private lastGoodAt: number | null = null;
  private lastStaleLogAt = 0;
  private timer: ReturnType<typeof setInterval> | null = null;
  private inFlight = false;
  private waiters: Waiter[] = [];
  private readonly intervalMs: number;
  private readonly now: () => number;
  private readonly log: (message: string) => void;
  private readonly staleAfterMs: number;

  constructor(private readonly options: PoolerModeReaderOptions) {
    this.intervalMs = options.intervalMs ?? 250;
    this.now = options.now ?? (() => Date.now());
    this.log = options.log ?? ((message) => console.warn(message));
    this.staleAfterMs = options.staleAfterMs ?? 5000;
  }

  /** Starts polling (idempotent). The timer does not keep the process alive. */
  start(): void {
    if (this.timer !== null) {
      return;
    }
    void this.poll();
    this.timer = setInterval(() => void this.poll(), this.intervalMs);
    const timer = this.timer as { unref?: () => void };
    timer.unref?.();
  }

  stop(): void {
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** One poll. Exposed for tests; overlapping polls are skipped. */
  async poll(): Promise<void> {
    if (this.inFlight) {
      return;
    }
    this.inFlight = true;
    try {
      let next: PoolerState | null = null;
      try {
        next = await this.options.readState();
      } catch (error) {
        next = null;
      }
      if (next !== null) {
        const previous = this.state;
        if (previous !== null && next.epoch < previous.epoch) {
          // An answer older than one already seen (a lagging replica of the
          // sidecar): the epoch is monotonic, so it is not the current state.
          this.noteStale();
          return;
        }
        const changed =
          previous === null ||
          previous.mode !== next.mode ||
          previous.paused !== next.paused ||
          previous.epoch !== next.epoch;
        if (changed) {
          this.log(
            `postgres_mode mode=${next.mode} paused=${next.paused} epoch=${next.epoch} previous=${previous?.mode ?? "unknown"}/${previous?.epoch ?? "-"}`
          );
        }
        this.state = next;
        this.lastGoodAt = this.now();
        this.wake();
        if (previous !== null && previous.epoch !== next.epoch) {
          try {
            this.options.onEpochChange?.(next, previous.epoch);
          } catch (error) {
            this.log(`postgres_mode_epoch_callback_failed ${String(error)}`);
          }
        }
      } else {
        this.noteStale();
      }
    } finally {
      this.inFlight = false;
    }
  }

  /** The last known mode, or null before the first good answer. */
  mode(): PostgresMode | null {
    return this.state?.mode ?? null;
  }

  /** The last known epoch, or null before the first good answer. */
  epoch(): number | null {
    return this.state?.epoch ?? null;
  }

  /** Whether the last good answer said the pooler is paused. */
  paused(): boolean {
    return this.state?.paused ?? false;
  }

  /** Milliseconds since the last good answer (null before the first). */
  ageMs(): number | null {
    return this.lastGoodAt === null ? null : this.now() - this.lastGoodAt;
  }

  /** The current mode; throws while it is unknown. */
  requireMode(): PostgresMode {
    const mode = this.mode();
    if (mode === null) {
      throw new PostgresModeUnknownError();
    }
    return mode;
  }

  /**
   * Resolves once the mode is known and the pooler is not paused, or once
   * `timeoutMs` passes (then the caller proceeds and the pooler queues it).
   */
  async waitUntilServing(timeoutMs: number): Promise<boolean> {
    return this.waitFor(() => this.state !== null && !this.state.paused, timeoutMs);
  }

  /** Resolves when the mode differs from `mode` (true) or the timeout passes (false). */
  async waitForModeChange(mode: PostgresMode, timeoutMs: number): Promise<boolean> {
    return this.waitFor(() => this.state !== null && this.state.mode !== mode, timeoutMs);
  }

  private async waitFor(condition: () => boolean, timeoutMs: number): Promise<boolean> {
    if (condition()) {
      return true;
    }
    const deadline = this.now() + timeoutMs;
    while (this.now() < deadline) {
      await new Promise<void>((resolve) => {
        const waiter: Waiter = { done: resolve };
        this.waiters.push(waiter);
        const timer = setTimeout(() => {
          this.waiters = this.waiters.filter((w) => w !== waiter);
          resolve();
        }, Math.min(this.intervalMs, Math.max(0, deadline - this.now())));
        (timer as { unref?: () => void }).unref?.();
      });
      if (condition()) {
        return true;
      }
    }
    return condition();
  }

  private wake(): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) {
      waiter.done();
    }
  }

  private noteStale(): void {
    const age = this.ageMs();
    const now = this.now();
    if ((age === null || age >= this.staleAfterMs) && now - this.lastStaleLogAt >= this.staleAfterMs) {
      this.lastStaleLogAt = now;
      this.log(
        `postgres_mode_stale mode=${this.state?.mode ?? "unknown"} last_good_ms_ago=${age ?? "never"}`
      );
    }
  }
}

/** Reads `GET <url>` with a short timeout; null on any failure. */
export function httpStateReader(
  url: string,
  timeoutMs = 500,
  headers: Record<string, string> = {}
): () => Promise<PoolerState | null> {
  return async () => {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const response = await fetch(url, { signal: controller.signal, headers });
      if (!response.ok) {
        return null;
      }
      return parsePoolerState(await response.json());
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  };
}

/**
 * The in-transaction guard: the database's own identity, run as the FIRST
 * statement of every mode-dependent transaction. Only Experiential's database
 * has `helicone.organization`. When it disagrees with the mode the statements
 * were built for, it raises `postgres-mode-mismatch:on_ours=<bool>` and the
 * transaction rolls back before anything else runs.
 */
export function modeGuardSql(mode: PostgresMode): string {
  const expected = mode === "experiential" ? "true" : "false";
  return (
    "SELECT CASE WHEN (pg_catalog.to_regclass('helicone.organization') IS NOT NULL) = " +
    expected +
    " THEN true ELSE ('postgres-mode-mismatch:on_ours=' || (pg_catalog.to_regclass('helicone.organization') IS NOT NULL)::text)::boolean END AS postgres_mode_guard"
  );
}

export function isModeMismatchError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("postgres-mode-mismatch:");
}

/**
 * A failure that happened before the server ran the statement: PgBouncer
 * refusing the client while its server login is failing (it caches the error,
 * e.g. "pause mode", for server_login_retry), or Postgres not accepting
 * connections yet. Nothing executed, so the statement can be sent again once
 * the pooler serves.
 */
export function isPoolerLoginFailure(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  const text =
    error instanceof Error
      ? error.message
      : String((error as { message?: unknown } | null)?.message ?? error);
  return (
    code === "57P03" ||
    text.includes("server login has been failing") ||
    text.includes("cached error: pause mode")
  );
}
