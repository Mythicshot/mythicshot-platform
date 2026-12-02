// The scheduled jobs (Plan 7c, migration 0037, src/jobs.ts, src/tick.ts) on both configurations:
// the schedule and the run record as stored, and the tick's rules: a slot never runs twice, a failing
// job never stops the others, each job keeps to its budget, the per-tick choice, late, a failed job
// running again at its next slot, and a separate hosting command counting as its slot's run. The jobs
// here are stand-ins that note their calls; the real jobs' runners are pinned in their own files
// (test/jobs-worker.test.ts, test/node-tick-command.test.ts).
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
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
  queueRun,
  readSchedule,
  setSchedule,
  startJobs,
  startStatement,
  slotAfter,
  slotAtOrBefore,
  stateOf,
  summaryText,
  type Counts,
  type ScheduledJob,
} from "../src/jobs.ts";
import type { Deps } from "../src/ports.ts";
import { END_CALLS, TICK_NOT_READY, runTick, type JobRunner } from "../src/tick.ts";
import { LEASE_HOSTING_MS, LEASE_WORKER_MS, commandState, releaseStatements, tickStatement } from "../src/jobs.ts";

/** Monday 30 Nov 2026 09:00 UTC, on a quarter hour. */
const T0 = Date.UTC(2026, 10, 30, 9, 0);
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

