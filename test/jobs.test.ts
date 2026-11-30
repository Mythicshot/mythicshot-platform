// The scheduled jobs (Plan 7c, migration 0035, src/jobs.ts, src/tick.ts) on both configurations:
// the schedule and the run record as stored, and the tick's rules: a slot never runs twice, a failing
// job never stops the others, each job keeps to its budget, the per-tick choice, late, a failed job
// running again at its next slot, and a separate hosting command counting as its slot's run. The jobs
// here are stand-ins that note their calls; the real jobs' runners are pinned in their own files
// (test/jobs-worker.test.ts, test/node-tick-command.test.ts).
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore } from "#harness";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import {
  JOB_CHOICES,
  JOB_DEFAULTS,
  LATE_MS,
  MINUTE_MS,
  RUNS_KEPT,
  SCHEDULED_JOBS,
  TICK_MS,
  commandRunEnded,
  commandRunStarted,
  countsOf,
  jobsView,
  readSchedule,
  slotAfter,
  slotAtOrBefore,
  stateOf,
  summaryText,
  type Counts,
  type ScheduledJob,
} from "../src/jobs.ts";
import type { Deps } from "../src/ports.ts";
import { END_CALLS, TICK_NOT_READY, runTick, type JobRunner } from "../src/tick.ts";

