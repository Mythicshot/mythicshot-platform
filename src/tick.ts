// The tick (Plan 7c): ONE function both runtimes call every 15 minutes, the Worker from its Cron
// Trigger (src/cloudflare/entry.ts) and the hosting from its one cron line (`tick`, src/node/admin.ts).
// It reads the schedule (src/jobs.ts) and runs what is due. No platform API.
//
// Until an admin starts the scheduled jobs (src/jobs.ts, startJobs), a tick only notes that it ran and
// runs nothing: the hosting's separate commands still run each job then. Once started, the rules:
// - A job never runs twice for one slot: each run is claimed in one statement (claimRun) that holds
//   only while the slot is still due and no run of the job goes on, so two ticks that overlap, or a
//   tick that is tried again, start it once.
// - A job that throws is one failed run and one fixed line; the next job still runs and the tick
//   itself goes on to the end.
// - Each job keeps to its own budget: the runner is the job's existing code with its existing limits;
//   with a call budget (the Worker) the tick's own calls count on the same meter, and END_CALLS are
//   kept back for the run's end, so a whole tick stays within SUBREQUEST_BUDGET.
// - `maxJobs` bounds the jobs one tick starts: the Worker starts one (src/cloudflare/entry.ts says
//   why), the hosting every one that is due. The order is candidatesOf's: the longest overdue first,
//   the Monitor first on a tie.
// - A run cut off by its budget (its counts say `more`) is queued for the next tick, so a daily
//   sweep that ran out of calls goes on 15 minutes later rather than the next day.
// - A failed run keeps its claim: it runs again at its next slot.
// - A run whose mark no longer holds (it never ended within the lease, or the clock went back past it)
//   is recorded as failed, as one that did not finish, and its job is free again.
// - The slot is read from `slotAt` (the Worker's scheduled time), the runs' times from the clock.
import { metered } from "./budget.ts";
import { RUNNING_STALE_MS, candidatesOf, claimRun, endStatements, holds, isBeforeJobs, readState, releaseStatements, startStatement, tickStatement, type Counts, type ScheduledJob } from "./jobs.ts";
import type { Deps } from "./ports.ts";

/** What a job's runner is given: deps on the tick's meter, whether this is a trial run (it must change nothing), the calls made so far (with a budget), and where its lines go. */
export type RunnerContext = { deps: Deps; trial: boolean; calls: (() => number) | undefined; log: (line: string) => void };
/** One job's run: its counts (src/jobs.ts, SUMMARY_KEYS); it throws for a run that failed. */
export type JobRunner = (ctx: RunnerContext) => Promise<Counts>;

/** The calls kept back for a run's end (one batch). */
export const END_CALLS = 1;
/** With a call budget, how many claims one tick tries at most (each that another tick won costs one call). */
export const CLAIMS_TRIED = 3;

export type TickOptions = {
  /** The most jobs this tick starts. */
  maxJobs: number;
  /** The call budget of one invocation (the Worker), or null for none (the hosting). */
  budget: number | null;
  /** The time the slots are read at: the Worker's scheduled time. Absent: the clock. */
  slotAt?: number;
  /** The lease of a run's mark (src/jobs.ts): LEASE_WORKER_MS on the Worker; absent, the hosting's. */
  leaseMs?: number;
  log?: (line: string) => void;
  error?: (line: string) => void;
};

export type TickResult = {
  /** False on a database migration 0037 has not reached: nothing ran. */
  ready: boolean;
  /** False until an admin started the scheduled jobs: the tick was noted and nothing ran. */
  started: boolean;
  ran: { job: ScheduledJob; kind: "run" | "trial"; outcome: "ok" | "failed" | "trial" }[];
  /** Jobs that were due and left for a later tick (over maxJobs, or claimed by another tick). */
  left: number;
  calls: number;
};

/** The line for a database without the schedule. Fixed text. */
export const TICK_NOT_READY = "tick: the schedule table is missing: apply the migrations";

/** Runs what is due at the clock of `deps`. Never throws for a job's failure; see the rules above. */
export async function runTick(deps: Deps, runners: Partial<Record<ScheduledJob, JobRunner>>, opts: TickOptions): Promise<TickResult> {
  const log = opts.log ?? ((l: string) => console.log(l));
  const error = opts.error ?? ((l: string) => console.error(l));
  const meter = metered(deps);
  const d = meter.deps;
  const lease = opts.leaseMs ?? RUNNING_STALE_MS;
  let state;
  try {
    state = await readState(d.db);
  } catch (err) {
    if (!isBeforeJobs(err)) throw err;
    error(TICK_NOT_READY);
    return { ready: false, started: false, ran: [], left: 0, calls: meter.calls() };
  }
  // The time is read after the schedule: a mark another tick set meanwhile is never ahead of it.
  const now = d.now();
  const slotNow = opts.slotAt ?? now;
  const tick = tickStatement(now);
  try {
    await d.db.run(tick.sql, tick.params);
  } catch {
    error("tick: when it ran could not be noted");
  }
  if (state.startedAt === null) return { ready: true, started: false, ran: [], left: 0, calls: meter.calls() };
  let rows = state.rows;
  const release = releaseStatements(rows, now, lease);
  if (release.length > 0) {
    try {
      await d.db.batch(release);
      rows = rows.map((r) => (r.running_since !== null && !holds(r.running_since, now, lease) ? { ...r, running_since: null } : r));
    } catch {
      error("tick: a run that did not finish could not be released");
    }
  }
  const candidates = candidatesOf(rows, slotNow, lease).filter((c) => runners[c.job] !== undefined);
  const result: TickResult = { ready: true, started: true, ran: [], left: 0, calls: 0 };
  let tried = 0;
  for (const c of candidates) {
    if (result.ran.length >= opts.maxJobs || (opts.budget !== null && tried >= CLAIMS_TRIED)) {
      result.left += 1;
      continue;
    }
    tried += 1;
    const startedAt = d.now();
    let claimed = false;
    try {
      claimed = await claimRun(d.db, c, startedAt, rows, slotNow, lease);
    } catch {
      error(`tick: ${c.job} could not be claimed`);
    }
    if (!claimed) {
      result.left += 1;
      continue;
    }
    try {
      const s = startStatement(c.job, startedAt, c.startedBy);
      await d.db.run(s.sql, s.params);
    } catch {
      error(`tick: ${c.job}: its run could not be recorded`);
    }
    const trial = c.kind === "trial";
    const budget = opts.budget;
    const calls = budget === null ? undefined : () => meter.calls() + END_CALLS;
    let outcome: "ok" | "failed" | "trial";
    let counts: Counts | null;
    try {
      counts = await runners[c.job]!({ deps: d, trial, calls, log });
      outcome = trial ? "trial" : "ok";
    } catch {
      counts = null;
      outcome = "failed";
      // Fixed text only: the error could carry anything a back end put in its message.
      error(`tick: ${c.job} stopped on an unexpected error`);
    }
    try {
      await d.db.batch(endStatements(c.job, startedAt, { outcome, counts, at: d.now() }));
    } catch {
      error(`tick: ${c.job}: the end of its run could not be recorded`);
    }
    result.ran.push({ job: c.job, kind: c.kind, outcome });
  }
  result.calls = meter.calls();
  return result;
}