/** Deps on a clock the test moves; the scheduled jobs started (as by an admin's Start) unless `started` is false. */
async function clocked(started = true) {
  const made = await makeDeps();
  let now = T0;
  made.deps.now = () => now;
  if (started) await made.deps.db.run("INSERT INTO job_tick (id, last_at, started_at) VALUES (1, ?, ?)", [T0 - 1, T0 - 1]);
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

describe("the schedule and the run record (migration 0037)", () => {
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
    for (const bad of ['{"to":"a@example.com"}', '{"key":"u/up_1/step-001.png"}', '{"name":"Acme Ltd"}', '{"id":"ws-1"}', "[1,2]", '"text"', `{"warned":${"1".repeat(700)}}`]) {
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
    // At 09:00 the Monitor and the clean-up are due; the daily jobs never ran, so their slot of now (yesterday's) is due too.
    // None ever took a slot: all count as the longest overdue, the Monitor first, then the longest since the slot it missed.
    expect(first.ran.map((r) => r.job)).toEqual(["monitor", "billing-sweep", "storage-sweep", "audit-trim", "direct-sweep"]);
    expect(runs.length).toBe(5);
    expect((await history(s.deps, "monitor"))).toEqual([{ job: "monitor", started_at: T0, ended_at: T0, outcome: "ok", started_by: "timer", summary: '{"checks":4}' }]);
    // The same tick tried again, and another a few minutes later in the same slots: nothing runs.
    expect((await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet })).ran).toEqual([]);
    s.set(T0 + 14 * MINUTE_MS);
    expect((await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet })).ran).toEqual([]);
    expect(runs.length).toBe(5);
    // The next quarter hour: the clean-up, whose slot ends first, then the billing sweep's own slot of 09:15.
    s.set(T0 + 15 * MINUTE_MS);
    expect((await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet })).ran.map((r) => r.job)).toEqual(["direct-sweep", "billing-sweep"]);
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
    expect(r.ran.map((x) => [x.job, x.outcome])).toEqual([["monitor", "ok"], ["billing-sweep", "failed"], ["storage-sweep", "ok"], ["audit-trim", "ok"], ["direct-sweep", "ok"]]);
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

  it("the Worker's order, simulated over 300 ticks every 5 minutes, one job each: every job runs in every one of its slots, none is ever late from waiting its turn, and none starves", async () => {
    // Each case: the Monitor every 15 minutes or every hour, the clean-up every 15 minutes, and the three daily jobs all at 09:15.
    const numbers: string[] = [];
    for (const monitorEvery of [15, 60]) {
      const s = await clocked();
      await setRow(s.deps, "monitor", "every_minutes = ?", [monitorEvery]);
      for (const job of ["billing-sweep", "storage-sweep", "audit-trim"] as const) await setRow(s.deps, job, "at_minute = 555");
      // As Start leaves them: every job's slot in progress taken.
      for (const row of await readSchedule(s.deps.db)) await setRow(s.deps, row.job, "claimed_slot = ?", [slotAtOrBefore(T0, row.every_minutes, row.at_minute)]);
      const runs: { job: ScheduledJob; at: number }[] = [];
      const runners: Partial<Record<ScheduledJob, JobRunner>> = {};
      for (const job of SCHEDULED_JOBS) runners[job] = async ({ deps }) => (runs.push({ job, at: deps.now() }), {});
      const TICKS = 300;
      let lateSeen = 0;
      for (let i = 1; i <= TICKS; i++) {
        const t = T0 + i * 5 * MINUTE_MS;
        s.set(t);
        await runTick(s.deps, runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, slotAt: t, ...quiet });
        for (const row of await readSchedule(s.deps.db)) if (stateOf(row, t).late) lateSeen += 1;
      }
      const end = T0 + TICKS * 5 * MINUTE_MS;
      for (const row of await readSchedule(s.deps.db)) {
        const mine = runs.filter((r) => r.job === row.job).map((r) => r.at);
        // Every slot that began after the start and ended by the last tick holds a run.
        let slots = 0;
        for (let slot = slotAfter(T0, row.every_minutes, row.at_minute); slotAfter(slot, row.every_minutes, row.at_minute) <= end; slot = slotAfter(slot, row.every_minutes, row.at_minute)) {
          slots += 1;
          const next = slotAfter(slot, row.every_minutes, row.at_minute);
          expect(mine.filter((at) => at >= slot && at < next).length, `${row.job} every ${row.every_minutes} min, the slot at ${new Date(slot).toISOString()}`).toBe(1);
        }
        numbers.push(`Monitor every ${monitorEvery}: ${row.job} ${mine.length} runs in ${slots} slots`);
      }
      expect(lateSeen, `Monitor every ${monitorEvery}`).toBe(0);
      // The daily jobs, all due at 09:15, start within LATE_MS of it.
      for (const job of ["billing-sweep", "storage-sweep", "audit-trim"]) {
        const at = runs.find((r) => r.job === job)!.at;
        expect(at - (T0 + 15 * MINUTE_MS), job).toBeLessThan(LATE_MS);
      }
    }
    console.log(numbers.join("\n"));
  }, 60_000);

  it("a job that never took a slot goes before every other, so it is never starved", async () => {
    const s = await clocked();
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [job === "audit-trim" ? null : T0 - 15 * MINUTE_MS]);
    await setRow(s.deps, "monitor", "every_minutes = 15");
    const { runs, runners } = stand();
    await runTick(s.deps, runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
    expect(runs.map((r) => r.job)).toEqual(["audit-trim"]);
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

  it("on a database migration 0037 has not reached it runs nothing and says so in one line", async () => {
    const made = await makeDepsBefore((f) => f < "0037");
    const errors: string[] = [];
    const r = await runTick(made.deps, stand().runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, log: () => {}, error: (l) => errors.push(l) });
    expect(r).toEqual({ ready: false, started: false, ran: [], left: 0, calls: 1 });
    expect(errors).toEqual([TICK_NOT_READY]);
    expect(await jobsView(made.deps)).toBeNull();
  });
});

