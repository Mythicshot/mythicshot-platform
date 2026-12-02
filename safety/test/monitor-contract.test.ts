// The contract between the safety copy and the app's monitor (src/monitor-checks.ts): the status
// file the Worker REALLY writes, in every outcome, read by the monitor's reader and judged by its
// two checks. The statuses come from the Worker's own code: whole runs through runSafetyCopy on
// the three local buckets, and statusOf (the builder writeStatus uses) for the outcomes a run is
// hard to bring about. A real shape the reader refused would be a bug in the reader.
import { beforeEach, describe, expect, it } from "vitest";
import { STATE_KEY, STATUS_KEY, installMarkerKey, statusOf, type Buckets, type RunState, type SideState, type SideTest, type StatusInput, type TestStep } from "../run.ts";
import { fresh, putFile, runCounted, runOnce, runToEnd, utcDate, DAY } from "./harness.ts";
import { parseSafetyStatus, restoreTestCheck, safetyCopyCheck, STATUS_KEY as APP_STATUS_KEY } from "../../src/monitor-checks.ts";
import { Notes, type CheckContext, type Report } from "../../src/monitor.ts";
import type { Deps, FileStore } from "../../src/ports.ts";

const HOUR = 3_600_000;
const base = Date.parse(`${utcDate(Date.now() + DAY)}T00:05:00Z`);
const day0 = utcDate(base);
const ON = { selfTest: true } as const;

/** What the monitor's two checks say of these bytes at `now`, as a site that has seen the safety copy healthy for a day. */
async function judge(bytes: Uint8Array, now: number): Promise<{ copy: Report; restore: Report }> {
  const store: FileStore = {
    put: async () => {},
    delete: async () => {},
    get: async (key) => (key === APP_STATUS_KEY ? { body: new Response(bytes).body!, size: bytes.byteLength, contentType: "application/json", cacheControl: null } : null),
  };
  const notes = new Notes([
    { key: "safety:seen", value: "1", at: now - 2 * DAY },
    { key: "safety:read", value: "1", at: now - HOUR },
    { key: "safety:healthy", value: "1", at: now - 2 * DAY },
  ]);
  const ctx: CheckContext = { deps: { drafts: store } as unknown as Deps, now, notes, store: "r2", jobs: new Map(), monitorIntervalMs: HOUR, mailOn: true, billing: false, cache: new Map() };
  return { copy: await safetyCopyCheck.run(ctx), restore: await restoreTestCheck.run(ctx) };
}

const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));

