// test/run-folder.ts, the one temporary folder of a test run: a run leaves nothing behind in the
// temporary folder it was started with, and the sweep at the start of a run removes only run
// folders of earlier runs that are old enough. Every folder here is under a parent of this test's
// own, never the system's temporary folder itself.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { REAL_TMP_SETTING, RUN_NAME, RUN_PREFIX, STALE_AFTER_MS, stamp, stampTime, sweepStaleRuns } from "./run-folder.ts";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

function ownParent(): string {
  const d = mkdtempSync(join(tmpdir(), "dp-runs-"));
  made.push(d);
  return d;
}

/** Runs vitest with the probe's config and TEMP, TMP and TMPDIR set to `parent`. */
function runProbe(parent: string): Promise<{ code: number | null; output: string }> {
  const env: NodeJS.ProcessEnv = {};
  // This test's own worker settings must not reach the run inside.
  for (const [k, v] of Object.entries(process.env)) if (!/^VITEST|^TEST$/i.test(k)) env[k] = v;
  Object.assign(env, { TEMP: parent, TMP: parent, TMPDIR: parent, DP_PROBE_PARENT: parent });
  const child = spawn(process.execPath, [join(ROOT, "node_modules/vitest/vitest.mjs"), "run", "-c", "test/fixtures/run-folder/vitest.config.ts"], { cwd: ROOT, env, windowsHide: true });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (d: string) => (output += d));
  child.stderr.setEncoding("utf8").on("data", (d: string) => (output += d));
  return new Promise((done) => {
    child.on("error", (err) => done({ code: null, output: output + err.message }));
    child.on("close", (code) => done({ code, output }));
  });
}

describe("the run folder", () => {
  it("is where this run's temporary files go: a run folder directly in the system's temporary folder", () => {
    const here = tmpdir();
    expect(basename(here)).toMatch(RUN_NAME);
    expect(dirname(here)).toBe(process.env[REAL_TMP_SETTING]);
    expect(process.env.TMPDIR?.replace(/\\/g, "/")).toBe(here.replace(/\\/g, "/"));
  });

  it("the three configs all use it", () => {
    for (const config of ["vitest.node.config.ts", "vitest.cloudflare.config.ts", "vitest.safety.config.ts"]) {
      expect(readFileSync(join(ROOT, config), "utf8"), config).toContain('globalSetup: ["./test/run-folder.ts"]');
    }
  });

  it("a run in forked workers and threads that leaves files, an open database and its children's folders behind leaves nothing in its temporary folder", async () => {
    const parent = ownParent();
    const r = await runProbe(parent);
    expect(r.code, r.output).toBe(0);
    expect(r.output).toMatch(/2 passed/);
    expect(readdirSync(parent)).toEqual([]);
  }, 180_000);
});

describe("the sweep at the start of a run", () => {
  it("removes only run folders more than 6 hours old, and follows no link", () => {
    const parent = ownParent();
    const now = Date.now();
    const old = now - STALE_AFTER_MS - 60_000;
    const folder = (name: string, at: number) => {
      const d = join(parent, name);
      mkdirSync(join(d, "inside"), { recursive: true });
      writeFileSync(join(d, "inside", "f"), "x");
      utimesSync(join(d, "inside"), at / 1000, at / 1000);
      utimesSync(d, at / 1000, at / 1000);
      return d;
    };
    const stale = `${RUN_PREFIX}${stamp(old)}-1234`;
    folder(stale, old);
    // Named as old, but changed just now: a run still going on.
    const busy = `${RUN_PREFIX}${stamp(old)}-1235`;
    folder(busy, now);
    const fresh = `${RUN_PREFIX}${stamp(now)}-1236`;
    folder(fresh, now);
    const unrelated = "something-else";
    folder(unrelated, old);
    const similar = [`demo-platform-runner-${stamp(old)}-1`, `demo-platform-run-${stamp(old)}`, `demo-platform-run-${stamp(old)}-12x`, `xdemo-platform-run-${stamp(old)}-1`];
    for (const s of similar) folder(s, old);
    // A link named as an old run folder, to a folder outside: neither it nor what it points to goes.
    const outside = ownParent();
    writeFileSync(join(outside, "keep"), "x");
    const link = `${RUN_PREFIX}${stamp(old)}-1237`;
    symlinkSync(outside, join(parent, link), "junction");
    // A run folder deeper down is not directly in the folder swept.
    const deeper = join(parent, unrelated, `${RUN_PREFIX}${stamp(old)}-1238`);
    mkdirSync(deeper);
    utimesSync(deeper, old / 1000, old / 1000);

    expect(sweepStaleRuns(parent, now)).toEqual([stale]);
    expect(readdirSync(parent).sort()).toEqual([busy, fresh, unrelated, ...similar, link].sort());
    expect(existsSync(join(outside, "keep"))).toBe(true);
    expect(existsSync(deeper)).toBe(true);
  });

  it("reads the time in a run folder's name, and nothing from another name", () => {
    expect(stampTime(`${RUN_PREFIX}20261129143005-42`)).toBe(Date.UTC(2026, 10, 29, 14, 30, 5));
    expect(stampTime(`${RUN_PREFIX}2026112914300-42`)).toBeNull();
    expect(stampTime(`demo-platform-test-20261129143005-42`)).toBeNull();
    expect(sweepStaleRuns(join(ownParent(), "missing"))).toEqual([]);
  });
});
