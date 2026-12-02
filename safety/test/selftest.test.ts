// The daily self-test of copy and restore, on both sides, and the status file every run writes
// to the private bucket. Both live under r2-check/, which the ordinary walk leaves alone.
import { beforeEach, describe, expect, it } from "vitest";
import {
  LEASE_MS,
  SELF_TEST_CALLS,
  STATE_KEY,
  STATUS_KEY,
  installMarkerKey,
  installMarkerText,
  readSettings,
  runSafetyCopy,
  selfTestKey,
  type Buckets,
  type Side,
  type Summary,
} from "../run.ts";
import { DAY, DEFAULTS, INSTALL_ID, useSelfTest, fresh, holdOf, keysOf, putFile, runCounted, runOnce, runToEnd, stateOf, utcDate, wrapped, type Hooks, type RunOpts } from "./harness.ts";

const HOUR = 3_600_000;
/** Five past midnight UTC, the day after the real one: every object's upload time is before it. */
const base = Date.parse(`${utcDate(Date.now() + DAY)}T00:05:00Z`);
const day0 = utcDate(base);
const ON = { selfTest: true } as const;
const SIDE_LIST = ["private", "public"] as const;

let b: Buckets;
beforeEach(async () => {
  b = await fresh();
});

const live = (side: Side) => (side === "private" ? b.livePrivate : b.livePublic);
const iso = (h: number) => new Date(base + h * HOUR).toISOString();

/** One run with the self-test on, `h` hours after `base`; runOnce fails the test past the budget. */
async function run(h: number, opts: RunOpts = {}): Promise<Summary> {
  return runOnce(b, { ...opts, now: () => base + h * HOUR, settings: { ...ON, ...opts.settings } });
}

async function status(): Promise<Record<string, any> | null> {
  const o = await b.livePrivate.get(STATUS_KEY);
  return o === null ? null : (JSON.parse(await o.text()) as Record<string, any>);
}

async function step(side: Side): Promise<string | undefined> {
  return (await status())?.tests?.[side]?.step;
}