describe("a deliberate start", () => {
  it("until the jobs are started, a tick notes that it ticked and runs nothing, on two calls", async () => {
    const s = await clocked(false);
    const { runs, runners } = stand();
    const r = await runTick(s.deps, runners, { maxJobs: 10, budget: SUBREQUEST_BUDGET, ...quiet });
    expect(r).toEqual({ ready: true, started: false, ran: [], left: 0, calls: 2 });
    expect(runs).toEqual([]);
    expect(await s.deps.db.first("SELECT last_at, started_at, started_by FROM job_tick")).toEqual({ last_at: T0, started_at: null, started_by: null });
  });

  it("Start needs a real timer: the last two ticks both within 40 minutes and at least 4 minutes apart; it is audited and takes each job's slot in progress only once half its period has passed", async () => {
    const s = await clocked(false);
    const admin = await seedAccount(s.deps, { username: "cowfee", admin: true });
    expect(await startJobs(s.deps, admin.userId)).toBe("no_tick");
    // One tick typed by hand: refused.
    s.set(T0 - 8 * MINUTE_MS);
    await runTick(s.deps, stand().runners, { maxJobs: 10, budget: null, ...quiet });
    expect(await startJobs(s.deps, admin.userId)).toBe("no_tick");
    // Two ticks two minutes apart: refused.
    s.set(T0 - 6 * MINUTE_MS);
    await runTick(s.deps, stand().runners, { maxJobs: 10, budget: null, ...quiet });
    expect(await startJobs(s.deps, admin.userId)).toBe("no_tick");
    // Two ticks a timer apart, but the earlier one more than 40 minutes ago: refused.
    s.set(T0 + 40 * MINUTE_MS);
    await runTick(s.deps, stand().runners, { maxJobs: 10, budget: null, ...quiet });
    expect(await startJobs(s.deps, admin.userId)).toBe("no_tick");
    // Two ticks 15 minutes apart, both recent: started.
    s.set(T0 + 55 * MINUTE_MS);
    await runTick(s.deps, stand().runners, { maxJobs: 10, budget: null, ...quiet });
    s.set(T0 + 7 * MINUTE_MS + HOUR);
    expect(await startJobs(s.deps, admin.userId)).toBe("started");
    expect(await startJobs(s.deps, admin.userId)).toBe("already");
    expect(await s.deps.db.first("SELECT started_at, started_by FROM job_tick")).toEqual({ started_at: T0 + 7 * MINUTE_MS + HOUR, started_by: admin.userId });
    expect(await s.deps.db.all("SELECT event, user_id FROM audit WHERE event = 'jobs_started'")).toEqual([{ event: "jobs_started", user_id: admin.userId }]);
    // 10:07: every job's slot in progress began less than half its period ago (the daily jobs' at 09:15, 09:30 and
    // 09:45 today) and nothing ran in it: none is taken, so the next tick runs each for its slot of today.
    const rows = await readSchedule(s.deps.db);
    expect(rows.map((r) => r.claimed_slot)).toEqual([null, null, null, null, null]);
    const { runs, runners } = stand();
    s.set(T0 + HOUR + 10 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs.map((r) => r.job)).toEqual(["monitor", "billing-sweep", "storage-sweep", "audit-trim", "direct-sweep"]);
    // Started at 23:00 instead, the daily jobs' slots of 09:15 to 09:45 are more than half a day past: taken, they run tomorrow.
    await s.deps.db.run("UPDATE job_tick SET started_at = NULL, started_by = NULL");
    await s.deps.db.run("UPDATE job_schedule SET claimed_slot = NULL");
    for (const t of [T0 + 13 * HOUR + 45 * MINUTE_MS, T0 + 14 * HOUR]) {
      s.set(t);
      await s.deps.db.run(tickStatement(t).sql, tickStatement(t).params);
    }
    expect(await startJobs(s.deps, admin.userId)).toBe("started");
    expect((await readSchedule(s.deps.db)).slice(1, 4).map((r) => r.claimed_slot)).toEqual([T0 + 15 * MINUTE_MS, T0 + 30 * MINUTE_MS, T0 + 45 * MINUTE_MS]);
  });
});