/** Monday 30 Nov 2026 09:00 UTC, on a quarter hour. */
const T0 = Date.UTC(2026, 10, 30, 9, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

async function clocked() {
  const made = await makeDeps();
  let now = T0;
  made.deps.now = () => now;
  return { ...made, set: (t: number) => (now = t), now: () => now };
}

const quiet = { log: () => {}, error: () => {} };

/** Runners that note each run and answer the counts given, or throw. */
function stand(counts: Partial<Record<ScheduledJob, Counts | "throw">> = {}) {
  const runs: { job: ScheduledJob; trial: boolean }[] = [];
  const runners: Partial<Record<ScheduledJob, JobRunner>> = {};
  for (const job of SCHEDULED_JOBS) {
    runners[job] = async ({ trial }) => {
      runs.push({ job, trial });
      const c = counts[job];
      if (c === "throw") throw new Error("rk_live_SECRET in a message");
      return c ?? {};
    };
  }
  return { runs, runners };
}

const history = (deps: Deps, job?: ScheduledJob) =>
  deps.db.all<{ job: string; started_at: number; ended_at: number | null; outcome: string | null; started_by: string; summary: string | null }>(
    `SELECT job, started_at, ended_at, outcome, started_by, summary FROM job_history${job === undefined ? "" : " WHERE job = ?"} ORDER BY started_at, id`,
    job === undefined ? [] : [job],
  );

async function setRow(deps: Deps, job: ScheduledJob, set: string, params: (string | number | null)[] = []): Promise<void> {
  await deps.db.run(`UPDATE job_schedule SET ${set} WHERE job = ?`, [...params, job]);
}

describe("the schedule and the run record (migration 0035)", () => {
  it("seeds one row per job with the defaults of Plan 7c: on, the Monitor hourly, the sweeps and the trim daily, the clean-up every 15 minutes, nothing run", async () => {
    const { deps } = await clocked();
    const rows = await readSchedule(deps.db);
    expect(rows.map((r) => [r.job, r.enabled, r.every_minutes, r.at_minute, r.claimed_slot, r.changed_by])).toEqual(SCHEDULED_JOBS.map((j) => [j, 1, JOB_DEFAULTS[j].every, JOB_DEFAULTS[j].at, null, null]));
    expect(rows.map((r) => r.every_minutes)).toEqual([60, 1440, 1440, 1440, 15]);
    // 09:15, 09:30 and 09:45 UTC.
    expect(rows.slice(1, 4).map((r) => r.at_minute)).toEqual([555, 570, 585]);
    expect(await history(deps)).toEqual([]);
  });

  it("the database refuses the Monitor off or on trial, a choice a job does not take, an At that is no quarter hour, and an unknown job", async () => {
    const { deps } = await clocked();
    await expect(setRow(deps, "monitor", "enabled = 0")).rejects.toThrow();
    await expect(setRow(deps, "monitor", "trial_queued_at = 1")).rejects.toThrow();
    await expect(setRow(deps, "monitor", "every_minutes = 1440")).rejects.toThrow();
    await expect(setRow(deps, "billing-sweep", "every_minutes = 60")).rejects.toThrow();
    await expect(setRow(deps, "direct-sweep", "every_minutes = 360")).rejects.toThrow();
    await expect(setRow(deps, "audit-trim", "at_minute = 7")).rejects.toThrow();
    await expect(setRow(deps, "audit-trim", "at_minute = 1440")).rejects.toThrow();
    await expect(setRow(deps, "direct-sweep", "at_minute = 15")).rejects.toThrow();
    await expect(setRow(deps, "billing-sweep", "changed_by = ?", ["someone@example.com"])).rejects.toThrow();
    await expect(deps.db.run("INSERT INTO job_schedule (job, enabled, every_minutes, at_minute) VALUES ('backup', 1, 60, 0)")).rejects.toThrow();
    // Each choice the page offers is taken.
    for (const job of SCHEDULED_JOBS) for (const every of JOB_CHOICES[job]) await setRow(deps, job, "every_minutes = ?", [every]);
    await setRow(deps, "audit-trim", "enabled = 0, at_minute = 1425");
  });

  it("a run's summary holds counts only: the writer refuses another key, a fraction, a negative, text or a nested value, and the database refuses what a name, an address, an id or a file key is made of", async () => {
    expect(summaryText("billing-sweep", { warned: 2, removed: 0 })).toBe('{"warned":2}');
    expect(summaryText("audit-trim", { removed: 312, more: 1 })).toBe('{"removed":312,"more":1}');
    expect(countsOf("audit-trim", '{"removed":312,"name":"x"}')).toEqual({ removed: 312 });
    const refused = "jobs: a summary that must not be recorded";
    for (const bad of [{ workspace: 1 }, { warned: 1.5 }, { warned: -1 }, { warned: "2" }, { warned: { n: 2 } }, { ws_0123456789abcdef01234567: 1 }, []] as unknown[]) {
      expect(() => summaryText("billing-sweep", bad as Counts)).toThrow(refused);
    }
    const { deps } = await clocked();
    const insert = (summary: string) => deps.db.run("INSERT INTO job_history (job, started_at, ended_at, outcome, started_by, summary) VALUES ('billing-sweep', 1, 2, 'ok', 'timer', ?)", [summary]);
    await insert('{"warned":2}');
    for (const bad of ['{"to":"a@example.com"}', '{"key":"u/up_1/step-001.png"}', '{"name":"Acme Ltd"}', '{"id":"ws-1"}', "[1,2]", '"text"', `{"warned":${"1".repeat(400)}}`]) {
      await expect(insert(bad), bad).rejects.toThrow();
    }
    // An outcome of trial only for a trial run, and a trial run is a trial or failed.
    await expect(deps.db.run("INSERT INTO job_history (job, started_at, outcome, started_by) VALUES ('audit-trim', 1, 'trial', 'timer')")).rejects.toThrow();
    await expect(deps.db.run("INSERT INTO job_history (job, started_at, outcome, started_by) VALUES ('audit-trim', 1, 'ok', 'trial')")).rejects.toThrow();
  });

  it("keeps the newest 50 runs per job, each job on its own", async () => {
    const s = await clocked();
    const { runners } = stand({ "direct-sweep": { removed: 1 } });
    // The clean-up every 15 minutes, 60 ticks; the Monitor every hour.
    for (let i = 0; i < 60; i++) {
      s.set(T0 + i * TICK_MS);
      await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    }
    const direct = await history(s.deps, "direct-sweep");
    expect(direct.length).toBe(RUNS_KEPT);
    expect(direct[0].started_at).toBe(T0 + 10 * TICK_MS);
    expect(direct.at(-1)!.started_at).toBe(T0 + 59 * TICK_MS);
    expect((await history(s.deps, "monitor")).length).toBe(15);
  });
});

describe("slots", () => {
  it("are counted from the job's minute of the UTC day, the same every day", () => {
    const at915 = 555;
    expect(slotAtOrBefore(T0, 1440, at915)).toBe(T0 - DAY + 15 * MINUTE_MS);
    expect(slotAtOrBefore(T0 + 15 * MINUTE_MS, 1440, at915)).toBe(T0 + 15 * MINUTE_MS);
    expect(slotAfter(T0 + 15 * MINUTE_MS, 1440, at915)).toBe(T0 + DAY + 15 * MINUTE_MS);
    // Every 6 hours from 09:15: 03:15, 09:15, 15:15, 21:15.
    expect(slotAtOrBefore(T0, 360, at915)).toBe(Date.UTC(2026, 10, 30, 3, 15));
    expect(slotAfter(Date.UTC(2026, 10, 30, 22, 0), 360, at915)).toBe(Date.UTC(2026, 11, 1, 3, 15));
    expect(slotAtOrBefore(T0 + 7 * MINUTE_MS, 15, 0)).toBe(T0);
  });
});

describe("the tick", () => {
  it("runs what is due, claims its slot and records the run with its counts; a second tick in the same slot, or the same tick tried again, runs nothing", async () => {
    const s = await clocked();
    const { runs, runners } = stand({ monitor: { checks: 4 } });
    const first = await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    // At 09:00 the Monitor and the clean-up are due; the daily jobs never ran, so their slot of now (yesterday's) is due too,
    // and longest overdue: they go first, oldest slot first.
    expect(first.ran.map((r) => r.job)).toEqual(["billing-sweep", "storage-sweep", "audit-trim", "monitor", "direct-sweep"]);
    expect(runs.length).toBe(5);
    expect((await history(s.deps, "monitor"))).toEqual([{ job: "monitor", started_at: T0, ended_at: T0, outcome: "ok", started_by: "timer", summary: '{"checks":4}' }]);
    // The same tick tried again, and another a few minutes later in the same slots: nothing runs.
    expect((await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet })).ran).toEqual([]);
    s.set(T0 + 14 * MINUTE_MS);
    expect((await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet })).ran).toEqual([]);
    expect(runs.length).toBe(5);
    // The next quarter hour: the clean-up only. At 09:15 the billing sweep's own slot.
    s.set(T0 + 15 * MINUTE_MS);
    expect((await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet })).ran.map((r) => r.job)).toEqual(["billing-sweep", "direct-sweep"]);
    expect((await s.deps.db.first<{ at: number }>("SELECT last_at AS at FROM job_tick"))!.at).toBe(T0 + 15 * MINUTE_MS);
  });

  it("two ticks that overlap start a job once: the second finds it claimed and running", async () => {
    const s = await clocked();
    for (const job of SCHEDULED_JOBS) if (job !== "monitor") await setRow(s.deps, job, "claimed_slot = ?", [T0 + DAY]);
    let release!: () => void;
    const held = new Promise<void>((r) => (release = r));
    let started = 0;
    const runners: Partial<Record<ScheduledJob, JobRunner>> = {
      monitor: async () => {
        started += 1;
        await held;
        return {};
      },
    };
    const one = runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    const two = runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    await new Promise((r) => setTimeout(r, 50));
    release();
    const [a, b] = await Promise.all([one, two]);
    expect(started).toBe(1);
    expect(a.ran.length + b.ran.length).toBe(1);
    expect(a.left + b.left).toBe(1);
    expect((await history(s.deps, "monitor")).length).toBe(1);
  });

  it("a failing job never stops the others or the tick: it is one failed run and one fixed line, keeps its claim, and runs again at its next slot, not before", async () => {
    const s = await clocked();
    const { runs, runners } = stand({ "billing-sweep": "throw" });
    const errors: string[] = [];
    const r = await runTick(s.deps, runners, { maxJobs: 10, budget: null, log: () => {}, error: (l) => errors.push(l) });
    expect(r.ran.map((x) => [x.job, x.outcome])).toEqual([["billing-sweep", "failed"], ["storage-sweep", "ok"], ["audit-trim", "ok"], ["monitor", "ok"], ["direct-sweep", "ok"]]);
    expect(errors).toEqual(["tick: billing-sweep stopped on an unexpected error"]);
    for (const e of errors) expect(e).not.toContain("SECRET");
    expect((await history(s.deps, "billing-sweep"))[0]).toMatchObject({ outcome: "failed", summary: null, ended_at: T0 });
    // Not before its next slot (09:15 today): the tick at 09:00 tried again and at 09:14 leave it.
    s.set(T0 + 14 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs.filter((x) => x.job === "billing-sweep").length).toBe(1);
    s.set(T0 + 15 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs.filter((x) => x.job === "billing-sweep").length).toBe(2);
    // Its run is over: it is not left marked running.
    expect((await readSchedule(s.deps.db)).every((row) => row.running_since === null)).toBe(true);
  });

  it("with one job per tick: the longest overdue first, the Monitor first on a tie; the one left goes first at the next tick, so none waits for ever", async () => {
    const s = await clocked();
    // The Monitor and the clean-up last ran at 08:45, the billing sweep yesterday; the other two are not in play.
    const claimed: Record<ScheduledJob, number> = { monitor: T0 - 15 * MINUTE_MS, "direct-sweep": T0 - 15 * MINUTE_MS, "billing-sweep": T0 - 1, "storage-sweep": T0 + DAY, "audit-trim": T0 + DAY };
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [claimed[job]]);
    await setRow(s.deps, "monitor", "every_minutes = 15");
    const order: ScheduledJob[] = [];
    const { runners } = stand();
    const tickAt = async (t: number) => {
      s.set(t);
      const r = await runTick(s.deps, runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
      order.push(...r.ran.map((x) => x.job));
      return r;
    };
    // 09:00: the Monitor and the clean-up both missed 09:00 alone: a tie, the Monitor first.
    expect((await tickAt(T0)).left).toBe(1);
    // 09:15: the clean-up has missed 09:00 and 09:15, the Monitor only 09:15; the billing sweep's own slot is 09:15 too.
    await tickAt(T0 + 15 * MINUTE_MS);
    await tickAt(T0 + 30 * MINUTE_MS);
    await tickAt(T0 + 45 * MINUTE_MS);
    await tickAt(T0 + 60 * MINUTE_MS);
    await tickAt(T0 + 75 * MINUTE_MS);
    expect(order).toEqual(["monitor", "direct-sweep", "monitor", "billing-sweep", "direct-sweep", "monitor"]);
    // The daily job waited for two others, 30 minutes: it started at the second tick after its slot, so it was never late.
    expect((await history(s.deps, "billing-sweep"))[0].started_at).toBe(T0 + 45 * MINUTE_MS);
  });

  it("late: due and not started two ticks, and five minutes, after the first slot it missed; never while it runs; never while it is off", async () => {
    const s = await clocked();
    const [, billing] = await readSchedule(s.deps.db);
    const ran = { ...billing, claimed_slot: T0 - DAY + 15 * MINUTE_MS };
    const at = (t: number, row = ran) => stateOf(row, t);
    expect(at(T0 + 14 * MINUTE_MS)).toMatchObject({ due: false, late: false, next: T0 + 15 * MINUTE_MS });
    expect(at(T0 + 15 * MINUTE_MS)).toMatchObject({ due: true, late: false, firstMissed: T0 + 15 * MINUTE_MS, next: T0 + 30 * MINUTE_MS });
    expect(at(T0 + 15 * MINUTE_MS + LATE_MS - 1).late).toBe(false);
    expect(LATE_MS).toBe(35 * MINUTE_MS);
    expect(at(T0 + 15 * MINUTE_MS + LATE_MS)).toMatchObject({ due: true, late: true });
    // Three hours late, it is still due from 09:15, and tried at every tick.
    expect(at(T0 + 3 * HOUR + 15 * MINUTE_MS)).toMatchObject({ late: true, firstMissed: T0 + 15 * MINUTE_MS, next: T0 + 3 * HOUR + 30 * MINUTE_MS });
    expect(at(T0 + 3 * HOUR, { ...ran, running_since: T0 + 2 * HOUR })).toMatchObject({ running: true, late: false });
    expect(at(T0 + 3 * HOUR, { ...ran, enabled: 0 })).toEqual({ running: false, due: false, firstMissed: null, late: false, next: null });
    // A paused job is never claimed by the tick.
    await setRow(s.deps, "audit-trim", "enabled = 0");
    const { runs, runners } = stand();
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs.map((r) => r.job)).not.toContain("audit-trim");
  });

  it("a run cut off by its budget is queued for the next tick, where it goes on; a trial run is a trial, claims no slot and changes no schedule", async () => {
    const s = await clocked();
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [T0 + DAY]);
    await setRow(s.deps, "billing-sweep", "claimed_slot = NULL");
    const { runs, runners } = stand({ "billing-sweep": { warned: 3, more: 1 } });
    await runTick(s.deps, runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
    const row = (await readSchedule(s.deps.db)).find((r) => r.job === "billing-sweep")!;
    expect(row.run_queued_at).toBe(T0);
    expect(row.run_queued_by).toBeNull();
    s.set(T0 + 15 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
    expect(runs.map((r) => r.job)).toEqual(["billing-sweep", "billing-sweep"]);
    expect((await history(s.deps, "billing-sweep")).map((h) => h.started_by)).toEqual(["timer", "timer"]);
    // A trial: queued, run by the next tick as a trial, recorded as one.
    await setRow(s.deps, "billing-sweep", "run_queued_at = NULL, trial_queued_at = ?", [T0 + 16 * MINUTE_MS]);
    const before = (await readSchedule(s.deps.db)).find((r) => r.job === "billing-sweep")!.claimed_slot;
    s.set(T0 + 30 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
    expect(runs.at(-1)).toEqual({ job: "billing-sweep", trial: true });
    expect((await history(s.deps, "billing-sweep")).at(-1)).toMatchObject({ outcome: "trial", started_by: "trial" });
    expect((await readSchedule(s.deps.db)).find((r) => r.job === "billing-sweep")!).toMatchObject({ claimed_slot: before, trial_queued_at: null, running_since: null });
  });

  it("with a call budget, the job sees the tick's own calls, so the whole tick stays within SUBREQUEST_BUDGET: two calls with nothing due, four around one job", async () => {
    const s = await clocked();
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [T0 + DAY]);
    const idle = await runTick(s.deps, stand().runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
    expect(idle.calls).toBe(2);
    await setRow(s.deps, "audit-trim", "claimed_slot = NULL");
    let seenAtStart = -1;
    // A job that spends calls while its budget lets it, as every job's own code does.
    const greedy: JobRunner = async ({ deps, calls }) => {
      seenAtStart = calls!();
      while (calls!() + 1 <= SUBREQUEST_BUDGET) await deps.db.first("SELECT 1 AS x");
      return {};
    };
    const r = await runTick(s.deps, { "audit-trim": greedy }, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
    // The read, the tick's note, the claim and the record's start, and the call kept back for the end.
    expect(seenAtStart).toBe(4 + END_CALLS);
    expect(r.calls).toBe(SUBREQUEST_BUDGET);
  });

  it("on a database migration 0035 has not reached it runs nothing and says so in one line", async () => {
    const made = await makeDepsBefore((f) => f < "0035");
    const errors: string[] = [];
    const r = await runTick(made.deps, stand().runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, log: () => {}, error: (l) => errors.push(l) });
    expect(r).toEqual({ ready: false, ran: [], left: 0, calls: 1 });
    expect(errors).toEqual([TICK_NOT_READY]);
    expect(await jobsView(made.deps)).toBeNull();
  });
});