describe("whole runs of the Worker: the status file it writes is one the monitor reads", () => {
  let b: Buckets;
  beforeEach(async () => {
    b = await fresh();
  });
  const written = async () => {
    const o = await b.livePrivate.get(STATUS_KEY);
    expect(o, "a status file").not.toBeNull();
    expect(o!.httpMetadata?.contentType).toBe("application/json");
    return new Uint8Array(await o!.arrayBuffer());
  };

  it("a normal run, the self-test through planted, copied, restore-requested and passed: every file read, the end judged ok", async () => {
    await putFile(b.livePrivate, "d/a", "a");
    await putFile(b.livePublic, "p/b", "b");
    const steps = new Set<string>();
    for (let h = 0; h < 8; h++) {
      await runOnce(b, { now: () => base + h * HOUR, settings: ON });
      const bytes = await written();
      const s = parseSafetyStatus(bytes, base + h * HOUR);
      expect(s, `hour ${h}: ${new TextDecoder().decode(bytes)}`).not.toBeNull();
      for (const side of ["private", "public"] as const) if (s!.tests[side] !== null) steps.add(s!.tests[side]!.step);
    }
    // At least one step on the way, then the pass.
    expect(steps.size).toBeGreaterThan(1);
    expect(steps.has("passed")).toBe(true);
    const r = await judge(await written(), base + 7 * HOUR);
    expect(r.copy.result).toBe("ok");
    expect(r.restore).toEqual({ result: "ok", text: expect.stringMatching(/^the last restore test passed on /) });
  });

  it("an error: the run that could not read its lease writes 'error' with null copies and tests; the monitor fails it with its line", async () => {
    const r = await runCounted(b, {
      now: () => base,
      settings: ON,
      hooks: {
        before: (x, m, k) => {
          if (x === "copy" && m === "get" && k === STATE_KEY) throw new Error("internal error");
        },
      },
    });
    expect(r.outcome).toBe("error");
    const bytes = await written();
    const s = parseSafetyStatus(bytes, base);
    expect(s?.run.copies).toEqual({ private: null, public: null });
    expect(s?.tests).toEqual({ private: null, public: null });
    expect((await judge(bytes, base)).copy).toMatchObject({ result: "failed", text: "The copy program's last run ended with an error." });
  });

  it("misconfigured with the private marker proven, its count of bad runs growing: read every time, one line throughout", async () => {
    await runOnce(b, { now: () => base, settings: ON });
    await b.livePublic.delete(installMarkerKey("public"));
    const counts: number[] = [];
    for (let i = 1; i <= 4; i++) {
      const r = await runCounted(b, { now: () => base + i * HOUR, settings: ON });
      expect(r.outcome).toBe("misconfigured");
      const bytes = await written();
      const s = parseSafetyStatus(bytes, base + i * HOUR);
      expect(s, new TextDecoder().decode(bytes)).not.toBeNull();
      counts.push(s!.run.failedRunsInARow);
      expect((await judge(bytes, base + i * HOUR)).copy).toMatchObject({ result: "failed", text: "The copy program is refusing to run because one of its storage settings does not match its setup." });
    }
    expect(counts).toEqual([...counts].sort((x, y) => x - y));
    expect(counts[3]).toBeGreaterThan(counts[0]);
  });

  it("a held side, in a misconfigured run too: held and among the suspicions; the monitor says the hold as a warning, with its unaccounted files", async () => {
    for (let i = 0; i < 30; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `b${i}`);
    await runToEnd(b, { now: () => base - DAY });
    for (let i = 0; i < 15; i++) await b.livePrivate.delete(`d/${String(i).padStart(2, "0")}`);
    await runToEnd(b, { now: () => base - DAY + HOUR });
    const ran = parseSafetyStatus(await written(), base - DAY + HOUR);
    expect(ran?.run.held).toEqual(["private"]);
    expect(ran?.run.suspicious).toContainEqual({ side: "private", why: "held" });
    expect(ran?.run.holds?.private?.files).toBe(15);
    expect(ran?.run.missing?.private.unaccounted).toBe(15);
    await b.livePublic.delete(installMarkerKey("public"));
    await runCounted(b, { now: () => base, settings: ON });
    const bytes = await written();
    expect(parseSafetyStatus(bytes, base)?.run).toMatchObject({ outcome: "misconfigured", held: ["private"] });
    // Misconfigured comes first in the monitor's rules.
    expect((await judge(bytes, base)).copy.text).toBe("The copy program is refusing to run because one of its storage settings does not match its setup.");
    // The same hold in a run that ran.
    const held = (await judge(enc(statusOf({ outcome: "ran", at: base, finished: true, failed: 0, held: ["private"], suspicious: [{ side: "private", why: "held", since: day0, candidates: 15, allowance: 10, cap: 10, total: 30, counted: 15 }], state: null, failedRunsInARow: 0, holds: { private: { since: new Date(base).toISOString(), files: 15 }, public: null }, retentionDays: 30 })), base)).copy;
    // No longer a failure, so no mail (the owner's decision of 2026-12-01): a warning.
    expect(held).toEqual({ result: "warning", text: "The copy program is holding back the private side (15 files went missing with no deletion receipt). Its copies are kept and nothing there expires until it is released by hand (runbook: When a side is held)." });
  });
});

