// Test only: one temporary folder per test run, removed when the run ends (vitest globalSetup of
// all three configs: vitest.node.config.ts, vitest.cloudflare.config.ts, vitest.safety.config.ts).
//
// Why: the suites make their working folders with mkdtemp(tmpdir()) in some fifty places, and
// the programs and Bash files they start make more. Any of them that was not removed (a test that
// failed before its clean-up, a file Windows still held, a run that was stopped) stayed in the
// system's temporary folder for good, and over many runs that filled a drive. Here the run gets
// one folder, demo-platform-run-<time>-<pid>, directly in the system's temporary folder; TEMP, TMP
// and TMPDIR of the main process point at it before any test starts, so os.tmpdir() of the main
// process, of every test worker (forks and threads take their environment from the main process
// when they start) and of every program a test starts with that environment answers that folder,
// as does the local Workers runtime's own scratch folder (made in the main process). At the end of
// the run the folder is removed, whatever is in it. A run that was killed and never got to its end
// leaves its folder; the next run removes such folders once they are 6 hours old (sweepStaleRuns).
//
// Production code is untouched: scripts/ and src/ still call os.tmpdir(), which outside a test
// run answers the system's folder as before.
import { lstatSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

/** Every run folder's name starts with this, and the sweep removes nothing else. */
export const RUN_PREFIX = "demo-platform-run-";
/** A run folder's whole name: the prefix, the start time (UTC, yyyymmddhhmmss) and the process id. */
export const RUN_NAME = /^demo-platform-run-(\d{14})-(\d+)$/;
/** How old a run folder must be before another run removes it: a run may well be going on that long. */
export const STALE_AFTER_MS = 6 * 60 * 60 * 1000;
/** A name more than this far in the future is taken for a clock that was wrong, so as old. */
export const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;
/** The system's temporary folder as it was before the run changed TEMP, TMP and TMPDIR (set by setup). */
export const REAL_TMP_SETTING = "DP_TEST_REAL_TMPDIR";

const VARS = ["TEMP", "TMP", "TMPDIR"] as const;

/** yyyymmddhhmmss in UTC. */
export function stamp(ms: number): string {
  return new Date(ms).toISOString().replace(/[-:T]/g, "").slice(0, 14);
}

/** The time in a run folder's name, in ms, or null for a name that is not a run folder's. */
export function stampTime(name: string): number | null {
  const m = RUN_NAME.exec(name);
  if (m === null) return null;
  const s = m[1]!;
  const t = Date.UTC(+s.slice(0, 4), +s.slice(4, 6) - 1, +s.slice(6, 8), +s.slice(8, 10), +s.slice(10, 12), +s.slice(12, 14));
  return Number.isFinite(t) ? t : null;
}

/** Removes a folder and everything in it, a few times over: Windows can hold a SQLite file open a moment after it was closed. */
export function removeFolder(dir: string): boolean {
  for (let i = 0; i < 5; i++) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
      return true;
    } catch {
      const until = Date.now() + 500 * (i + 1);
      while (Date.now() < until) {
        // Wait without timers: this also runs from an exit handler.
      }
    }
  }
  return false;
}

/** True while the process of that id runs (or runs as someone this process may not signal). */
export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** The pid in a run folder's name, or null. */
function namePid(name: string): number | null {
  const m = RUN_NAME.exec(name);
  return m === null ? null : Number(m[2]);
}

/** The folder a run folder goes in: absolute, so a relative or empty TEMP cannot tie it to the working directory. */
export function resolveParent(parent: string): string {
  return resolve(parent === "" ? tmpdir() : parent);
}

/**
 * Removes the run folders of earlier runs that never ended (killed, crashed) from `parent`, and
 * gives the names removed. Only entries directly in `parent`, named exactly as a run folder is
 * (RUN_NAME), that are real folders (never a link or junction, which is not followed and is left
 * alone), whose process (the pid in the name) no longer runs, and only when both the time in the
 * name and the folder's last change are more than `maxAgeMs` ago, so a run still going on keeps
 * its folder. A time in the name more than a day ahead counts as old. rmSync does not follow
 * links inside: a junction or link in the folder is removed, never what it points to.
 */
