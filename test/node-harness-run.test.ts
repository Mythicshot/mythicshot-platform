// test/node-tree-run.ts, the helper that runs the cPanel script's Bash file for
// test/node-cpanel-script.test.ts: a run that hangs is ended at its budget with everything it
// started, and its temporary folder is gone. Node only; it starts Bash and a subshell.
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { runTree, stopAll } from "./node-tree-run.ts";

afterAll(stopAll);

/** Git for Windows' Bash, or bash elsewhere; null when there is none. */
const BASH: string | null = (() => {
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  return spawnSync(bash, ["-c", "echo ok"], { encoding: "utf8", windowsHide: true }).stdout?.trim() === "ok" ? bash : null;
})();

/** True while a process of that id runs. */
function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === "EPERM";
  }
}

const slash = (p: string) => p.replace(/\\/g, "/");

describe("the helper that runs the Bash file", () => {
  // With Bash, as the Bash file runs: a subshell started in the background is what outlived
  // spawnSync's timeout. A Node.js child is no test of this on Windows, where Node ends its own
  // children when it ends. The ids written are the system's, as seen from here.
  it.skipIf(BASH === null)("ends a hung Bash and the subshell it started at the budget, says so, and removes the run's folder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "dp-tree-test-"));
    try {
      const pids = slash(join(dir, "pids"));
      const id = (who: string) => (process.platform === "win32" ? `$(cat /proc/${who}/winpid)` : who);
      const script = join(dir, "hang.sh");
      writeFileSync(
        script,
        [
          // $BASHPID is read first: inside $(...) it would be the substitution's own short-lived subshell.
          `( p=$BASHPID; echo "${id("$p")}" >"${pids}.sub.tmp" && mv "${pids}.sub.tmp" "${pids}.sub"; while :; do sleep 1; done ) &`,
          ': >"$TMPDIR/made-here"',
          `me=$$; echo "${id("$me")}" >"${pids}.tmp" && mv "${pids}.tmp" "${pids}"`,
          "echo started",
          "wait",
          "",
        ].join("\n"),
      );
      const run = runTree(BASH!, [slash(script)], { cwd: dir, budgetMs: 20_000 });
      // Both are running before the budget is up: the ids are of live processes, not of ones already gone.
      for (let i = 0; i < 150 && !(existsSync(pids) && existsSync(`${pids}.sub`)); i++) await new Promise((done) => setTimeout(done, 100));
      const shell = Number(readFileSync(pids, "utf8"));
      const sub = Number(readFileSync(`${pids}.sub`, "utf8"));
      expect(shell).toBeGreaterThan(0);
      expect(sub).toBeGreaterThan(0);
      expect(shell).not.toBe(sub);
      expect([alive(shell), alive(sub)]).toEqual([true, true]);
      const r = await run;
      expect(r.timedOut).toBe(true);
      expect(r.output).toContain("started");
      // taskkill returns once the processes are told to end; give them a moment to be gone.
      for (let i = 0; i < 50 && (alive(shell) || alive(sub)); i++) await new Promise((done) => setTimeout(done, 100));
      expect([alive(shell), alive(sub)]).toEqual([false, false]);
      expect(existsSync(r.tempDir)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 120_000);

  it("a run that ends by itself gives its exit code and output, and its folder is gone too", async () => {
    const r = await runTree(process.execPath, ["-e", "require('node:fs').writeFileSync(require('node:path').join(process.env.TMPDIR, 'f'), 'x'); console.log('done'); process.exit(3)"], { cwd: tmpdir(), budgetMs: 30_000 });
    expect([r.status, r.timedOut, r.output.trim()]).toEqual([3, false, "done"]);
    expect(existsSync(r.tempDir)).toBe(false);
  }, 60_000);
});
