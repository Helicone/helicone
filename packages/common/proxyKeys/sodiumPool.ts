/**
 * Proxy-key hashing and verification with libsodium itself, off the event
 * loop, bounded (Node: jawn and web).
 *
 * Helicone's database computes `pgsodium.crypto_pwhash_str` (libsodium,
 * Argon2id, OPSLIMIT_INTERACTIVE = 2, MEMLIMIT_INTERACTIVE = 64 MiB) and
 * verifies with `crypto_pwhash_str_verify`. Experiential's database has no
 * pgsodium, so jawn and web call the same libsodium functions here, through
 * libsodium-wrappers-sumo (libsodium compiled to WebAssembly): same library,
 * same parameters, same string, about 65 ms per hash.
 *
 * Each libsodium instance keeps a heap that grows to fit one 64 MiB hash and
 * stays there, and a call blocks its thread for the whole hash. So hashes run
 * in a small pool of worker threads, one libsodium each:
 *   size = clamp(min(CPU count, floor(memory headroom / 80 MiB)), 1, 8),
 * overridable by PROXY_KEY_HASH_CONCURRENCY. Calls over the bound wait in
 * arrival order (bounded by PROXY_KEY_HASH_QUEUE_TIMEOUT_MS, default 20 s);
 * none is refused because of hashing.
 */
import { Worker } from "worker_threads";
import { createRequire } from "module";
import * as os from "os";
import * as fs from "fs";

const MIB = 1024 * 1024;
export const PER_THREAD_BYTES = 80 * MIB;
const MAX_THREADS = 8;

// webpack (web's Next.js server) rewrites require.resolve and createRequire into
// module ids; its __non_webpack_require__ is Node's own require.
declare const __non_webpack_require__: NodeRequire | undefined;

/** The libsodium-wrappers-sumo entry as a file path, resolved by Node (not a bundler). */
export function sodiumEntry(): string {
  const resolvers: Array<() => unknown> = [];
  if (typeof __non_webpack_require__ === "function") {
    resolvers.push(() => __non_webpack_require__!.resolve("libsodium-wrappers-sumo"));
  }
  resolvers.push(() => createRequire(`${process.cwd()}/`).resolve("libsodium-wrappers-sumo"));
  if (typeof __filename === "string") {
    resolvers.push(() => createRequire(__filename).resolve("libsodium-wrappers-sumo"));
  }
  for (const resolve of resolvers) {
    try {
      const entry = resolve();
      if (typeof entry === "string") {
        return entry;
      }
    } catch {
      // try the next resolver
    }
  }
  throw new Error("libsodium-wrappers-sumo is not installed (or not resolvable as a file)");
}

// The worker thread: one libsodium; hash or verify one request at a time.
const WORKER_SOURCE = `
const { parentPort, workerData } = require("worker_threads");
const sodium = require(workerData.entry);
sodium.ready.then(() => {
  parentPort.on("message", (job) => {
    try {
      if (job.op === "hash") {
        const text = sodium.crypto_pwhash_str(
          job.password,
          sodium.crypto_pwhash_OPSLIMIT_INTERACTIVE,
          sodium.crypto_pwhash_MEMLIMIT_INTERACTIVE
        );
        parentPort.postMessage({ id: job.id, ok: true, value: text });
      } else {
        let verified = false;
        try {
          verified = sodium.crypto_pwhash_str_verify(job.hash, job.password);
        } catch (e) {
          verified = false;
        }
        parentPort.postMessage({ id: job.id, ok: true, value: verified });
      }
    } catch (e) {
      parentPort.postMessage({ id: job.id, ok: false, error: String(e && e.message || e) });
    }
  });
  parentPort.postMessage({ ready: true });
});
`;

type Job = {
  id: number;
  op: "hash" | "verify";
  password: string;
  hash?: string;
  resolve: (value: string | boolean) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout> | null;
};

/** cgroup memory limit and usage, when the process runs in one. */
function cgroupMemory(): { limit: number; usage: number } | null {
  const read = (path: string) => {
    try {
      return fs.readFileSync(path, "utf8").trim();
    } catch {
      return null;
    }
  };
  const limit = read("/sys/fs/cgroup/memory.max") ?? read("/sys/fs/cgroup/memory/memory.limit_in_bytes");
  const usage = read("/sys/fs/cgroup/memory.current") ?? read("/sys/fs/cgroup/memory/memory.usage_in_bytes");
  if (!limit || !usage || limit === "max") {
    return null;
  }
  const l = Number(limit);
  const u = Number(usage);
  if (!Number.isFinite(l) || !Number.isFinite(u) || l > 1e15) {
    return null;
  }
  return { limit: l, usage: u };
}

/**
 * CPUs this process may use: the cgroup's CPU quota when there is one (a pod's
 * limit; os.cpus() reports the whole node), else the host's.
 */
export function availableCpus(): number {
  const host = typeof os.availableParallelism === "function" ? os.availableParallelism() : os.cpus().length;
  try {
    const [quota, period] = fs.readFileSync("/sys/fs/cgroup/cpu.max", "utf8").trim().split(/\s+/);
    if (quota !== "max" && Number(period) > 0) {
      return Math.max(1, Math.min(host, Math.ceil(Number(quota) / Number(period))));
    }
  } catch {
    // no cgroup v2 CPU limit
  }
  try {
    const quota = Number(fs.readFileSync("/sys/fs/cgroup/cpu/cpu.cfs_quota_us", "utf8"));
    const period = Number(fs.readFileSync("/sys/fs/cgroup/cpu/cpu.cfs_period_us", "utf8"));
    if (quota > 0 && period > 0) {
      return Math.max(1, Math.min(host, Math.ceil(quota / period)));
    }
  } catch {
    // no cgroup v1 CPU limit
  }
  return host;
}