describe("a paused job really stops", () => {
  it("Run now queued, then paused: the next tick runs nothing, and pausing dropped what waited", async () => {
    const s = await clocked();
    const admin = await seedAccount(s.deps, { admin: true });
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [T0 + DAY]);
    expect(await queueRun(s.deps, admin.userId, "billing-sweep", "run")).toBe("queued");
    expect(await queueRun(s.deps, admin.userId, "billing-sweep", "trial")).toBe("queued");
    await setSchedule(s.deps, admin.userId, "billing-sweep", { enabled: false, every_minutes: 1440, at_minute: 555 });
    expect((await readSchedule(s.deps.db)).find((r) => r.job === "billing-sweep")).toMatchObject({ run_queued_at: null, run_queued_by: null, trial_queued_at: null, trial_queued_by: null });
    const { runs, runners } = stand();
    s.set(T0 + 15 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs).toEqual([]);
    // Run now of a paused job is refused; a trial run, which changes nothing, is taken and runs.
    expect(await queueRun(s.deps, admin.userId, "billing-sweep", "run")).toBe("paused");
    expect(await queueRun(s.deps, admin.userId, "billing-sweep", "trial")).toBe("queued");
    s.set(T0 + 30 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs).toEqual([{ job: "billing-sweep", trial: true }]);
    // A queued run left in the row by hand is not claimed while the job is off.
    await setRow(s.deps, "billing-sweep", "run_queued_at = ?", [T0]);
    s.set(T0 + 45 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs.length).toBe(1);
  });

  it("a run that stops at its budget is not queued again once the job is paused mid-way: it stops at the next tick", async () => {
    const s = await clocked();
    const admin = await seedAccount(s.deps, { admin: true });
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [job === "billing-sweep" ? T0 - DAY + 15 * MINUTE_MS : T0 + DAY]);
    let paused = false;
    const runs: string[] = [];
    const runners: Partial<Record<ScheduledJob, JobRunner>> = {
      "billing-sweep": async ({ deps }) => {
        runs.push("billing-sweep");
        // An admin pauses it while it runs.
        if (!paused) {
          paused = true;
          await setSchedule(deps, admin.userId, "billing-sweep", { enabled: false, every_minutes: 1440, at_minute: 555 });
        }
        return { warned: 3, more: 1 };
      },
    };
    s.set(T0 + 15 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
    expect((await readSchedule(s.deps.db)).find((r) => r.job === "billing-sweep")!.run_queued_at).toBeNull();
    s.set(T0 + 20 * MINUTE_MS);
    await runTick(s.deps, runners, { maxJobs: 1, budget: SUBREQUEST_BUDGET, ...quiet });
    expect(runs).toEqual(["billing-sweep"]);
  });

  it("since when a job is paused is kept through a later change of its schedule", async () => {
    const s = await clocked();
    const admin = await seedAccount(s.deps, { admin: true });
    await setSchedule(s.deps, admin.userId, "audit-trim", { enabled: false, every_minutes: 1440, at_minute: 585 });
    s.set(T0 + DAY);
    await setSchedule(s.deps, admin.userId, "audit-trim", { enabled: false, every_minutes: 720, at_minute: 585 });
    expect((await readSchedule(s.deps.db)).find((r) => r.job === "audit-trim")).toMatchObject({ paused_at: T0, paused_by: admin.userId, changed_at: T0 + DAY });
    await setSchedule(s.deps, admin.userId, "audit-trim", { enabled: true, every_minutes: 720, at_minute: 585 });
    expect((await readSchedule(s.deps.db)).find((r) => r.job === "audit-trim")).toMatchObject({ paused_at: null, paused_by: null });
  });
});