/** A side's state as the Worker keeps it, with `total` copies (null before its first finished pass). */
function sideState(total: number | null): SideState {
  return { total, seen: 0, seenOld: 0, markersTotal: null, markersSeen: 0, expiredThisPass: 0, day: day0, markedToday: 0, expiredToday: 0, sideWritten: true };
}
/** A side's self-test as the Worker keeps it: none, or at `step` with `error`. */
function sideTest(step: TestStep | null, error: string | null = null, lastPassedDay: string | null = null): SideTest {
  return {
    rec: step === null ? null : { day: day0, step, startedAt: base, at: base + HOUR, nonce: "n", sha256: "0".repeat(64), written: true, error, lastError: null },
    lastPassedDay: step === "passed" ? day0 : lastPassedDay,
    tidy: [],
    cleanedDay: day0,
  };
}
function state(priv: SideTest, pub: SideTest, totals: [number | null, number | null] = [120, 45]): RunState {
  return { v: 4, holder: null, expiresAt: 0, side: "private", after: "", sides: { private: sideState(totals[0]), public: sideState(totals[1]) }, restoreTries: {}, selfTest: { private: priv, public: pub } };
}
function input(o: Partial<StatusInput>): StatusInput {
  return { outcome: "ran", at: base + 2 * HOUR, finished: true, failed: 0, held: [], suspicious: [], state: state(sideTest("passed"), sideTest("passed")), failedRunsInARow: 0, retentionDays: 30, ...o };
}
const NOW = base + 2 * HOUR;