/**
 * min(CPU count, floor(memory headroom / 80 MiB)), clamped to 1..8; an explicit
 * PROXY_KEY_HASH_CONCURRENCY (1..16) wins.
 */
export function poolSize(
  env: NodeJS.ProcessEnv = process.env,
  cpus: number = availableCpus(),
  memory: { limit: number; usage: number } | null = cgroupMemory(),
  freeBytes: number = os.freemem()
): { size: number; reason: string } {
  const configured = Number(env.PROXY_KEY_HASH_CONCURRENCY);
  if (Number.isInteger(configured) && configured >= 1 && configured <= 16) {
    return { size: configured, reason: "PROXY_KEY_HASH_CONCURRENCY" };
  }
  const headroom = memory ? Math.max(0, memory.limit - memory.usage) : freeBytes;
  const byMemory = Math.floor(headroom / PER_THREAD_BYTES);
  const size = Math.max(1, Math.min(cpus, byMemory, MAX_THREADS));
  return {
    size,
    reason: `cpus=${cpus} headroom_mib=${Math.round(headroom / MIB)} (${memory ? "cgroup" : "host"})`,
  };
}

export class SodiumPool {
  private workers: Worker[] = [];
  private idle: Worker[] = [];
  private queue: Job[] = [];
  private inFlight = new Map<number, { job: Job; worker: Worker }>();
  private nextId = 1;
  private started = false;
  readonly size: number;

  constructor(
    size?: number,
    private readonly queueTimeoutMs = Number(process.env.PROXY_KEY_HASH_QUEUE_TIMEOUT_MS ?? 20000),
    private readonly log: (message: string) => void = (m) => console.log(m)
  ) {
    const chosen = size === undefined ? poolSize() : { size, reason: "explicit" };
    this.size = chosen.size;
    this.log(`proxy_key_hash_pool size=${chosen.size} ${chosen.reason}`);
  }

  hash(password: string): Promise<string> {
    return this.submit("hash", password) as Promise<string>;
  }

  verify(password: string, hash: string): Promise<boolean> {
    return this.submit("verify", password, hash) as Promise<boolean>;
  }

  /** Jobs waiting for a thread (for logs and tests). */
  queued(): number {
    return this.queue.length;
  }

  async close(): Promise<void> {
    await Promise.all(this.workers.map((w) => w.terminate()));
    this.workers = [];
    this.idle = [];
    this.started = false;
  }

  private start(): void {
    if (this.started) {
      return;
    }
    const entry = sodiumEntry(); // throws before anything starts
    this.started = true;
    for (let i = 0; i < this.size; i++) {
      const worker = new Worker(WORKER_SOURCE, { eval: true, workerData: { entry } });
      worker.unref();
      worker.on("message", (message: { ready?: boolean; id?: number; ok?: boolean; value?: string | boolean; error?: string }) => {
        if (message.ready) {
          this.idle.push(worker);
          this.dispatch();
          return;
        }
        const running = this.inFlight.get(message.id!);
        if (!running) {
          return;
        }
        this.inFlight.delete(message.id!);
        if (message.ok) {
          running.job.resolve(message.value!);
        } else {
          running.job.reject(new Error(message.error ?? "libsodium failed"));
        }
        this.idle.push(worker);
        this.dispatch();
      });
      worker.on("error", (error) => {
        this.log(`proxy_key_hash_worker_error ${String(error)}`);
        const failure = error instanceof Error ? error : new Error(String(error));
        for (const [id, running] of Array.from(this.inFlight.entries())) {
          if (running.worker === worker) {
            this.inFlight.delete(id);
            running.job.reject(failure);
          }
        }
        this.workers = this.workers.filter((w) => w !== worker);
        this.idle = this.idle.filter((w) => w !== worker);
        if (this.workers.length === 0) {
          // No thread left (e.g. libsodium failed to load): fail what waits now
          // rather than at the queue timeout, and start afresh on the next call.
          this.started = false;
          for (const job of this.queue.splice(0)) {
            if (job.timer) {
              clearTimeout(job.timer);
            }
            job.reject(failure);
          }
        }
      });
      this.workers.push(worker);
    }
  }

  private submit(op: "hash" | "verify", password: string, hash?: string): Promise<string | boolean> {
    try {
      this.start();
    } catch (error) {
      return Promise.reject(error);
    }
    return new Promise((resolve, reject) => {
      const job: Job = { id: this.nextId++, op, password, hash, resolve, reject, timer: null };
      job.timer = setTimeout(() => {
        const index = this.queue.indexOf(job);
        if (index >= 0) {
          this.queue.splice(index, 1);
          reject(new Error(`proxy-key hash queue wait exceeded ${this.queueTimeoutMs} ms`));
        }
      }, this.queueTimeoutMs);
      (job.timer as { unref?: () => void }).unref?.();
      this.queue.push(job);
      this.dispatch();
    });
  }

  private dispatch(): void {
    while (this.idle.length > 0 && this.queue.length > 0) {
      const worker = this.idle.shift()!;
      const job = this.queue.shift()!;
      if (job.timer) {
        clearTimeout(job.timer);
      }
      this.inFlight.set(job.id, { job, worker });
      worker.postMessage({ id: job.id, op: job.op, password: job.password, hash: job.hash });
    }
  }
}

let shared: SodiumPool | null = null;

/** The process's pool (created on first use; its size is logged then). */
export function sodiumPool(): SodiumPool {
  if (shared === null) {
    shared = new SodiumPool();
  }
  return shared;
}
