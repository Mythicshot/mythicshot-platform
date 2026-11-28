// Test only: runs a program that starts programs of its own (deploy/cpanel/test-cpanel.sh) with a
// budget, and makes sure nothing of it outlives the run. Used by test/node-cpanel-script.test.ts and
// checked by test/node-harness-run.test.ts.
//
// Why: on Windows, spawnSync's `timeout` ends the program it started alone. The Bash file's tests,
// started in the background, ran on to their end, slowing every run after them, and left their
// temporary folders behind. Here the whole tree is ended, on every way out: the budget, the end of
// the run, the end of the test file (stopAll, from an afterAll), and the end of this process
// (exit, Ctrl-C or a stop signal). Each run gets a temporary folder of its own (TMPDIR), removed
// whatever happens; a process ended from outside without warning (TerminateProcess, SIGKILL)
// runs no code at all, and that one case is not covered.
import { spawn, spawnSync, type ChildProcess } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export type TreeRun = { status: number | null; output: string; timedOut: boolean; seconds: number; tempDir: string };

const live = new Map<ChildProcess, string>();

/** Ends a child and everything it started. Synchronous, so it can run in an exit handler. */
export function killTree(child: ChildProcess): void {
  if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === "win32") spawnSync("taskkill", ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true });
  else {
    try {
      process.kill(-child.pid, "SIGKILL");
    } catch {
      // Already gone.
    }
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
 * which is removed by the time this returns.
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
  const timer = setTimeout(() => {
    timedOut = true;
    killTree(child);
  }, opts.budgetMs);
  try {
    const status = await new Promise<number | null>((done) => {
      child.on("error", (err) => {
        output += `\n(could not run ${command}: ${err.message})`;
        done(null);
      });
      child.on("close", (code) => done(code));
    });
    return { status, output, timedOut, seconds: Math.round((Date.now() - started) / 1000), tempDir };
  } finally {
    clearTimeout(timer);
    // Whatever ended the run: nothing it started may stay behind (a program that leaves its
    // stdout open would have kept 'close' from coming, so this only meets what ignored that).
    killTree(child);
    forget(child);
  }
}