describe("the Worker's status builder in every outcome, read and judged by the monitor", () => {
  it("each outcome of a run", async () => {
    const cases: [string, Partial<StatusInput>, Report][] = [
      ["normal", {}, { result: "ok", text: expect.stringMatching(/^the copy program reported at /) as unknown as string }],
      ["copies null", { state: state(sideTest("passed"), sideTest("passed"), [null, null]) }, { result: "ok", text: expect.stringMatching(/^the copy program reported at /) as unknown as string }],
      ["no state", { state: null }, { result: "ok", text: expect.stringMatching(/^the copy program reported at /) as unknown as string }],
      ["misconfigured", { outcome: "misconfigured", finished: false }, { result: "failed", text: "The copy program is refusing to run because one of its storage settings does not match its setup.", key: "misconfigured" }],
      ["error", { outcome: "error", finished: false }, { result: "failed", text: "The copy program's last run ended with an error.", key: "error" }],
      ["held both", { held: ["private", "public"], suspicious: [{ side: "private", why: "held", since: day0, candidates: 1, allowance: 1, cap: 1, total: 1, counted: 1 }, { side: "public", why: "held", since: day0, candidates: 1, allowance: 1, cap: 1, total: 1, counted: 1 }] }, { result: "warning", text: "The copy program is holding back the private side and the public side. Its copies are kept and nothing there expires until it is released by hand (runbook: When a side is held)." }],
      ["held with files", { held: ["public"], holds: { private: null, public: { since: day0, files: 1 } } }, { result: "warning", text: "The copy program is holding back the public side (1 file went missing with no deletion receipt). Its copies are kept and nothing there expires until it is released by hand (runbook: When a side is held)." }],
      ["suspicious", { suspicious: [{ why: "fresh-state" }, { side: "public", why: "empty-live-listing" }, { side: "private", why: "side-object-missing" }] }, { result: "failed", text: "The copy program found something suspicious and is waiting for a look: its saved position was lost; public side: an empty listing where files were expected; private side: its record for a side is missing." }],
      ["bad runs below 3", { failed: 2, failedRunsInARow: 2 }, { result: "ok", text: expect.stringMatching(/^the copy program reported at /) as unknown as string }],
      ["bad runs at 3", { failed: 1, failedRunsInARow: 3 }, { result: "failed", text: "The copy program's last 3 runs failed." }],
    ];
    for (const [name, o, want] of cases) {
      const bytes = enc(statusOf(input(o)));
      expect(parseSafetyStatus(bytes, NOW), name).not.toBeNull();
      expect((await judge(bytes, NOW)).copy, name).toMatchObject(want);
    }
  });

  it("misconfigured runs, the count of bad runs growing: the same line every time", async () => {
    for (let n = 1; n <= 6; n++) {
      const bytes = enc(statusOf(input({ outcome: "misconfigured", finished: false, failedRunsInARow: n, state: null })));
      expect((await judge(bytes, NOW)).copy.text, `run ${n}`).toBe("The copy program is refusing to run because one of its storage settings does not match its setup.");
    }
  });

  it("each step of the self-test, and none: no failure; the last pass named when there is one", async () => {
    for (const step of [null, "planted", "copied", "restore-requested"] as const) {
      for (const last of [null, utcDate(base - DAY)]) {
        const bytes = enc(statusOf(input({ state: state(sideTest(step, null, last), sideTest(step, null, last)) })));
        const r = await judge(bytes, NOW);
        expect(parseSafetyStatus(bytes, NOW)?.tests.private?.step ?? null, `${step}`).toBe(step);
        // No pass at all yet, a day after healthy: said as no pass, not as a failed test.
        if (last === null || step === null) expect(r.restore, `${step} never`).toEqual({ result: "failed", text: "No restore test has passed yet.", key: "no-pass-private,no-pass-public" });
        else expect(r.restore, `${step} ${last}`).toEqual({ result: "ok", text: `the last restore test passed on ${new Date(Date.parse(`${last}T00:00:00Z`)).getUTCDate()} ${["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][new Date(Date.parse(`${last}T00:00:00Z`)).getUTCMonth()]} ${last.slice(0, 4)}` });
      }
    }
  });

  it("a failed test with each of the Worker's fixed reasons: mail 1, with the reason as what happened", async () => {
    const reasons = [
      "not finished before its UTC day ended",
      "not passed within 6 hours, at step copied: could not read the copy back",
      "not passed within 6 hours, at step planted: could not write the test file",
      "not passed within 6 hours, at step restore-requested: could not check the restore",
      "not passed within 6 hours, at step copied: could not delete the live test file",
      "not passed within 6 hours, at step copied: could not remove an old restore answer",
      "not passed within 6 hours, at step copied: could not ask for the restore",
      "a file the test did not write is in its place",
      "a copy of the day's test file was already there: an earlier record was lost",
      "the copy of the test file is gone",
      "the copy differs from the test file",
      "the restore was answered not-in-copy",
      "the restore was answered skipped",
      "the restore was answered failed",
      "the restore's answer is not understood",
      "the restored test file is not in the live bucket",
      "the restored test file differs",
    ];
    for (const reason of reasons) {
      const bytes = enc(statusOf(input({ state: state(sideTest("passed"), sideTest("failed", reason, utcDate(base - DAY))) })));
      const s = parseSafetyStatus(bytes, NOW);
      expect(s?.tests.public?.error, reason).toBe(reason);
      const r = await judge(bytes, NOW);
      expect(r.restore.result, reason).toBe("failed");
      expect(r.restore.key, reason).toBe("failed-public");
      expect(r.restore.mail?.subject).toBe("Mythicshot safety copy: restore test FAILED");
      // Every one of the Worker's reasons is known: said in the monitor's fixed words, with its step (none for the day's end).
      const step =
        reason === "not finished before its UTC day ended"
          ? "not known"
          : reason.includes("at step planted") || reason.startsWith("a file the test")
            ? "after planting the test file"
            : reason.includes("at step copied") || (reason.includes("copy") && !reason.includes("restor"))
              ? "after copying it"
              : "while bringing it back";
      expect(r.restore.mail?.text, reason).toContain(`Side: public\nStep: ${step}\nWhat happened: ${reason}\nLast test that passed: `);
    }
    // Both sides failed: one mail naming both.
    const both = await judge(enc(statusOf(input({ state: state(sideTest("failed", "the copy differs from the test file"), sideTest("failed", "the restored test file differs")) }))), NOW);
    expect(both.restore.key).toBe("failed-private,failed-public");
    expect(both.restore.mail?.text.match(/^Side: /gm)).toHaveLength(2);
  });
});
