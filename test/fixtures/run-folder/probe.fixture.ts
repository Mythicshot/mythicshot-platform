// Run by test/fixtures/run-folder/vitest.config.ts only. Checks that this worker's temporary folder
// is the run folder, then leaves things behind in it on purpose, as a test that fails before its
// clean-up would: a folder, a SQLite database left open, and what a Node child and a Bash child
// (where there is one) make in their own temporary folders, and a junction (a link elsewhere) to a
// folder outside, whose file must survive the removal of the run folder.
import { spawn } from "node:child_process";
import { mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "vitest";
import { RUN_NAME } from "../../run-folder.ts";

const parent = process.env.DP_PROBE_PARENT!;

/** Runs a program to its end and gives its exit code (null when it could not start) and output. */
function run(command: string, args: string[]): Promise<{ status: number | null; stdout: string }> {
  return new Promise((done) => {
    const child = spawn(command, args, { windowsHide: true });
    let stdout = "";
    child.stdout.setEncoding("utf8").on("data", (d: string) => (stdout += d));
    child.on("error", () => done({ status: null, stdout }));
    child.on("close", (status) => done({ status, stdout }));
  });
}

// Generous, as for the other tests that start Bash (test/node-harness-run.test.ts): under the full
// suite's load starting Node and Git's Bash has taken more than the default 5 s.
it("works in the run folder and leaves files there", async () => {
  const here = tmpdir();
  expect(dirname(here)).toBe(parent);
  expect(basename(here)).toMatch(RUN_NAME);
  const dir = mkdtempSync(join(here, "dp-probe-"));
  writeFileSync(join(dir, "left.txt"), "x");
  const db = new DatabaseSync(join(dir, "db.sqlite"));
  db.exec("CREATE TABLE t (a); INSERT INTO t VALUES (1)");
  // Left open: the worker ends with the file held.
  symlinkSync(process.env.DP_PROBE_OUTSIDE!, join(dir, "link-out"), "junction");

  // The Node child and the one Bash child run side by side.
  const bash = process.platform === "win32" ? "C:/Program Files/Git/bin/bash.exe" : "bash";
  const [node, made] = await Promise.all([
    run(process.execPath, ["-e", "const fs=require('node:fs'),os=require('node:os'),p=require('node:path');const d=fs.mkdtempSync(p.join(os.tmpdir(),'dp-probe-child-'));fs.writeFileSync(p.join(d,'f'),'x');console.log(os.tmpdir())"]),
    run(bash, ["-c", 'd="$(mktemp -d "${TMPDIR:-/tmp}/dp-probe-bash.XXXXXX")" && : >"$d/f" && e="$(mktemp -d)" && : >"$e/f" && cygpath -w "$d" 2>/dev/null || echo "$d"']),
  ]);
  expect(node.stdout.trim()).toBe(here);
  if (made.status === 0) {
    const out = made.stdout.trim().replace(/\//g, process.platform === "win32" ? "\\" : "/");
    expect(dirname(out).toLowerCase()).toBe(here.toLowerCase());
  }
}, 60_000);