describe("a run that never ended", () => {
  it("is recorded as failed, as one that did not finish, at the next tick after the lease (2 hours on the Worker, 6 on the hosting), and its job runs again", async () => {
    const s = await clocked();
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [T0 + DAY]);
    // The clean-up started at 06:00 and its process was stopped.
    const started = T0 - 3 * 3_600_000;
    await s.deps.db.run(startStatement("direct-sweep", started, "timer").sql, startStatement("direct-sweep", started, "timer").params);
    await setRow(s.deps, "direct-sweep", "running_since = ?, claimed_slot = ?", [started, started]);
    const { runs, runners } = stand();
    // On the hosting, three hours is within its lease: it still holds.
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs).toEqual([]);
    expect(LEASE_HOSTING_MS).toBe(6 * HOUR);
    expect(LEASE_WORKER_MS).toBe(2 * HOUR);
    // On the Worker it is past the lease.
    await runTick(s.deps, runners, { maxJobs: 10, budget: SUBREQUEST_BUDGET, leaseMs: LEASE_WORKER_MS, ...quiet });
    expect((await history(s.deps, "direct-sweep"))[0]).toEqual({ job: "direct-sweep", started_at: started, ended_at: T0, outcome: "failed", started_by: "timer", summary: '{"unfinished":1}' });
    expect(runs.map((r) => r.job)).toEqual(["direct-sweep"]);
  });

  it("a mark a minute ahead of the clock holds; a mark a day ahead (the clock went back) is released at once", async () => {
    const s = await clocked();
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [T0 + DAY]);
    await setRow(s.deps, "direct-sweep", "running_since = ?, claimed_slot = ?", [T0 + 60_000, T0 - 15 * MINUTE_MS]);
    expect(stateOf((await readSchedule(s.deps.db)).find((r) => r.job === "direct-sweep")!, T0).running).toBe(true);
    const held = stand();
    await runTick(s.deps, held.runners, { maxJobs: 10, budget: null, ...quiet });
    expect(held.runs).toEqual([]);
    expect((await readSchedule(s.deps.db)).find((r) => r.job === "direct-sweep")!.running_since).toBe(T0 + 60_000);
    const ahead = T0 + DAY;
    await s.deps.db.run(startStatement("direct-sweep", ahead, "timer").sql, startStatement("direct-sweep", ahead, "timer").params);
    await setRow(s.deps, "direct-sweep", "running_since = ?, claimed_slot = ?", [ahead, T0 - 15 * MINUTE_MS]);
    expect(stateOf((await readSchedule(s.deps.db)).find((r) => r.job === "direct-sweep")!, T0).running).toBe(false);
    const { runs, runners } = stand();
    await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    expect(runs.map((r) => r.job)).toEqual(["direct-sweep"]);
    expect((await history(s.deps, "direct-sweep")).find((h) => h.started_at === ahead)).toMatchObject({ ended_at: ahead, outcome: "failed", summary: '{"unfinished":1}' });
  });

  it("an overlapping tick that read its time before another tick claimed a job never releases that live run, and starts no second run beside it", async () => {
    const s = await clocked();
    for (const job of SCHEDULED_JOBS) await setRow(s.deps, job, "claimed_slot = ?", [job === "audit-trim" ? T0 - 2 * DAY + 45 * MINUTE_MS : T0 + DAY]);
    // Tick B starts first, at 09:00, and is held at its read of the schedule.
    let releaseRead!: () => void;
    const readHeld = new Promise<void>((r) => (releaseRead = r));
    const realAll = s.deps.db.all.bind(s.deps.db);
    let holdNext = true;
    const depsB: typeof s.deps = { ...s.deps, db: { ...s.deps.db, all: async (sql: string, params?: (string | number | null)[]) => {
      if (holdNext && sql.includes("FROM job_schedule")) {
        holdNext = false;
        await readHeld;
      }
      return realAll(sql, params);
    } } as typeof s.deps.db };
    const ran: string[] = [];
    let finishA!: () => void;
    const aHeld = new Promise<void>((r) => (finishA = r));
    const runners: Partial<Record<ScheduledJob, JobRunner>> = { "audit-trim": async () => {
      ran.push("audit-trim");
      if (ran.length === 1) await aHeld;
      return {};
    } };
    const tickB = runTick(depsB, runners, { maxJobs: 10, budget: null, ...quiet });
    await new Promise((r) => setTimeout(r, 20));
    // Tick A, a second later, claims the trim and starts it; it is still running.
    s.set(T0 + 1000);
    const tickA = runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
    await new Promise((r) => setTimeout(r, 20));
    expect(ran).toEqual(["audit-trim"]);
    // Tick B goes on: A's run is not released, and no second run starts.
    releaseRead();
    await tickB;
    expect(ran).toEqual(["audit-trim"]);
    expect((await readSchedule(s.deps.db)).find((r) => r.job === "audit-trim")!.running_since).toBe(T0 + 1000);
    expect((await history(s.deps, "audit-trim")).map((h) => h.outcome)).toEqual([null]);
    finishA();
    await tickA;
    expect((await history(s.deps, "audit-trim")).map((h) => h.outcome)).toEqual(["ok"]);
  });

  it("the release itself holds only while the mark is still the stale one it read (compare and set)", async () => {
    const s = await clocked();
    const stale = T0 - 7 * HOUR;
    await setRow(s.deps, "direct-sweep", "running_since = ?", [stale]);
    const rows = await readSchedule(s.deps.db);
    // Another run took the job meanwhile: a fresh mark.
    await setRow(s.deps, "direct-sweep", "running_since = ?", [T0]);
    await s.deps.db.batch(releaseStatements(rows, T0, LEASE_HOSTING_MS));
    expect((await readSchedule(s.deps.db)).find((r) => r.job === "direct-sweep")!.running_since).toBe(T0);
  });
});