export function sweepStaleRuns(parent: string, now = Date.now(), maxAgeMs = STALE_AFTER_MS): string[] {
  const removed: string[] = [];
  let names: string[];
  try {
    names = readdirSync(parent);
  } catch {
    return removed;
  }
  for (const name of names) {
    const t = stampTime(name);
    if (t === null) continue;
    if (t <= now + FUTURE_SLACK_MS && now - t <= maxAgeMs) continue;
    const pid = namePid(name);
    if (pid === null || processAlive(pid)) continue;
    const path = join(parent, name);
    try {
      const st = lstatSync(path);
      if (!st.isDirectory() || st.isSymbolicLink()) continue;
      if (now - st.mtimeMs <= maxAgeMs) continue;
    } catch {
      continue;
    }
    if (removeFolder(path)) removed.push(name);
  }
  return removed;
}

type RunState = { dir: string; saved: Record<string, string | undefined>; users: number; onExit: () => void };

// Each project of a config loads this file and runs its setup (the root project too), possibly as
// separate module instances: the run's state lives on the process, so they share one folder and
// the last teardown removes it.
const KEY = Symbol.for("demo-platform.test-run-folder");
const holder = globalThis as unknown as Record<symbol, RunState | undefined>;

/** Makes the run folder in `parent` and points TEMP, TMP and TMPDIR of this process at it. */
export function startRun(parent = tmpdir()): RunState {
  const existing = holder[KEY];
  if (existing !== undefined) {
    existing.users += 1;
    return existing;
  }
  parent = resolveParent(parent);
  sweepStaleRuns(parent);
  // Short on purpose: Windows paths have a length limit, and every test folder goes under this one.
  // One process makes one (see holder), so the time and the pid make the name unique.
  const dir = join(parent, `${RUN_PREFIX}${stamp(Date.now())}-${process.pid}`);
  mkdirSync(dir);
  const saved: Record<string, string | undefined> = { [REAL_TMP_SETTING]: process.env[REAL_TMP_SETTING] };
  for (const v of VARS) saved[v] = process.env[v];
  process.env.TEMP = dir;
  process.env.TMP = dir;
  // Forward slashes: Bash on Windows (Git's) reads it as well as Node does; elsewhere it is the same path.
  process.env.TMPDIR = process.platform === "win32" ? dir.replace(/\\/g, "/") : dir;
  process.env[REAL_TMP_SETTING] = parent;
  // One bounded attempt (about a second at most), so a Ctrl-C is not held up.
  const onExit = () => {
    if (!tryRemove(dir, 3)) console.warn(`The test run's temporary folder could not be removed: ${dir} (the next run removes it once it is 6 hours old).`);
  };
  // A run stopped before its teardown (Ctrl-C, an uncaught error) still removes its folder, and so
  // does a run whose teardown could not remove it (endRun).
  process.once("exit", onExit);
  const state: RunState = { dir, saved, users: 1, onExit };
  holder[KEY] = state;
  return state;
}

/** Undoes startRun once; the last one gives back TEMP, TMP and TMPDIR and removes the folder. */
export function endRun(): void {
  const state = holder[KEY];
  if (state === undefined) return;
  state.users -= 1;
  if (state.users > 0) return;
  holder[KEY] = undefined;
  for (const [k, v] of Object.entries(state.saved)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  // vitest runs this before it closes its pools: the local Workers runtime may still hold its
  // scratch folder. What cannot go now goes when this process ends, after the pools have closed.
  if (tryRemove(state.dir, 0)) process.removeListener("exit", state.onExit);
}

/** One rmSync with `retries` short retries of its own. */
function tryRemove(dir: string, retries: number): boolean {
  try {
    rmSync(dir, { recursive: true, force: true, maxRetries: retries, retryDelay: 100 });
    return true;
  } catch {
    return false;
  }
}

/**
 * The system's temporary folder, not the run's: for the few things a test writes on purpose to
 * outlive the run (the static samples a person opens afterwards). Outside a test run, os.tmpdir().
 */
export function realTmpdir(): string {
  return process.env[REAL_TMP_SETTING] || tmpdir();
}

/** vitest globalSetup. */
export default function setup(): () => void {
  startRun();
  return endRun;
}