async function sha(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** A hook that throws once, for the first call matching, then lets every call through. */
function failOnce(bucket: string, method: string, keyPrefix: string): Hooks & { fired: () => boolean } {
  let fired = false;
  return {
    fired: () => fired,
    before: (x, m, k) => {
      if (!fired && x === bucket && m === method && k.startsWith(keyPrefix)) {
        fired = true;
        throw new Error("internal error");
      }
    },
  };
}

/** Runs hour after hour from `from` until both sides have passed; answers the hour it happened. */
async function untilPassed(from: number, most = 8, opts: RunOpts = {}): Promise<number> {
  for (let h = from; h < from + most; h++) {
    await run(h, opts);
    if ((await step("private")) === "passed" && (await step("public")) === "passed") return h;
  }
  throw new Error(`not passed: ${JSON.stringify((await status())?.tests)}`);
}

/** As untilPassed, then two more runs, so the clean-up after the pass is done too. */
async function settle(from: number, most = 8): Promise<number> {
  const h = await untilPassed(from, most);
  await run(h + 1);
  await run(h + 2);
  return h + 2;
}

/** The calls one run at hour `h` makes, as `bucket.method key` lines. */
async function callsOf(h: number, settings: Partial<typeof DEFAULTS> = ON): Promise<string[]> {
  const w = wrapped(b);
  const r = await runSafetyCopy(w.buckets, { ...DEFAULTS, ...settings }, () => base + h * HOUR);
  expect(r.outcome).toBe("ran");
  expect(w.calls()).toBeLessThanOrEqual(DEFAULTS.callBudget);
  return w.log.filter((l) => l.includes("safety-test"));
}

async function noLeftovers(day = day0): Promise<void> {
  for (const side of SIDE_LIST) {
    expect(await live(side).head(selfTestKey(day, side)), side).toBeNull();
    expect((await stateOf(b)).selfTest[side].tidy, side).toEqual([]);
  }
  expect(await keysOf(b.copy, "restore/")).toEqual([]);
  expect(await keysOf(b.copy, "restored/")).toEqual([]);
}

describe("the self-test, on both sides", () => {
  it("plants, copies, restores and cleans up with its own ordinary steps, one restore at a time", async () => {
    await putFile(b.livePrivate, "d/customer", "bytes");
    const pk = selfTestKey(day0, "private");
    const qk = selfTestKey(day0, "public");
    expect(pk).toBe(`r2-check/safety-test/${day0}-private.txt`);

    // Run 1: a test file written to each live bucket and copied by the ordinary copy step.
    expect(await callsOf(0)).toEqual([`livePrivate.put ${pk}`, `livePrivate.get ${pk}`, `copy.put private/${pk}`, `livePublic.put ${qk}`, `livePublic.get ${qk}`, `copy.put public/${qk}`]);
    for (const side of SIDE_LIST) {
      const key = selfTestKey(day0, side);
      const text = await (await live(side).get(key))!.text();
      expect(text).toMatch(new RegExp(`^demo-platform safety self-test\\n${day0}\\n[0-9a-f]{32}\\n$`));
      expect(await (await b.copy.get(`${side}/${key}`))!.text()).toBe(text);
      expect((await stateOf(b)).selfTest[side].rec).toMatchObject({ day: day0, step: "copied", sha256: await sha(text), startedAt: base });
      expect(await step(side)).toBe("copied");
    }
    expect((await stateOf(b)).sides.private.total).toBe(1);

    // Run 2: the private copy is read back, its live file deleted (once read and found to be the
    // test's own), any old answer removed and a restore asked for. The public side waits: only
    // one test restore is asked for at a time.
    expect(await callsOf(1)).toEqual([`copy.get private/${pk}`, `livePrivate.get ${pk}`, `livePrivate.delete ${pk}`, `copy.delete restored/private/${pk}`, `copy.put restore/private/${pk}`]);
    expect(await live("private").head(pk)).toBeNull();
    expect(await step("private")).toBe("restore-requested");
    expect(await step("public")).toBe("copied");

    // Run 3: the ordinary restore step answers it, then the test checks the answer and the bytes.
    const r3 = await callsOf(2);
    expect(r3.slice(0, 2)).toEqual([`copy.get private/${pk}`, `livePrivate.head ${pk}`]);
    expect(r3.slice(-2)).toEqual([`copy.get restored/private/${pk}`, `livePrivate.get ${pk}`]);
    expect((await status())!.tests.private).toEqual({ day: day0, step: "passed", at: iso(2), lastPassedDay: day0 });

    // Run 4: the public side goes on, and the private files are removed.
    expect(await callsOf(3)).toEqual([
      `copy.get public/${qk}`,
      `livePublic.get ${qk}`,
      `livePublic.delete ${qk}`,
      `copy.delete restored/public/${qk}`,
      `copy.put restore/public/${qk}`,
      `livePrivate.get ${pk}`,
      `livePrivate.delete ${pk}`,
      `copy.delete restore/private/${pk},restored/private/${pk}`,
    ]);
    // Run 5: the public restore is checked, and the private side's old copies looked for.
    expect((await callsOf(4)).slice(-3)).toEqual([`copy.get restored/public/${qk}`, `livePublic.get ${qk}`, "copy.list private/r2-check/safety-test/"]);
    expect((await status())!.tests.public).toEqual({ day: day0, step: "passed", at: iso(4), lastPassedDay: day0 });
    await run(5);
    await noLeftovers();
    // Each copy stays, under the bucket lock, until it is old enough; the walk never saw one.
    for (const side of SIDE_LIST) expect(await keysOf(b.copy, `${side}/r2-check/`)).toEqual([`${side}/${selfTestKey(day0, side)}`]);
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
    expect(await keysOf(b.copy, "private/d/")).toEqual(["private/d/customer"]);
    // The rest of the day: no call at all for the test.
    expect(await callsOf(6)).toEqual([]);
    expect(await callsOf(20)).toEqual([]);
  });

  it("counts none of its own copies and restores in the run's counts", async () => {
    const runs: Summary[] = [];
    for (let h = 0; h < 6; h++) runs.push(await run(h));
    for (const s of runs) expect(s).toMatchObject({ copied: 0, alreadyThere: 0, restored: 0, skipped: 0, notInCopy: 0, failed: 0, ignored: 0, suspicious: [] });
  });

  it("starts a new test the next day, and keeps the day it last passed", async () => {
    await settle(0);
    await run(24);
    expect((await status())!.tests.private).toMatchObject({ day: utcDate(base + DAY), step: "copied", lastPassedDay: day0 });
    await settle(25);
    expect((await status())!.tests.public.lastPassedDay).toBe(utcDate(base + DAY));
  });
});

describe("a step that cannot complete", () => {
  const cases: [string, string, string, number][] = [
    ["livePrivate", "put", "r2-check/safety-test/", 0],
    ["copy", "put", "private/r2-check/safety-test/", 0],
    ["copy", "get", "private/r2-check/safety-test/", 1],
    ["livePrivate", "delete", "r2-check/safety-test/", 1],
    ["copy", "put", "restore/private/r2-check/", 1],
    ["livePrivate", "put", "r2-check/safety-test/", 2],
    ["copy", "get", "restored/private/r2-check/", 2],
    ["livePrivate", "get", "r2-check/safety-test/", 2],
    ["livePublic", "put", "r2-check/safety-test/", 0],
    ["copy", "put", "restore/public/r2-check/", 3],
  ];
  for (const [bucket, method, prefix, from] of cases) {
    it(`is tried again in the next run: ${bucket}.${method} ${prefix} failing in run ${from + 1}`, async () => {
      for (let h = 0; h < from; h++) await run(h);
      const hook = failOnce(bucket, method, prefix);
      const s = await run(from, { hooks: hook });
      expect(hook.fired()).toBe(true);
      expect(s.failed).toBe(1);
      expect(s.failures[0].key?.startsWith("r2-check/")).toBe(true);
      for (const side of SIDE_LIST) expect(await step(side)).not.toBe("failed");
      expect(await untilPassed(from + 1)).toBeLessThan(6);
      await run(7);
      await run(8);
      await noLeftovers();
    });
  }

  it("a failed clean-up after a pass is tried again, and the pass stands", async () => {
    for (let h = 0; h < 3; h++) await run(h);
    expect(await step("private")).toBe("passed");
    const hook = failOnce("livePrivate", "delete", "r2-check/safety-test/");
    const s = await run(3, { hooks: hook });
    expect(hook.fired()).toBe(true);
    expect(s.failures).toEqual([expect.objectContaining({ step: "self-test-tidy", side: "private", key: selfTestKey(day0, "private") })]);
    expect(await step("private")).toBe("passed");
    expect(await live("private").head(selfTestKey(day0, "private"))).not.toBeNull();
    await run(4);
    await run(5);
    await noLeftovers();
  });
});

describe("a test that does not pass", () => {
  it("is failed 6 hours after it started, with a short reason, and its files are removed", async () => {
    const never: Hooks = {
      before: (x, m, k) => {
        if (x === "copy" && m === "put" && k.startsWith("restore/public/")) throw new Error("internal error");
      },
    };
    for (let h = 0; h < 6; h++) await run(h, { hooks: never });
    expect(await step("public")).toBe("copied");
    expect(await step("private")).toBe("passed");
    const s = await run(6, { hooks: never });
    const t = (await status())!.tests.public;
    expect(t).toEqual({ day: day0, step: "failed", at: iso(6), error: "not passed within 6 hours, at step copied: could not ask for the restore", lastPassedDay: null });
    expect(s.failures).toContainEqual({ step: "self-test", side: "public", key: selfTestKey(day0, "public"), error: t.error });
    // Failed for the rest of the day, its files removed; the next day starts again.
    await run(7);
    await run(8);
    expect(await step("public")).toBe("failed");
    await noLeftovers();
    await settle(24);
  });

  it("a test file that never gets written is failed after 6 hours too", async () => {
    const never: Hooks = {
      before: (x, m, k) => {
        if (x === "livePublic" && m === "put" && k.startsWith("r2-check/safety-test/")) throw new Error("internal error");
      },
    };
    for (let h = 0; h < 6; h++) await run(h, { hooks: never });
    expect(await step("public")).toBe("planted");
    await run(6, { hooks: never });
    expect((await status())!.tests.public).toMatchObject({ step: "failed", error: "not passed within 6 hours, at step planted: could not write the test file" });
  });

  it("a copy that differs from the test file fails it at once", async () => {
    await run(0);
    await b.copy.put(`private/${selfTestKey(day0, "private")}`, "other bytes");
    const s = await run(1);
    expect((await status())!.tests.private).toMatchObject({ step: "failed", error: "the copy differs from the test file" });
    expect(s.failed).toBe(1);
    // The public side does not wait for a failed one.
    expect(await step("public")).toBe("restore-requested");
    await run(2);
    await run(3);
    expect(await step("public")).toBe("passed");
    await run(4);
    await noLeftovers();
  });

  it("a restored file that differs fails it", async () => {
    await run(0);
    await run(1);
    const key = selfTestKey(day0, "private");
    let swapped = false;
    await run(2, {
      hooks: {
        before: async (x, m, k) => {
          if (!swapped && x === "livePrivate" && m === "get" && k === key) {
            swapped = true;
            await b.livePrivate.put(key, "changed after the restore");
          }
        },
      },
    });
    expect((await status())!.tests.private).toMatchObject({ step: "failed", error: "the restored test file differs" });
    for (let h = 3; h < 7; h++) await run(h);
    expect(await step("public")).toBe("passed");
    // The changed file is not the test's own: it keeps its reason, and the file is left alone.
    expect((await status())!.tests.private).toMatchObject({ step: "failed", error: "the restored test file differs" });
    expect(await (await b.livePrivate.get(key))!.text()).toBe("changed after the restore");
    expect(await keysOf(b.copy, "restore/")).toEqual([]);
    expect(await keysOf(b.copy, "restored/")).toEqual([]);
  });

  it("a restore answered other than restored fails it, with the answer", async () => {
    await run(0);
    await run(1);
    // The copy is gone before the restore step runs: the ordinary step answers not-in-copy.
    await b.copy.delete(`private/${selfTestKey(day0, "private")}`);
    await run(2);
    expect((await status())!.tests.private).toMatchObject({ step: "failed", error: "the restore was answered not-in-copy" });
    await run(3);
    expect(await keysOf(b.copy, "restored/private/")).toEqual([]);
  });

  it("a file in the way that the test did not write fails it, and is left alone", async () => {
    const key = selfTestKey(day0, "private");
    await b.livePrivate.put(key, "something else");
    await run(0);
    expect((await status())!.tests.private).toMatchObject({ step: "failed", error: "a file the test did not write is in its place" });
    await run(1);
    expect(await (await b.livePrivate.get(key))!.text()).toBe("something else");
    expect(await keysOf(b.copy, "private/r2-check/")).toEqual([]);
  });
});

describe("a file under the test's name that the test did not write", () => {
  it("is never deleted by the copy's check: the test fails and the file stays, then and later", async () => {
    await run(0);
    const key = selfTestKey(day0, "private");
    await b.livePrivate.put(key, "the app wrote this");
    const s = await run(1);
    expect(s.failures).toContainEqual({ step: "self-test", side: "private", key, error: "a file the test did not write is in its place" });
    expect((await status())!.tests.private).toMatchObject({ step: "failed", error: "a file the test did not write is in its place" });
    expect((await stateOf(b)).selfTest.private.tidy).toEqual([{ day: day0, live: false, sha256: null }]);
    for (let h = 2; h < 30; h++) await run(h);
    expect(await (await b.livePrivate.get(key))!.text()).toBe("the app wrote this");
    expect(await keysOf(b.copy, "restore/private/")).toEqual([]);
  });

  it("is never deleted by the clean-up after a pass: the day's test is failed, and the file stays", async () => {
    for (let h = 0; h < 3; h++) await run(h);
    expect(await step("private")).toBe("passed");
    const key = selfTestKey(day0, "private");
    await b.livePrivate.put(key, "the app wrote this");
    const s = await run(3);
    expect(s.failures).toContainEqual({ step: "self-test", side: "private", key, error: "a file the test did not write is in its place" });
    expect((await status())!.tests.private).toMatchObject({ step: "failed", error: "a file the test did not write is in its place" });
    for (let h = 4; h < 30; h++) await run(h);
    expect(await (await b.livePrivate.get(key))!.text()).toBe("the app wrote this");
    expect(await keysOf(b.copy, "restored/")).toEqual([]);
    expect((await stateOf(b)).selfTest.private.tidy).toEqual([]);
  });

  it("an old day's file replaced after its test is never deleted either", async () => {
    await run(22);
    const key = selfTestKey(day0, "private");
    await b.livePrivate.put(key, "the app wrote this");
    for (let h = 24.5; h < 34; h++) await run(h);
    expect(await (await b.livePrivate.get(key))!.text()).toBe("the app wrote this");
  });
});

describe("an old restore answer", () => {
  it("left from an earlier try is removed before the request, so it is never read as this one's", async () => {
    await run(0);
    const key = selfTestKey(day0, "private");
    await b.copy.put(`restored/private/${key}`, JSON.stringify({ status: "not-in-copy", at: "earlier" }));
    await run(1);
    expect(await keysOf(b.copy, "restored/private/")).toEqual([]);
    await run(2);
    expect(await step("private")).toBe("passed");
  });
});

describe("the day rolling over", () => {
  it("starts a new test whatever the old one's step, fails the old one and removes its files", async () => {
    await run(22);
    await run(23);
    expect(await step("private")).toBe("restore-requested");
    const s = await run(24.5);
    const day1 = utcDate(base + 24.5 * HOUR);
    expect(day1).not.toBe(day0);
    for (const side of SIDE_LIST) expect(s.failures).toContainEqual({ step: "self-test", side, key: selfTestKey(day0, side), error: "not finished before its UTC day ended" });
    await settle(25.5);
    expect((await status())!.tests.private).toMatchObject({ day: day1, step: "passed", lastPassedDay: day1 });
    await noLeftovers(day0);
    await noLeftovers(day1);
  });
});

describe("a lost or fresh state", () => {
  it("a state lost after the copy: the test file is taken up again and the test still passes, with no fresh-state report", async () => {
    await run(0);
    await b.copy.delete(STATE_KEY);
    const s = await run(1);
    // Only the test's own copies are in the copy bucket: that is not a copy to report.
    expect(s.suspicious).toEqual([]);
    expect(await step("private")).toBe("copied");
    await settle(2);
    await noLeftovers();
  });

  it("a state lost after the restore request: the request is answered, the file taken up again, and the test passes", async () => {
    await run(0);
    await run(1);
    await b.copy.delete(STATE_KEY);
    await settle(2);
    await noLeftovers();
  });

  it("a state lost after a pass: the copy already there fails that side's test with a reason, and the next day passes", async () => {
    await settle(0);
    await b.copy.delete(STATE_KEY);
    await run(8);
    expect((await status())!.tests.private).toMatchObject({ step: "failed", error: "a copy of the day's test file was already there: an earlier record was lost" });
    await settle(24);
  });

  it("a damaged test record starts the test again and leaves the rest of the state as it was", async () => {
    await putFile(b.livePrivate, "d/a", "a");
    await run(0);
    const st = await stateOf(b);
    await b.copy.put(STATE_KEY, JSON.stringify({ ...st, selfTest: { private: { rec: "nonsense" }, public: 7 } }));
    const s = await run(1);
    expect(s.suspicious).toEqual([]);
    const after = await stateOf(b);
    expect(after.sides).toEqual(st.sides);
    expect(after.selfTest.private.rec).toMatchObject({ day: day0, step: "copied" });
  });

  it("a fresh install with no file at all reports nothing suspicious, whatever the test leaves in the buckets", async () => {
    for (let h = 0; h < 30; h++) expect((await run(h)).suspicious, `hour ${h}`).toEqual([]);
    for (let d = 2; d < 4; d++) for (const s of await runToEnd(b, { now: () => base + d * DAY, settings: ON })) expect(s.suspicious).toEqual([]);
  });
});

describe("a lost lease", () => {
  it("a run that loses its lease saves no test step and writes no status; the next run does the step again", async () => {
    await run(0);
    await run(1);
    const before = await (await b.livePrivate.get(STATUS_KEY))!.text();
    let stolen = false;
    const r = await runCounted(b, {
      now: () => base + 2 * HOUR,
      settings: ON,
      hooks: {
        before: async (x, m, k) => {
          if (!stolen && x === "copy" && m === "get" && k.startsWith("restored/private/")) {
            stolen = true;
            await b.copy.put(STATE_KEY, JSON.stringify({ ...(await stateOf(b)), holder: "other", expiresAt: base + 2 * HOUR + LEASE_MS }));
          }
        },
      },
    });
    expect(r.outcome === "ran" && r.leaseLost).toBe(true);
    expect(await (await b.livePrivate.get(STATUS_KEY))!.text()).toBe(before);
    expect((await stateOf(b)).selfTest.private.rec.step).toBe("restore-requested");
    await run(3);
    expect(await step("private")).toBe("passed");
    await settle(4);
    await noLeftovers();
  });
});

describe("the ordinary guards never see a test file", () => {
  it("a held side's test still passes, and the hold is untouched", async () => {
    for (let i = 0; i < 30; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `b${i}`);
    await runToEnd(b, { now: () => base - DAY });
    for (let i = 0; i < 15; i++) await b.livePrivate.delete(`d/${String(i).padStart(2, "0")}`);
    await runToEnd(b, { now: () => base - DAY + HOUR });
    const hold = await holdOf(b, "private");
    expect(hold).not.toBeNull();
    await settle(0);
    expect(await holdOf(b, "private")).toEqual(hold);
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
    expect((await stateOf(b)).sides.private).toMatchObject({ markedToday: 0, expiredToday: 0 });
    expect((await status())!.run).toMatchObject({ held: ["private"], suspicious: [{ side: "private", why: "held" }] });
  });

  it("a test copy whose live file is gone gets no marker, counts against no allowance or cap, and is deleted only by the test, after the retention and a day", async () => {
    await putFile(b.livePrivate, "d/keep", "k");
    const settings = { ...ON, retentionDays: 1 };
    for (let h = 0; h < 6; h++) await run(h, { settings });
    const testCopy = `private/${selfTestKey(day0, "private")}`;
    const uploaded = (await b.copy.head(testCopy))!.uploaded.getTime();
    for (let h = 6; h < 80; h += 2) {
      const s = await run(h, { settings });
      expect(s, `hour ${h}`).toMatchObject({ newlyMissing: 0, expired: 0, heldBack: 0, expiryDeferred: 0, suspicious: [] });
      if (base + h * HOUR - uploaded < 2 * DAY) expect(await keysOf(b.copy, testCopy), `hour ${h}`).toEqual([testCopy]);
    }
    expect(await keysOf(b.copy, testCopy)).toEqual([]);
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
    expect((await stateOf(b)).sides.private).toMatchObject({ markedToday: 0, expiredToday: 0, markersSeen: 0 });
    expect(await keysOf(b.copy, "private/d/")).toEqual(["private/d/keep"]);
  });

  it("deletes at most three old copies a side per run; a refused delete is counted, never fatal, and tried again the next day", async () => {
    const later = base + 40 * DAY;
    const old = ["2026-01-01", "2026-01-02", "2026-01-03", "2026-01-04", "2026-01-05"].map((d) => `private/${selfTestKey(d, "private")}`);
    for (const k of old) await b.copy.put(k, "old");
    await b.copy.put("private/r2-check/safety-test/not-a-test-file.txt", "keep");
    await b.copy.put("private/r2-check/safety-private.txt", "keep");
    const tries: string[][] = [];
    for (let h = 0; h < 48; h++) {
      const these: string[] = [];
      await runOnce(b, {
        now: () => later + h * HOUR,
        settings: ON,
        hooks: {
          before: (x, m, k) => {
            if (x === "copy" && m === "delete" && k.startsWith("private/r2-check/")) {
              these.push(k);
              if (k === old[0]) throw new Error("This object is locked");
            }
          },
        },
      });
      tries.push(these);
    }
    for (const t of tries) expect(t.length).toBeLessThanOrEqual(3);
    // The refused one is tried once a day, the others are deleted over the days.
    expect(tries.slice(0, 24).flat().filter((k) => k === old[0]).length).toBe(1);
    expect(tries.slice(24).flat().filter((k) => k === old[0]).length).toBe(1);
    const today = `private/${selfTestKey(utcDate(later + 24 * HOUR), "private")}`;
    const yesterday = `private/${selfTestKey(utcDate(later), "private")}`;
    expect(await keysOf(b.copy, "private/r2-check/")).toEqual([old[0], "private/r2-check/safety-private.txt", "private/r2-check/safety-test/not-a-test-file.txt", yesterday, today].sort());
  });

  it("a store that refuses every old copy's delete for days costs one run of failures a day, never every hour", async () => {
    const later = base + 40 * DAY;
    for (let d = 1; d <= 6; d++) await b.copy.put(`private/${selfTestKey(`2026-01-0${d}`, "private")}`, "old");
    const lock: Hooks = {
      before: (x, m, k) => {
        if (x === "copy" && m === "delete" && /^private\/r2-check\/safety-test\/2026-01-/.test(k)) throw new Error("This object is locked");
      },
    };
    for (let day = 0; day < 4; day++) {
      let failingRuns = 0;
      for (let h = 0; h < 24; h++) {
        const s = await runOnce(b, { now: () => later + day * DAY + h * HOUR, settings: ON, hooks: lock });
        if (s.failures.some((f) => f.step === "self-test-clean-up")) failingRuns++;
        if (h >= 12) {
          expect(s.failed, `day ${day} hour ${h}`).toBe(0);
          expect((await status())!.run.failedRunsInARow, `day ${day} hour ${h}`).toBe(0);
        }
      }
      expect(failingRuns, `day ${day}`).toBe(1);
    }
    expect((await keysOf(b.copy, "private/r2-check/safety-test/2026-01-")).length).toBe(6);
  });
});

describe("the guards with test files and test copies present", () => {
  async function copiedPrivate(n: number, prefix = "d/"): Promise<string[]> {
    const keys = Array.from({ length: n }, (_, i) => `${prefix}${String(i).padStart(4, "0")}`);
    for (let i = 0; i < keys.length; i += 100) {
      await Promise.all(
        keys.slice(i, i + 100).map(async (k) => {
          const put = await b.livePrivate.put(k, k, { httpMetadata: { contentType: "image/png" } });
          await b.copy.put(`private/${k}`, k, { httpMetadata: { contentType: "image/png" }, customMetadata: { "source-etag": put.etag, "source-size": String(put.size) } });
        }),
      );
    }
    return keys;
  }

  it("the empty-listing guard, on a run that starts part-way through the side, still holds with only a test file in the live bucket", async () => {
    const keys = await copiedPrivate(30);
    await run(0);
    expect(await live("private").head(selfTestKey(day0, "private"))).not.toBeNull();
    await b.livePrivate.delete(keys);
    await b.copy.put(STATE_KEY, JSON.stringify({ ...(await stateOf(b)), side: "private", after: keys[5] }));
    const s = await run(0.5);
    expect(s.suspicious).toContainEqual({ side: "private", why: "empty-live-listing" });
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
  });

  it("the same path with only test copies on the copy side is not suspicious", async () => {
    await run(0);
    await b.copy.put(STATE_KEY, JSON.stringify({ ...(await stateOf(b)), side: "private", after: "d/0005" }));
    expect((await run(0.5)).suspicious).toEqual([]);
  });

  it("a lost state is still reported as fresh-state where customer copies sit beside the test's", async () => {
    await putFile(b.livePrivate, "d/a", "a");
    await run(0);
    await b.copy.delete(STATE_KEY);
    expect((await run(1)).suspicious).toContainEqual({ why: "fresh-state" });
  });

  it("a side of more than one page, with the test copies on its first page, is walked whole and counted without them", async () => {
    // x/… sorts after r2-check/…, so the copy's first page starts with the test copies.
    await copiedPrivate(1100, "x/");
    // A first pass, so the state exists (copies with no state are rightly fresh-state).
    await runToEnd(b, { now: () => base - HOUR });
    for (let h = 0; h < 6; h++) {
      const runs = await runToEnd(b, { now: () => base + h * HOUR, settings: ON });
      for (const s of runs) expect(s).toMatchObject({ newlyMissing: 0, suspicious: [], failed: 0 });
      expect(runs.reduce((n, s) => n + s.alreadyThere, 0)).toBe(1100);
    }
    expect((await keysOf(b.copy, "private/r2-check/")).length).toBe(1);
    expect((await stateOf(b)).sides.private.total).toBe(1100);
    expect(await step("public")).toBe("passed");
  });

  it("the allowance, the cap, a hold and its release are taken from the customers' copies only", async () => {
    const settings = { ...ON, minNewMissing: 0 };
    const keys = await copiedPrivate(20);
    // Thirty old test copies: counted, they would make the allowance 10 instead of 4.
    for (let d = 1; d <= 30; d++) await b.copy.put(`private/${selfTestKey(`2026-01-${String(d).padStart(2, "0")}`, "private")}`, "old");
    await runToEnd(b, { now: () => base - DAY, settings });
    expect((await stateOf(b)).sides.private.total).toBe(20);
    await b.livePrivate.delete(keys.slice(0, 5));
    await runToEnd(b, { now: () => base, settings });
    expect(await holdOf(b, "private")).toMatchObject({ candidates: 5, allowance: 4, cap: 5, total: 20 });
    expect(await keysOf(b.copy, "missing/")).toEqual([]);
    const released = await runToEnd(b, { now: () => base + HOUR, settings: { ...settings, allowMassMissingOn: day0, releaseCount: 5 } });
    expect(released.flatMap((s) => s.released)).toEqual([{ side: "private", count: 5 }]);
    expect((await keysOf(b.copy, "missing/private/")).length).toBe(5);
    expect(await keysOf(b.copy, "missing/private/r2-check/")).toEqual([]);
  });

  it("an operator's backlog of restores and the test's own share the half budget, and both get done", async () => {
    const keys = await copiedPrivate(8);
    await b.livePrivate.delete(keys);
    for (const k of keys) await b.copy.put(`restore/private/${k}`, new Uint8Array(0));
    let restored = 0;
    for (let h = 0; h < 8; h++) restored += (await run(h)).restored;
    expect(restored).toBe(8);
    expect((await status())!.tests.private.lastPassedDay).toBe(day0);
    expect((await status())!.tests.public.lastPassedDay).toBe(day0);
  });
});

describe("restore requests under r2-check/", () => {
  it("only a test file of the request's own side, with a real date, is restorable; the markers and the status file never are", async () => {
    await run(0);
    const hostile = [
      "r2-check/safety-status.json",
      "r2-check/safety-private.txt",
      "r2-check/safety-public.txt",
      `r2-check/safety-test/${day0}-public.txt`,
      "r2-check/safety-test/2026-02-30-private.txt",
      "r2-check/safety-test/x.txt",
      `r2-check/safety-test/${day0}-private.txt/x`,
      `r2-check/safety-testx/${day0}-private.txt`,
      "r2-check/safety-test/../safety-private.txt",
      `r2-check/safety-test/${day0}-private.json`,
      "r2-check/probe-0123456789abcdef0123456789abcdef.txt",
      "r2-check/role.txt",
    ];
    for (const k of hostile) await b.copy.put(`private/${k}`, "planted");
    await b.livePrivate.delete(STATUS_KEY);
    for (const k of hostile) await b.copy.put(`restore/private/${k}`, new Uint8Array(0));
    const s = await run(1, { settings: { selfTest: false } });
    expect(s).toMatchObject({ restored: 0, failed: hostile.length });
    expect(s.failures.every((f) => f.step === "restore" && f.error === "not a restore request for an app key")).toBe(true);
    expect(await (await b.livePrivate.get(installMarkerKey("private")))!.text()).toBe(installMarkerText("private", INSTALL_ID));
    expect((await status())!.v).toBe(2);
    expect(await keysOf(b.livePrivate, "r2-check/")).toEqual([STATUS_KEY, installMarkerKey("private"), selfTestKey(day0, "private")].sort());
    expect(await keysOf(b.livePublic, "r2-check/")).toEqual([installMarkerKey("public"), selfTestKey(day0, "public")].sort());
    expect(await keysOf(b.copy, "restore/")).toEqual([]);
    expect(await keysOf(b.copy, "restored/")).toEqual([]);
  });

  it("a request for the day's test file is answered by the ordinary step, and never overwrites", async () => {
    await run(0);
    const key = selfTestKey(day0, "private");
    const text = await (await b.livePrivate.get(key))!.text();
    await b.copy.put(`restore/private/${key}`, new Uint8Array(0));
    const s = await run(0.5, { settings: { selfTest: false } });
    expect(s).toMatchObject({ failed: 0 });
    expect(JSON.parse(await (await b.copy.get(`restored/private/${key}`))!.text())).toMatchObject({ status: "skipped" });
    expect(await (await b.livePrivate.get(key))!.text()).toBe(text);
  });
});

describe("the status file", () => {
  it("has the exact shape after a run that ran", async () => {
    await putFile(b.livePrivate, "d/customer-secret", "x");
    await putFile(b.livePublic, "p/customer-picture", "x");
    await run(0);
    expect(await status()).toEqual({
      v: 2,
      at: iso(0),
      run: { outcome: "ran", finished: true, failed: 0, failedRunsInARow: 0, held: [], suspicious: [], copies: { private: 1, public: 1 }, missing: { private: { accounted: 0, unaccounted: 0 }, public: { accounted: 0, unaccounted: 0 } }, holds: { private: null, public: null }, overdue: { private: 0, public: 0 }, retentionDays: 30, accountedToday: { private: 0, public: 0 }, receiptsDropped: 0 },
      tests: {
        private: { day: day0, step: "copied", at: iso(0), lastPassedDay: null },
        public: { day: day0, step: "copied", at: iso(0), lastPassedDay: null },
      },
    });
    expect((await b.livePrivate.get(STATUS_KEY))!.httpMetadata?.contentType).toBe("application/json");
    expect(await keysOf(b.livePublic, "r2-check/safety-status")).toEqual([]);
  });

  it("says null for copies it does not know yet, and null for a side with no test", async () => {
    for (let i = 0; i < 30; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `b${i}`);
    await run(0, { settings: { selfTest: false } });
    expect(await status()).toEqual({
      v: 2,
      at: iso(0),
      run: { outcome: "ran", finished: false, failed: 0, failedRunsInARow: 0, held: [], suspicious: [], copies: { private: null, public: null }, missing: { private: { accounted: 0, unaccounted: 0 }, public: { accounted: 0, unaccounted: 0 } }, holds: { private: null, public: null }, overdue: { private: null, public: null }, retentionDays: 30, accountedToday: { private: 0, public: 0 }, receiptsDropped: 0 },
      tests: { private: null, public: null },
    });
  });

  it("names the suspicious sides without the numbers, and no customer key, even when copying a customer file fails", async () => {
    await putFile(b.livePrivate, "d/customer-secret", "x");
    await runToEnd(b, { now: () => base - DAY });
    await b.livePrivate.delete("d/customer-secret");
    await putFile(b.livePublic, "p/customer-picture", "x");
    await run(0, {
      hooks: {
        before: (x, m, k) => {
          if (x === "copy" && m === "put" && k === "public/p/customer-picture") throw new Error("refused p/customer-picture");
        },
      },
    });
    const text = await (await b.livePrivate.get(STATUS_KEY))!.text();
    expect(text).not.toContain("customer");
    expect(JSON.parse(text).run).toMatchObject({ failed: 1, failedRunsInARow: 1, suspicious: [{ side: "private", why: "empty-live-listing" }] });
  });

  it("counts failed, error and misconfigured runs in a row, and starts again after a good run", async () => {
    const failCopy: Hooks = {
      before: (x, m, k) => {
        if (x === "copy" && m === "put" && k.startsWith("private/d/")) throw new Error("refused");
      },
    };
    await putFile(b.livePrivate, "d/a", "a");
    await run(0, { hooks: failCopy });
    await run(1, { hooks: failCopy });
    expect((await status())!.run.failedRunsInARow).toBe(2);
    // An error: the lease read throws.
    const leaseErr = await runCounted(b, {
      now: () => base + 2 * HOUR,
      settings: ON,
      hooks: {
        before: (x, m, k) => {
          if (x === "copy" && m === "get" && k === STATE_KEY) throw new Error("internal error");
        },
      },
    });
    expect(leaseErr.outcome).toBe("error");
    expect(await status()).toEqual({
      v: 2,
      at: iso(2),
      run: { outcome: "error", finished: false, failed: 0, failedRunsInARow: 3, held: [], suspicious: [], copies: { private: null, public: null }, missing: { private: { accounted: 0, unaccounted: 0 }, public: { accounted: 0, unaccounted: 0 } }, holds: { private: null, public: null }, overdue: { private: null, public: null }, retentionDays: 30, accountedToday: { private: 0, public: 0 }, receiptsDropped: 0 },
      tests: { private: null, public: null },
    });
    // Misconfigured on the public side: the private bucket is proven, so the status is written,
    // and the run counts as a bad one: a Worker refused every hour never looks healthy.
    await b.livePublic.delete(installMarkerKey("public"));
    const mis = await runCounted(b, { now: () => base + 3 * HOUR, settings: ON });
    expect(mis).toMatchObject({ outcome: "misconfigured", setting: "LIVE_PUBLIC: no install marker" });
    expect(await status()).toEqual({
      v: 2,
      at: iso(3),
      // The failed copy of d/a is not a copy: the finished pass counted none.
      run: { outcome: "misconfigured", finished: false, failed: 0, failedRunsInARow: 4, held: [], suspicious: [], copies: { private: 0, public: 0 }, missing: { private: { accounted: 0, unaccounted: 0 }, public: { accounted: 0, unaccounted: 0 } }, holds: { private: null, public: null }, overdue: { private: 0, public: 0 }, retentionDays: 30, accountedToday: { private: 0, public: 0 }, receiptsDropped: 0 },
      tests: {
        private: { day: day0, step: "restore-requested", at: iso(1), lastPassedDay: null },
        public: { day: day0, step: "copied", at: iso(0), lastPassedDay: null },
      },
    });
    // Two more refused runs count on through the status file, since they cannot save the state.
    await runCounted(b, { now: () => base + 3.2 * HOUR, settings: ON });
    await runCounted(b, { now: () => base + 3.4 * HOUR, settings: ON });
    expect((await status())!.run.failedRunsInARow).toBe(6);
    // The next run that runs takes the count on from there, and saves it in the state.
    await b.livePublic.put(installMarkerKey("public"), installMarkerText("public", INSTALL_ID));
    await run(3.6, { hooks: failCopy });
    expect((await status())!.run.failedRunsInARow).toBe(7);
    expect((await stateOf(b)).failedRunsInARow).toBe(7);
    await run(4);
    expect((await status())!.run).toMatchObject({ outcome: "ran", failed: 0, failedRunsInARow: 0 });
    expect((await stateOf(b)).failedRunsInARow).toBe(0);
  });

  it("keeps its count in the state: a status file that cannot be read never pins it, and a lost state starts it again", async () => {
    const failCopy: Hooks = {
      before: (x, m, k) => {
        if (x === "copy" && m === "put" && k.startsWith("private/d/")) throw new Error("refused");
      },
    };
    await putFile(b.livePrivate, "d/a", "a");
    for (let h = 0; h < 3; h++) {
      // Whatever is in the status file, the next run reads nothing it can use from it.
      await b.livePrivate.put(STATUS_KEY, "{ not json");
      await run(h, { hooks: failCopy });
      expect((await status())!.run.failedRunsInARow).toBe(h + 1);
    }
    // A status file the app's key forged with a large count is not taken after a run that ran.
    await b.livePrivate.put(STATUS_KEY, JSON.stringify({ v: 1, run: { outcome: "ran", failedRunsInARow: 999 } }));
    await run(3, { hooks: failCopy });
    expect((await status())!.run.failedRunsInARow).toBe(4);
    await b.copy.delete(STATE_KEY);
    await run(4, { hooks: failCopy });
    expect((await status())!.run.failedRunsInARow).toBe(1);
  });

  it("a status file that cannot be read adds one failure to a refused or an error run", async () => {
    await run(0);
    await b.livePublic.delete(installMarkerKey("public"));
    await runCounted(b, {
      now: () => base + HOUR,
      settings: ON,
      hooks: {
        before: (x, m, k) => {
          if (x === "livePrivate" && m === "get" && k === STATUS_KEY) throw new Error("internal error");
        },
      },
    });
    expect((await status())!.run).toMatchObject({ outcome: "misconfigured", failed: 1, failedRunsInARow: 1 });
  });

  it("a held side is in held, from its own object, in a misconfigured run too", async () => {
    for (let i = 0; i < 30; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `b${i}`);
    await runToEnd(b, { now: () => base - DAY });
    for (let i = 0; i < 15; i++) await b.livePrivate.delete(`d/${String(i).padStart(2, "0")}`);
    await runToEnd(b, { now: () => base - DAY + HOUR });
    await b.livePublic.delete(installMarkerKey("public"));
    await runCounted(b, { now: () => base, settings: ON });
    expect((await status())!.run).toMatchObject({ outcome: "misconfigured", held: ["private"], suspicious: [{ side: "private", why: "held" }], copies: { private: 30, public: 0 } });
  });

  it("is not written by a busy run, nor by a run whose private bucket is not proven, nor when a setting cannot be used", async () => {
    await run(0);
    const before = await (await b.livePrivate.get(STATUS_KEY))!.text();
    await b.copy.put(STATE_KEY, JSON.stringify({ ...(await stateOf(b)), holder: "other", expiresAt: base + HOUR + LEASE_MS }));
    const busy = await runCounted(b, { now: () => base + HOUR, settings: ON });
    expect(busy.outcome).toBe("busy");
    expect(await (await b.livePrivate.get(STATUS_KEY))!.text()).toBe(before);
    await b.copy.put(STATE_KEY, JSON.stringify({ ...(await stateOf(b)), holder: null, expiresAt: 0 }));
    for (const [what, wrong] of [
      ["another install's private marker", () => b.livePrivate.put(installMarkerKey("private"), installMarkerText("private", "fedcba9876543210fedcba9876543210"))],
      ["no sentinel", () => b.copy.delete("state/safety-copy-bucket.txt")],
      ["the sentinel in the private bucket", () => b.livePrivate.put("state/safety-copy-bucket.txt", "x")],
    ] as const) {
      b = await fresh();
      await wrong();
      const w = wrapped(b);
      const r = await runSafetyCopy(w.buckets, { ...DEFAULTS, ...ON }, () => base + 2 * HOUR);
      expect(r.outcome, what).toBe("misconfigured");
      expect(w.writes(), what).toEqual([]);
    }
    // A setting that cannot be used: no call at all.
    const w2 = wrapped(b);
    const r2 = await runSafetyCopy(w2.buckets, readSettings({ SAFETY_SELF_TEST: "maybe" }), () => base + 2 * HOUR);
    expect(r2).toEqual({ outcome: "misconfigured", setting: "SAFETY_SELF_TEST", calls: 0 });
    expect(w2.calls()).toBe(0);
  });
});

describe("the call budget", () => {
  it(`keeps ${SELF_TEST_CALLS} calls for the test, its restore included, so a run during the test copies at most 4 files fewer`, async () => {
    expect(SELF_TEST_CALLS).toBe(8);
    const seed = async () => {
      for (let i = 0; i < 99; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `b${i}`);
    };
    await seed();
    const off = await run(0, { settings: { selfTest: false } });
    b = await fresh();
    await seed();
    for (let h = 0; h < 8; h++) {
      const s = await run(h);
      expect(s.copied, `hour ${h}`).toBeGreaterThanOrEqual(off.copied - 4);
    }
  });

  it("is never exceeded with the test on, whatever mix of work the runs find, over many days", async () => {
    for (let i = 0; i < 20; i++) await putFile(b.livePrivate, `d/${String(i).padStart(2, "0")}`, `b${i}`);
    for (let i = 0; i < 20; i++) await putFile(b.livePublic, `p/${String(i).padStart(2, "0")}`, `b${i}`);
    for (let n = 0; n < 50; n++) {
      if (n === 10) for (let i = 0; i < 3; i++) await b.livePrivate.delete(`d/${String(i).padStart(2, "0")}`);
      if (n === 12) for (let i = 0; i < 6; i++) await b.copy.put(`restore/private/d/${String(i).padStart(2, "0")}`, new Uint8Array(0));
      if (n === 20) for (let i = 20; i < 40; i++) await putFile(b.livePublic, `p/${i}`, `b${i}`);
      // runOnce fails the test if a run makes more calls than the budget.
      await run(n);
    }
    expect((await status())!.tests.private.lastPassedDay).not.toBeNull();
    expect((await status())!.tests.public.lastPassedDay).not.toBeNull();
  });
});

describe("the harness's view of the test's objects, in the suites run both ways", () => {
  it("leaves out only the test's own objects, by exact name and in their own bucket", async () => {
    const pk = selfTestKey(day0, "private");
    const qk = selfTestKey(day0, "public");
    const livePriv = [pk, qk, "r2-check/safety-test/x.txt", "d/r2-check/safety-test/" + `${day0}-private.txt`];
    const copyKeys = [`private/${pk}`, `restore/private/${pk}`, `restored/private/${pk}`, `missing/private/${pk}`, `public/${pk}`, `private/${qk}`, `public/${qk}`, `private/d/r2-check/safety-test/${day0}-private.txt`];
    for (const k of livePriv) await b.livePrivate.put(k, "x");
    for (const k of copyKeys) await b.copy.put(k, "x");
    useSelfTest(true);
    try {
      expect(await keysOf(b.livePrivate, "", false)).toEqual([installMarkerKey("private"), qk, "r2-check/safety-test/x.txt", livePriv[3]].sort());
      expect(await keysOf(b.copy, "", false)).toEqual(["state/safety-copy-bucket.txt", `missing/private/${pk}`, `public/${pk}`, `private/${qk}`, `private/d/r2-check/safety-test/${day0}-private.txt`].sort());
    } finally {
      useSelfTest(false);
    }
    expect((await keysOf(b.copy)).length).toBe(copyKeys.length + 1);
  });
});

describe("SAFETY_SELF_TEST", () => {
  it('is on by default, and off only with "off"; anything else is refused by name', () => {
    expect(readSettings({})).toMatchObject({ selfTest: true });
    expect(readSettings({ SAFETY_SELF_TEST: "on" })).toMatchObject({ selfTest: true });
    expect(readSettings({ SAFETY_SELF_TEST: " off " })).toMatchObject({ selfTest: false });
    for (const v of ["yes", "true", "OFF", "0", "no"]) expect(readSettings({ SAFETY_SELF_TEST: v }), v).toEqual({ misconfigured: "SAFETY_SELF_TEST" });
  });

  it("off: the run makes no call for the test, and writes nothing under r2-check/ but the status file", async () => {
    expect(await callsOf(0, { selfTest: false })).toEqual([]);
    expect(await keysOf(b.livePrivate, "r2-check/")).toEqual([STATUS_KEY, installMarkerKey("private")].sort());
    expect(await keysOf(b.livePublic, "r2-check/")).toEqual([installMarkerKey("public")]);
  });

  it("never runs when the bindings check fails: no write but the status file, and that only when the private bucket is proven", async () => {
    await b.livePublic.put(installMarkerKey("public"), installMarkerText("private", INSTALL_ID));
    const w = wrapped(b);
    const r = await runSafetyCopy(w.buckets, { ...DEFAULTS, ...ON }, () => base);
    expect(r.outcome).toBe("misconfigured");
    expect(w.writes()).toEqual([`livePrivate.put ${STATUS_KEY}`]);
    expect(w.log.filter((l) => l.includes("safety-test"))).toEqual([]);
    expect(w.calls()).toBeLessThanOrEqual(10);
  });
});

describe("a repeated run", () => {
  for (const k of [0, 1, 2, 3, 4]) {
    it(`run ${k + 1} done again, as if its state had not been saved, still ends in a pass with one copy a side`, async () => {
      for (let h = 0; h < k; h++) await run(h);
      const saved = (await (await b.copy.get(STATE_KEY))?.text()) ?? null;
      await run(k);
      if (saved === null) await b.copy.delete(STATE_KEY);
      else await b.copy.put(STATE_KEY, saved);
      await settle(k);
      for (const side of SIDE_LIST) expect(await keysOf(b.copy, `${side}/r2-check/`)).toEqual([`${side}/${selfTestKey(day0, side)}`]);
      await noLeftovers();
    });
  }

  it("two runs at the same moment do one step between them", async () => {
    const [x, y] = await Promise.all([runCounted(b, { runId: "x", now: () => base, settings: ON }), runCounted(b, { runId: "y", now: () => base, settings: ON })]);
    expect([x.outcome, y.outcome].sort()).toEqual(["busy", "ran"]);
    expect(await step("private")).toBe("copied");
  });
});