describe("the switch from the separate commands to the tick", () => {
  // Two full days across a Start, the tick every 15 minutes (it only notes itself before the Start), the old lines
  // of the daily jobs at one time of day and the Monitor's at :07. A run counts for the slot nearest to it.
  for (const line of [[4, 17], [9, 13], [9, 17], [23, 50]] as const) {
    for (const startAt of [[3, 0], [9, 14], [9, 16], [12, 0], [23, 55]] as const) {
      it(`old lines at ${line[0]}:${String(line[1]).padStart(2, "0")} UTC, Start at ${startAt[0]}:${String(startAt[1]).padStart(2, "0")}: every job runs exactly once in each of its slots, never none, never twice`, async () => {
        const s = await clocked(false);
        const admin = await seedAccount(s.deps, { admin: true });
        const runs: { job: ScheduledJob; at: number }[] = [];
        const runners: Partial<Record<ScheduledJob, JobRunner>> = {};
        for (const job of SCHEDULED_JOBS) runners[job] = async ({ deps }) => (runs.push({ job, at: deps.now() }), {});
        const begin = Date.UTC(2026, 10, 29, 0, 0);
        const startTime = Date.UTC(2026, 10, 30, startAt[0], startAt[1]);
        const end = Date.UTC(2026, 11, 2, 0, 0);
        const events: { at: number; what: string }[] = [];
        for (let t = begin; t < end; t += 15 * MINUTE_MS) events.push({ at: t, what: "tick" });
        for (let d = 0; d < 3; d++) events.push({ at: begin + d * DAY + (line[0] * 60 + line[1]) * MINUTE_MS, what: "daily" });
        for (let h = 0; h < 72; h++) events.push({ at: begin + h * HOUR + 7 * MINUTE_MS, what: "monitor" });
        events.push({ at: startTime + 1, what: "start" });
        events.sort((a, b) => a.at - b.at);
        const oldLine = async (job: ScheduledJob) => {
          const state = await commandState(s.deps.db, s.now());
          if (state.started && !state.timerStopped) return;
          const started = await commandRunStarted(s.deps, job);
          runs.push({ job, at: s.now() });
          await commandRunEnded(s.deps, job, started, "ok", {});
        };
        for (const e of events) {
          s.set(e.at);
          if (e.what === "tick") await runTick(s.deps, runners, { maxJobs: 10, budget: null, ...quiet });
          else if (e.what === "start") expect(await startJobs(s.deps, admin.userId)).toBe("started");
          else if (e.what === "monitor") await oldLine("monitor");
          else for (const job of ["billing-sweep", "storage-sweep", "audit-trim"] as const) await oldLine(job);
        }
        for (const row of await readSchedule(s.deps.db)) {
          const half = (row.every_minutes * MINUTE_MS) / 2;
          // The clean-up has no old line: its slots count from the Start. The others' from the first full day.
          const from = row.job === "direct-sweep" ? slotAfter(startTime, row.every_minutes, row.at_minute) : slotAfter(begin + DAY, row.every_minutes, row.at_minute);
          for (let slot = from; slot + half < end - 15 * MINUTE_MS; slot = slotAfter(slot, row.every_minutes, row.at_minute)) {
            const mine = runs.filter((r) => r.job === row.job && r.at >= slot - half && r.at < slot + half);
            expect(mine.length, `${row.job}, the slot at ${new Date(slot).toISOString()}`).toBe(1);
          }
        }
      });
    }
  }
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

  it("never fails the command: on a database before migration 0037 it records nothing", async () => {
    const made = await makeDepsBefore((f) => f < "0037");
    const started = await commandRunStarted(made.deps, "monitor");
    expect(started).toBeNull();
    await commandRunEnded(made.deps, "monitor", started, "ok", { checks: 1 });
  });
});
