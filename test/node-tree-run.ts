// Test only: runs a program that starts programs of its own (deploy/cpanel/test-cpanel.sh) with a
// budget, and makes sure nothing of it outlives the run. Used by test/node-cpanel-script.test.ts and
// checked by test/node-harness-run.test.ts.
//
// Why: on Windows, spawnSync's `timeout` ends the program it started alone. The Bash file's tests,
// started in the background, ran on to their end, slowing every run after them, and left their
// temporary folders behind. Here the whole tree is ended at the budget, at the end of the test file
// (stopAll, from an afterAll) and at the end of this process (exit, Ctrl-C or a stop signal); after
// a run that ended by itself, its process group is ended too where there is one (not on Windows,
// below). Each run gets a temporary folder of its own (TMPDIR), removed whatever happens. A process
// ended from outside without warning (TerminateProcess, SIGKILL) runs no code at all, and that one
// case is not covered.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type TreeRun = { status: number | null; output: string; timedOut: boolean; seconds: number; tempDir: string };

/** How long a run's output may still come in after its tree was ended at the budget. */
const GRACE_MS = 5_000;
/** How long taskkill may take; a taskkill that hangs must not hold the test worker. */
const TASKKILL_MS = 30_000;

const live = new Map<ChildProcess, string>();

/**
 * Ends a child and everything it started. Synchronous, so it can run in an exit handler.
 *
 * Elsewhere than Windows the child leads a process group of its own (spawned detached), and the
 * whole group is ended, even after the child itself has ended: what it left running in the group is
 * ended with it, and a group that is gone makes the call fail, which is fine.
 *
 * On Windows, `taskkill /T` finds the tree by each process's parent id, so it needs the child still
 * running: a process whose parent ended before this call (orphaned before the run ended) cannot be
 * found by it, and once the child has ended there is nothing to ask for.
 */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined) return;
  if (process.platform === "win32") {
    if (child.exitCode !== null || child.signalCode !== null) return;
    spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: TASKKILL_MS });
    return;
  }
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch {
    // The group is gone already.
  }
}

function forget(child: ChildProcess): void {
  const dir = live.get(child);
  live.delete(child);
  if (dir !== undefined) rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

/** Ends every run still going and removes its folder. For an afterAll, and for this process's end. */
export function stopAll(): void {
  for (const child of [...live.keys()]) {
    killTree(child);
    forget(child);
  }
}

let hooked = false;
function hookProcessEnd(): void {
  if (hooked) return;
  hooked = true;
  process.once("exit", stopAll);
  for (const signal of ["SIGINT", "SIGTERM"] as const) {
    process.once(signal, () => {
      stopAll();
      process.kill(process.pid, signal);
    });
  }
}

/**
 * Runs `command args` in `cwd` for at most `budgetMs`, with TMPDIR set to a new folder of its own.
 * Gives the output (stdout and stderr), the exit code, whether the budget ran out, and the folder,
 * which is removed by the time this returns. A run that went past its budget is answered within
 * GRACE_MS of it, with the output collected by then, even if something still held its output open.
 */
export async function runTree(command: string, args: readonly string[], opts: { cwd: string; budgetMs: number; env?: NodeJS.ProcessEnv }): Promise<TreeRun> {
  hookProcessEnd();
  const started = Date.now();
  const tempDir = mkdtempSync(join(tmpdir(), "dp-tree-run-"));
  const child = spawn(command, [...args], {
    cwd: opts.cwd,
    env: { ...process.env, ...opts.env, TMPDIR: tempDir.replace(/\\/g, "/") },
    windowsHide: true,
    detached: process.platform !== "win32",
  });
  live.set(child, tempDir);
  let output = "";
  child.stdout?.setEncoding("utf8").on("data", (d: string) => (output += d));
  child.stderr?.setEncoding("utf8").on("data", (d: string) => (output += d));
  let timedOut = false;
  let grace: ReturnType<typeof setTimeout> | null = null;
  let budget: ReturnType<typeof setTimeout> | null = null;
  try {
    const status = await new Promise<number | null>((done) => {
      child.on("error", (err) => {
        output += `\n(could not run ${command}: ${err.message})`;
        done(null);
      });
      child.on("close", (code) => done(code));
      budget = setTimeout(() => {
        timedOut = true;
        killTree(child);
        // The output may stay open (a process the kill could not reach): stop waiting for it.
        grace = setTimeout(() => {
          child.stdout?.destroy();
          child.stderr?.destroy();
          done(child.exitCode);
        }, GRACE_MS);
      }, opts.budgetMs);
    });
    return { status, output, timedOut, seconds: Math.round((Date.now() - started) / 1000), tempDir };
  } finally {
    if (budget !== null) clearTimeout(budget);
    if (grace !== null) clearTimeout(grace);
    // A run that ended by itself: what it left running in its process group goes too (not on Windows; see killTree).
    killTree(child);
    forget(child);
  }
}