describe("a separate hosting command counts as its slot's run", () => {
  it("claims the first slot after it and records a run started by the timer, so a tick at that slot does not run it again and it is never late while its own cron line runs it", async () => {
    const s = await clocked();
    // The old daily cron line at 03:00: the billing sweep's next slot, 09:15 today, is taken.
    s.set(Date.UTC(2026, 10, 30, 3, 0));
    const started = await commandRunStarted(s.deps, "billing-sweep");
    expect(started).toBe(s.now());
    let row = (await readSchedule(s.deps.db)).find((r) => r.job === "billing-sweep")!;
    expect(row.claimed_slot).toBe(T0 + 15 * MINUTE_MS);
    expect(stateOf(row, s.now()).running).toBe(true);
    s.set(Date.UTC(2026, 10, 30, 3, 2));
    await commandRunEnded(s.deps, "billing-sweep", started, "ok", { warned: 1, more: 1 });
    expect(await history(s.deps, "billing-sweep")).toEqual([{ job: "billing-sweep", started_at: Date.UTC(2026, 10, 30, 3, 0), ended_at: Date.UTC(2026, 10, 30, 3, 2), outcome: "ok", started_by: "timer", summary: '{"warned":1,"more":1}' }]);
    row = (await readSchedule(s.deps.db)).find((r) => r.job === "billing-sweep")!;
    // Not queued again by a command's own stop at a cap, and no longer running.
    expect(row).toMatchObject({ running_since: null, run_queued_at: null });
    // The tick at 09:15 runs the other jobs, not the billing sweep; all day it is not late.
    const { runs, runners } = stand();
    s.set(T0 + 15 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs.map((r) => r.job)).not.toContain("billing-sweep");
    for (let t = T0; t < T0 + 18 * HOUR; t += HOUR) expect(stateOf(row, t).late).toBe(false);
  });

  it("never fails the command: on a database before migration 0035 it records nothing", async () => {
    const made = await makeDepsBefore((f) => f < "0035");
    const started = await commandRunStarted(made.deps, "monitor");
    expect(started).toBeNull();
    await commandRunEnded(made.deps, "monitor", started, "ok", { checks: 1 });
  });
});
