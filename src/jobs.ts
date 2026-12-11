// The scheduled jobs (Plan 7c, migration 0037): what the service runs by the clock, its schedule,
// and the record of each run, for the tick (src/tick.ts) and the Admin page's "Scheduled jobs"
// card (src/jobs-api.ts, src/dash/admin-jobs.ts). No platform API.
//
// The schedule is a row per job: on or off, how often (every_minutes), and for the daily jobs the
// minute of the UTC day its slots are counted from (at_minute). A job's slots are every time
// at_minute + k * every_minutes minutes after a UTC midnight; every choice divides a day, so they are
// the same every day. Times are UTC here and in the database; the page shows them in the viewer's
// own time zone.
//
// A job is due when it is on and its newest claimed slot is older than the slot now is in, or when
// "Run now" queued it. A run claims its slot in ONE statement (claimRun), which also marks the job as
// running, so two ticks that overlap, or a tick that is tried again, never run one slot twice. A job
// is late when it is due and has not started LATE_MS after the first slot it missed: two ticks, and a
// few minutes for the second to start. A failed run keeps its claim: it runs again at its next slot.
//
// Each run writes a row of job_history with a summary of COUNTS only (summaryText): a JSON object of
// whole numbers under the job's own keys (SUMMARY_KEYS), never a workspace's name or id, an address or
// a file key. The newest RUNS_KEPT rows per job are kept.
import { monitorNotices } from "./monitor-checks.ts";
import { actorNameFrom, auditStatement, type AuditEvent } from "./audit.ts";
import type { Db, Deps, Stmt } from "./ports.ts";

export const SCHEDULED_JOBS = ["monitor", "billing-sweep", "storage-sweep", "audit-trim", "direct-sweep"] as const;
export type ScheduledJob = (typeof SCHEDULED_JOBS)[number];

/** True for one of the scheduled jobs' names. */
export function isScheduledJob(x: unknown): x is ScheduledJob {
  return typeof x === "string" && (SCHEDULED_JOBS as readonly string[]).includes(x);
}

export const MINUTE_MS = 60_000;
/** How often the tick runs: every 15 minutes, on the quarter hour (the Worker's cron `*\/15 * * * *`, the hosting's one cron line). */
export const TICK_MINUTES = 15;
export const TICK_MS = TICK_MINUTES * MINUTE_MS;
/** A due job that has not started this long after the first slot it missed is late: two ticks, and five minutes for the second to start. */
export const LATE_MS = 2 * TICK_MS + 5 * MINUTE_MS;
/**
 * The lease of a run's mark: a run that never said it ended (its process was stopped) stops holding its
 * job after this long, and the next tick records it as failed. Two hours on the Worker, whose runs end
 * with their invocation; six on the hosting, where a run has no call limit (a large audit trim or
 * clean-up may take long).
 */
export const LEASE_WORKER_MS = 2 * 3_600_000;
export const LEASE_HOSTING_MS = 6 * 3_600_000;
/** The lease where none is given: the hosting's, the longer. */
export const RUNNING_STALE_MS = LEASE_HOSTING_MS;
/** A mark this far ahead of the clock still holds (clocks differ, a tick reads its time late); beyond it, the clock went back and it holds nothing. */
export const AHEAD_TOLERANCE_MS = 15 * MINUTE_MS;
/** The runs kept per job, the newest. */
export const RUNS_KEPT = 50;
/** The runs "Past runs" lists, the newest. */
export const RUNS_LISTED = 10;

/** How often each job may run, in minutes, in the order the page offers them (the first is the default for the sweeps and the trim). */
export const JOB_CHOICES: Readonly<Record<ScheduledJob, readonly number[]>> = {
  monitor: [15, 30, 60, 180, 360],
  "billing-sweep": [1440, 720, 360],
  "storage-sweep": [1440, 720, 360],
  "audit-trim": [1440, 720, 360],
  "direct-sweep": [15, 30, 60],
};

/** The defaults of Plan 7c, as migration 0037 seeds them. */
export const JOB_DEFAULTS: Readonly<Record<ScheduledJob, { every: number; at: number }>> = {
  monitor: { every: 60, at: 0 },
  "billing-sweep": { every: 1440, at: 555 },
  "storage-sweep": { every: 1440, at: 570 },
  "audit-trim": { every: 1440, at: 585 },
  "direct-sweep": { every: 15, at: 0 },
};

/** The Monitor can never be turned off: nothing else would report a stopped job. */
export function canPause(job: ScheduledJob): boolean {
  return job !== "monitor";
}

/** The daily jobs have an "At"; the Monitor and the upload clean-up start on the grid from UTC midnight. */
export function hasAt(job: ScheduledJob): boolean {
  return job === "billing-sweep" || job === "storage-sweep" || job === "audit-trim";
}

/** Every job but the Monitor has a dry run, which a trial run uses. */
export function hasTrial(job: ScheduledJob): boolean {
  return job !== "monitor";
}

/**
 * The counts a run's summary may hold, per job. `more`: it stopped at its budget and goes on at the next
 * tick. `unfinished`: it never said it ended within RUNNING_STALE_MS, and the tick recorded it failed.
 */
export const SUMMARY_KEYS: Readonly<Record<ScheduledJob, readonly string[]>> = {
  monitor: ["checks", "failed", "warnings", "mails", "not_sent", "busy", "unfinished"],
  "billing-sweep": ["looked", "warned", "not_sent", "waiting", "unconfirmed", "would_warn", "started", "removed", "in_progress", "stopped", "would_remove", "accounts_removed", "would_remove_accounts", "kept_off_clock", "restarted", "removal_off", "held", "capped", "billing_off", "mail_off", "busy", "more", "unfinished"],
  "storage-sweep": ["looked", "sent", "not_sent", "waiting", "unconfirmed", "would_send", "mail_off", "more", "unfinished"],
  "audit-trim": ["removed", "would_remove", "off", "refused", "bad_setting", "bad_admin_setting", "keep_days", "admin_keep_days", "no_room", "more", "unfinished"],
  "direct-sweep": ["removed", "would_remove", "failed", "more", "unfinished"],
};

/** A run's counts: whole numbers under the job's own keys. */
export type Counts = Record<string, number>;

/** The largest count a summary holds; more is written as this. */
const MAX_COUNT = 1_000_000_000;

/** The one refusal for a summary that must not be recorded. Fixed text: it never repeats the value. */
function refuse(): never {
  throw new Error("jobs: a summary that must not be recorded");
}

/**
 * A run's summary as stored: a JSON object of whole numbers, its keys from SUMMARY_KEYS[job] in that
 * order, a zero left out. Throws for anything else (another key, a value that is not a whole number
 * from 0), so a mistake in a caller fails loudly in its tests instead of putting a name in the database.
 */
export function summaryText(job: ScheduledJob, counts: Counts): string {
  if (counts === null || typeof counts !== "object" || Array.isArray(counts)) refuse();
  const proto: unknown = Object.getPrototypeOf(counts);
  if (proto !== Object.prototype && proto !== null) refuse();
  const keys = SUMMARY_KEYS[job];
  for (const [k, v] of Object.entries(counts)) {
    if (!keys.includes(k)) refuse();
    if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 0) refuse();
  }
  const out: Counts = {};
  for (const k of keys) {
    const v = counts[k];
    if (v !== undefined && v > 0) out[k] = Math.min(v, MAX_COUNT);
  }
  return JSON.stringify(out);
}

/** A stored summary read back: only whole numbers under the job's keys survive. */
export function countsOf(job: ScheduledJob, text: string | null): Counts | null {
  if (text === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Counts = {};
  for (const k of SUMMARY_KEYS[job]) {
    const n = (v as Record<string, unknown>)[k];
    if (typeof n === "number" && Number.isSafeInteger(n) && n > 0) out[k] = n;
  }
  return out;
}

// ---- Slots ----

/** The slot `t` is in: the newest slot at or before `t` of a job run every `every` minutes from minute `at` of the UTC day. */
export function slotAtOrBefore(t: number, every: number, at: number): number {
  const offset = at % every;
  const minutes = Math.floor(t / MINUTE_MS);
  return (Math.floor((minutes - offset) / every) * every + offset) * MINUTE_MS;
}

/** The first slot strictly after `t`. */
export function slotAfter(t: number, every: number, at: number): number {
  return slotAtOrBefore(t, every, at) + every * MINUTE_MS;
}

/** The next tick after `t`: the next quarter hour. */
export function nextTick(t: number): number {
  return slotAfter(t, TICK_MINUTES, 0);
}

// ---- The schedule ----

export type ScheduleRow = {
  job: ScheduledJob;
  enabled: number;
  every_minutes: number;
  at_minute: number;
  changed_by: string | null;
  changed_at: number | null;
  paused_at: number | null;
  paused_by: string | null;
  claimed_slot: number | null;
  running_since: number | null;
  run_queued_at: number | null;
  run_queued_by: string | null;
  trial_queued_at: number | null;
  trial_queued_by: string | null;
};

const SCHEDULE_COLUMNS = "job, enabled, every_minutes, at_minute, changed_by, changed_at, paused_at, paused_by, claimed_slot, running_since, run_queued_at, run_queued_by, trial_queued_at, trial_queued_by";

/** The schedule and the site-wide state: when the tick last ran, and when the jobs were started (null: not yet). */
export type ScheduleState = { rows: ScheduleRow[]; tickAt: number | null; startedAt: number | null };

/** Every job's row, in SCHEDULED_JOBS order, with the tick's row. One call. Throws on a database migration 0037 has not reached (isBeforeJobs). */
export async function readSchedule(db: Pick<Db, "all">): Promise<ScheduleRow[]> {
  return (await readState(db)).rows;
}

/** readSchedule with when the tick last ran and when the jobs were started. One call. */
export async function readState(db: Pick<Db, "all">): Promise<ScheduleState> {
  const rows = await db.all<ScheduleRow & { tick_at: number | null; started_at: number | null }>(
    `SELECT ${SCHEDULE_COLUMNS}, (SELECT t.last_at FROM job_tick t WHERE t.id = 1) AS tick_at, (SELECT t.started_at FROM job_tick t WHERE t.id = 1) AS started_at FROM job_schedule`,
  );
  const first = rows[0];
  return {
    rows: byJobOrder(rows.filter((r) => isScheduledJob(r.job)).map(({ tick_at: _t, started_at: _s, ...r }) => r)),
    tickAt: first?.tick_at ?? null,
    startedAt: first?.started_at ?? null,
  };
}

/**
 * What a separate command needs to know: whether the scheduled jobs were started, and whether the timer
 * stopped since (no tick for TICK_STOPPED_MS, so the command runs its job after all). One call. On a
 * database without the schedule: not started. On any other error, `unreadable`: the command runs
 * nothing and says it could not tell (it never guesses either way).
 */
export async function commandState(db: Pick<Db, "first">, now: number): Promise<{ started: boolean; timerStopped: boolean; unreadable: boolean }> {
  try {
    const t = await db.first<{ started_at: number | null; last_at: number | null }>("SELECT started_at, last_at FROM job_tick WHERE id = 1");
    const started = t !== null && t.started_at !== null;
    return { started, timerStopped: started && (t!.last_at === null || now - t!.last_at >= TICK_STOPPED_MS), unreadable: false };
  } catch (err) {
    if (isBeforeJobs(err)) return { started: false, timerStopped: false, unreadable: false };
    return { started: false, timerStopped: false, unreadable: true };
  }
}

function byJobOrder<T extends { job: ScheduledJob }>(rows: T[]): T[] {
  return [...rows].sort((a, b) => SCHEDULED_JOBS.indexOf(a.job) - SCHEDULED_JOBS.indexOf(b.job));
}

const BEFORE_JOBS = /(?:^|: )no such table: (?:main\.)?job_(?:schedule|history|tick)(?:$|:| at offset )/;

/** True for the failure of a statement on a database migration 0037 has not reached, as both runtimes write it. */
export function isBeforeJobs(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (BEFORE_JOBS.test(e.message)) return true;
  }
  return false;
}

/**
 * Whether a run's mark still holds at `now`: set no longer ago than the lease, and no further ahead of
 * the clock than AHEAD_TOLERANCE_MS. A mark further ahead (the clock went back) holds nothing, so it
 * never blocks a job longer than the lease and the tolerance.
 */
export function holds(runningSince: number | null, now: number, lease: number = RUNNING_STALE_MS): boolean {
  return runningSince !== null && runningSince <= now + AHEAD_TOLERANCE_MS && runningSince > now - lease;
}

/** What a job's row means at `now`. */
export type JobState = {
  /** Running just now (holds). */
  running: boolean;
  /** On, and its slot of now not run yet. */
  due: boolean;
  /** The first slot it missed, while due. */
  firstMissed: number | null;
  /** Due, not running, and not started LATE_MS after the first slot it missed. */
  late: boolean;
  /** When it runs next: the next tick while due or queued, else its next slot; null while off. */
  next: number | null;
};

export function stateOf(row: ScheduleRow, now: number, lease: number = RUNNING_STALE_MS): JobState {
  const running = holds(row.running_since, now, lease);
  const current = slotAtOrBefore(now, row.every_minutes, row.at_minute);
  const due = row.enabled === 1 && (row.claimed_slot === null || row.claimed_slot < current);
  const firstMissed = !due ? null : row.claimed_slot === null ? current : slotAfter(row.claimed_slot, row.every_minutes, row.at_minute);
  const late = due && !running && firstMissed !== null && now - firstMissed >= LATE_MS;
  const queued = row.run_queued_at !== null || row.trial_queued_at !== null;
  const next = row.enabled !== 1 ? (row.trial_queued_at !== null ? nextTick(now) : null) : due || queued ? nextTick(now) : slotAfter(Math.max(row.claimed_slot ?? 0, now), row.every_minutes, row.at_minute);
  return { running, due, firstMissed, late, next };
}

/** One thing the tick may start: a job's run (by its slot or by Run now), or its trial run. */
export type Candidate = { job: ScheduledJob; kind: "run" | "trial"; startedBy: "timer" | "manual" | "trial"; deadline: number; overdue: number };

/**
 * What is due at `now`, in the order the tick takes it:
 * 1. a job that never took a slot, as the longest overdue of all, so it is never starved;
 * 2. then the soonest deadline: the moment the job would miss its slot (the next slot after the one it
 *    missed) or turn late (LATE_MS after it), whichever comes first; Run now and a trial run have
 *    LATE_MS from when they were asked;
 * 3. on the same deadline the Monitor first, then the longest since its first missed slot, then the jobs
 *    in SCHEDULED_JOBS order, a run before a trial.
 * Only a job that is on may run (a trial run changes nothing, so a paused job may have one). A job
 * running just now is left out.
 */
export function candidatesOf(rows: readonly ScheduleRow[], now: number, lease: number = RUNNING_STALE_MS): Candidate[] {
  const out: Candidate[] = [];
  for (const row of rows) {
    const st = stateOf(row, now, lease);
    if (st.running) continue;
    if (row.enabled === 1 && (st.due || row.run_queued_at !== null)) {
      const fromSlot = st.firstMissed === null ? Infinity : Math.min(slotAfter(st.firstMissed, row.every_minutes, row.at_minute), st.firstMissed + LATE_MS);
      const fromAsk = row.run_queued_at === null ? Infinity : row.run_queued_at + LATE_MS;
      const never = row.claimed_slot === null && st.due;
      out.push({
        job: row.job,
        kind: "run",
        startedBy: row.run_queued_by !== null ? "manual" : "timer",
        deadline: never ? -Infinity : Math.min(fromSlot, fromAsk),
        overdue: st.firstMissed === null ? 0 : now - st.firstMissed,
      });
    }
    if (row.trial_queued_at !== null && hasTrial(row.job)) out.push({ job: row.job, kind: "trial", startedBy: "trial", deadline: row.trial_queued_at + LATE_MS, overdue: now - row.trial_queued_at });
  }
  const order = (j: ScheduledJob) => (j === "monitor" ? -1 : SCHEDULED_JOBS.indexOf(j));
  return out.sort((a, b) => (a.deadline === b.deadline ? 0 : a.deadline < b.deadline ? -1 : 1) || (a.job === "monitor" ? -1 : b.job === "monitor" ? 1 : 0) || b.overdue - a.overdue || order(a.job) - order(b.job) || (a.kind === "run" ? -1 : 1));
}

/** The SQL condition that no run of the job holds its mark: `?` is now - lease, `?` now + AHEAD_TOLERANCE_MS. */
const FREE_SQL = "(running_since IS NULL OR running_since <= ? OR running_since > ?)";

/**
 * Claims a candidate in ONE statement: the job is marked running (as of `startedAt`) only while no run
 * of it holds its mark, and a run takes its slot (the slot of `slotNow`) only while the job is on and
 * still due or queued. True when this caller claimed it; false when another tick did first, an admin
 * turned it off or changed it meanwhile, or it is running.
 */
export async function claimRun(db: Pick<Db, "run">, c: Pick<Candidate, "job" | "kind">, startedAt: number, rows: readonly ScheduleRow[], slotNow: number = startedAt, lease: number = RUNNING_STALE_MS): Promise<boolean> {
  const row = rows.find((r) => r.job === c.job);
  if (row === undefined) return false;
  if (c.kind === "trial") {
    const r = await db.run(`UPDATE job_schedule SET running_since = ?, trial_queued_at = NULL, trial_queued_by = NULL WHERE job = ? AND trial_queued_at IS NOT NULL AND ${FREE_SQL}`, [startedAt, c.job, startedAt - lease, startedAt + AHEAD_TOLERANCE_MS]);
    return r.changes === 1;
  }
  const current = slotAtOrBefore(slotNow, row.every_minutes, row.at_minute);
  const r = await db.run(
    "UPDATE job_schedule SET running_since = ?, claimed_slot = CASE WHEN claimed_slot IS NULL OR claimed_slot < ? THEN ? ELSE claimed_slot END, run_queued_at = NULL, run_queued_by = NULL" +
      ` WHERE job = ? AND enabled = 1 AND every_minutes = ? AND at_minute = ? AND ${FREE_SQL} AND (claimed_slot IS NULL OR claimed_slot < ? OR run_queued_at IS NOT NULL)`,
    [startedAt, current, current, c.job, row.every_minutes, row.at_minute, startedAt - lease, startedAt + AHEAD_TOLERANCE_MS, current],
  );
  return r.changes === 1;
}

/** The statement that starts a run's record. */
export function startStatement(job: ScheduledJob, startedAt: number, startedBy: Candidate["startedBy"]): Stmt {
  return { sql: "INSERT INTO job_history (job, started_at, ended_at, outcome, started_by, summary) VALUES (?, ?, NULL, NULL, ?, NULL)", params: [job, startedAt, startedBy] };
}

/**
 * The statements that end a run that started at `startedAt`: its record (the outcome and the counts),
 * the job no longer running (only while it is still this run's mark), a run cut off by its budget
 * queued again for the next tick (`more`; a trial never, nor a job that is off now), and the job's
 * records beyond RUNS_KEPT removed.
 */
export function endStatements(job: ScheduledJob, startedAt: number, end: { outcome: "ok" | "failed" | "trial"; counts: Counts | null; at: number; requeue?: boolean }): Stmt[] {
  const summary = end.counts === null ? null : summaryText(job, end.counts);
  const more = end.requeue !== false && end.outcome === "ok" && end.counts !== null && (end.counts.more ?? 0) > 0;
  return [
    { sql: "UPDATE job_history SET ended_at = ?, outcome = ?, summary = ? WHERE job = ? AND started_at = ? AND ended_at IS NULL", params: [Math.max(end.at, startedAt), end.outcome, summary, job, startedAt] },
    {
      sql: "UPDATE job_schedule SET running_since = CASE WHEN running_since = ? THEN NULL ELSE running_since END, run_queued_at = CASE WHEN ? = 1 AND enabled = 1 THEN coalesce(run_queued_at, ?) ELSE run_queued_at END WHERE job = ?",
      params: [startedAt, more ? 1 : 0, end.at, job],
    },
    { sql: `DELETE FROM job_history WHERE job = ? AND id NOT IN (SELECT id FROM job_history WHERE job = ? ORDER BY started_at DESC, id DESC LIMIT ${RUNS_KEPT})`, params: [job, job] },
  ];
}

/**
 * The statements that release the runs whose mark no longer holds at `now` (they never said they ended
 * within the lease, or the clock went back past them by more than the tolerance): each is recorded as
 * failed, as one that did not finish, and its job is free again. Both statements compare and set: they
 * act only while the job's mark is still the very one read and is still stale against `now`, so a run
 * that took the job meanwhile is never touched. Empty when there is none.
 */
export function releaseStatements(rows: readonly ScheduleRow[], now: number, lease: number = RUNNING_STALE_MS): Stmt[] {
  const out: Stmt[] = [];
  const stale = "(running_since <= ? OR running_since > ?)";
  for (const r of rows) {
    if (r.running_since === null || holds(r.running_since, now, lease)) continue;
    const mark = [r.running_since, now - lease, now + AHEAD_TOLERANCE_MS];
    out.push(
      {
        sql: `UPDATE job_history SET ended_at = ?, outcome = 'failed', summary = ? WHERE job = ? AND started_at = ? AND ended_at IS NULL AND EXISTS (SELECT 1 FROM job_schedule s WHERE s.job = job_history.job AND s.running_since = ? AND (s.running_since <= ? OR s.running_since > ?))`,
        params: [Math.max(now, r.running_since), summaryText(r.job, { unfinished: 1 }), r.job, r.running_since, ...mark],
      },
      { sql: `UPDATE job_schedule SET running_since = NULL WHERE job = ? AND running_since = ? AND ${stale}`, params: [r.job, ...mark] },
    );
  }
  return out;
}

/** Notes that the tick ran now. One call. */
export function tickStatement(now: number): Stmt {
  return {
    // The tick before it is kept too, so Start can tell a timer from one tick typed by hand.
    sql:
      "INSERT INTO job_tick (id, last_at) VALUES (1, ?) ON CONFLICT (id) DO UPDATE SET prev_at = CASE WHEN excluded.last_at > job_tick.last_at THEN job_tick.last_at ELSE job_tick.prev_at END, last_at = max(job_tick.last_at, excluded.last_at)",
    params: [now],
  };
}

/** The slot of `?` (a time) in SQL, under the row's own schedule: the newest slot at or before it. */
const SLOT_OF_SQL = "(((CAST(? AS INTEGER) / 60000 - at_minute % every_minutes) / every_minutes) * every_minutes + at_minute % every_minutes) * 60000";
/** The first slot after `?` in SQL. */
const SLOT_AFTER_SQL = "(((CAST(? AS INTEGER) / 60000 - at_minute % every_minutes) / every_minutes + 1) * every_minutes + at_minute % every_minutes) * 60000";
/** The slot nearest to `?` in SQL (four parameters, all the time): the next one when it is less than half a period away, else the one it is in. */
const SLOT_NEAREST_SQL = `CASE WHEN ${SLOT_AFTER_SQL} - CAST(? AS INTEGER) < every_minutes * 30000 THEN ${SLOT_AFTER_SQL} ELSE ${SLOT_OF_SQL} END`;

// ---- Starting the scheduled jobs ----

/** Start needs a timer: the last two ticks both within this long, and at least START_TICK_GAP_MS apart. */
export const START_TICK_MS = 40 * MINUTE_MS;
export const START_TICK_GAP_MS = 4 * MINUTE_MS;
/** After the start, the card says the timer stopped when no tick was noted for this long. */
export const TICK_STOPPED_MS = 45 * MINUTE_MS;

/**
 * Starts the scheduled jobs (an admin's Start on the card), with its audit row `jobs_started`, in one
 * batch: refused (`no_tick`) unless the last two ticks were both noted within START_TICK_MS and at least
 * START_TICK_GAP_MS apart, so a timer, not one tick typed by hand, will run them. A job's slot in progress
 * counts as taken once half its period has passed (the next slot is nearer: it runs then); before that,
 * a slot nothing ran in is left, and the next tick runs it, so no slot is lost across the switch.
 * Two calls (the read and the batch); `already` when they were started before (nothing written).
 */
export async function startJobs(deps: Deps, adminId: string): Promise<"started" | "already" | "no_tick"> {
  const now = deps.now();
  // The admin's username for the audit row (rework round 5, K6), read with the tick: no call more.
  const t = await deps.db.first<{ last_at: number; prev_at: number | null; started_at: number | null; actor: string | null }>("SELECT last_at, prev_at, started_at, (SELECT u.username FROM user u WHERE u.id = ?) AS actor FROM job_tick WHERE id = 1", [adminId]);
  if (t !== null && t.started_at !== null) return "already";
  const ticking = (x: { last_at: number; prev_at: number | null } | null): boolean =>
    x !== null && x.prev_at !== null && x.prev_at >= now - START_TICK_MS && x.last_at <= now + START_TICK_MS && x.last_at - x.prev_at >= START_TICK_GAP_MS;
  if (!ticking(t)) return "no_tick";
  await deps.db.batch([
    { sql: "UPDATE job_tick SET started_at = ?, started_by = ? WHERE id = 1 AND started_at IS NULL AND prev_at >= ? AND last_at - prev_at >= ?", params: [now, adminId, now - START_TICK_MS, START_TICK_GAP_MS] },
    auditStatement(deps, { event: "jobs_started", userId: adminId, detail: { actor: actorNameFrom(t!.actor) } }, { onlyAfterOneChange: true }),
    {
      sql: `UPDATE job_schedule SET claimed_slot = CASE WHEN CAST(? AS INTEGER) - ${SLOT_OF_SQL} >= every_minutes * 30000 THEN max(coalesce(claimed_slot, 0), ${SLOT_OF_SQL}) ELSE claimed_slot END`,
      params: [now, now, now],
    },
  ]);
  return "started";
}

/** The account id an operator's command is recorded under: no account has it (SWEEP_ACTOR, src/removal-rules.ts). */
export const OPERATOR_ACTOR = "usr_000000000000000000000000";

/**
 * Stops the scheduled jobs (the operator's `jobs-stop`, the way back from Start), with its audit row
 * `jobs_stopped` under OPERATOR_ACTOR, in one batch: from then on the tick only notes itself and the
 * separate commands run their jobs again. `not_started` when they were not started (nothing written).
 */
export async function stopJobs(deps: Deps): Promise<"stopped" | "not_started"> {
  const t = await deps.db.first<{ started_at: number | null }>("SELECT started_at FROM job_tick WHERE id = 1");
  if (t === null || t.started_at === null) return "not_started";
  await deps.db.batch([
    { sql: "UPDATE job_tick SET started_at = NULL, started_by = NULL WHERE id = 1 AND started_at IS NOT NULL", params: [] },
    auditStatement(deps, { event: "jobs_stopped", userId: OPERATOR_ACTOR }, { onlyAfterOneChange: true }),
  ]);
  return "stopped";
}

// ---- A run of a hosting's separate command (billing-sweep, storage-sweep, audit-trim, monitor) ----

/**
 * Before the scheduled jobs are started, the hosting's separate commands, still run by their own cron
 * lines, run as before and record their runs: such a run counts for the slot nearest to it (the next one
 * when it is less than half a period away, else the one it ran in), marks the job running unless a run
 * of it holds its mark, and starts a record started by the timer. So an old line just after a job's time
 * counts for today's slot, never tomorrow's, and no day is skipped across the switch. Two calls, one
 * batch. Never throws and never stops the command: on a database migration 0037 has not reached, or on
 * any error, nothing is recorded (null).
 */
export async function commandRunStarted(deps: { db: Pick<Db, "run" | "batch">; now: () => number }, job: ScheduledJob): Promise<number | null> {
  const now = deps.now();
  try {
    await deps.db.batch([
      {
        sql: `UPDATE job_schedule SET claimed_slot = max(coalesce(claimed_slot, 0), ${SLOT_NEAREST_SQL}), running_since = CASE WHEN ${FREE_SQL} THEN ? ELSE running_since END WHERE job = ?`,
        params: [now, now, now, now, now - RUNNING_STALE_MS, now + AHEAD_TOLERANCE_MS, now, job],
      },
      startStatement(job, now, "timer"),
    ]);
    return now;
  } catch {
    return null;
  }
}

/**
 * `--force` (an operator at the keyboard, also after the start): claims the job as Run now does, only
 * while no run of it holds its mark, taking the slot in progress, and starts a record started by hand.
 * `busy` when a run holds the mark; null when nothing can be recorded (an older database), and the
 * command runs as before.
 */
export async function forcedRunStarted(deps: { db: Pick<Db, "run">; now: () => number }, job: ScheduledJob): Promise<number | "busy" | null> {
  const now = deps.now();
  let claimed: number;
  try {
    claimed = (
      await deps.db.run(`UPDATE job_schedule SET running_since = ?, claimed_slot = max(coalesce(claimed_slot, 0), ${SLOT_OF_SQL}) WHERE job = ? AND ${FREE_SQL}`, [now, now, job, now - RUNNING_STALE_MS, now + AHEAD_TOLERANCE_MS])
    ).changes;
  } catch {
    return null;
  }
  if (claimed !== 1) return "busy";
  try {
    const s = startStatement(job, now, "manual");
    await deps.db.run(s.sql, s.params);
  } catch {
    // The mark is set: the end clears it whatever happened to the record.
  }
  return now;
}

/**
 * After Start, when the timer stopped, a separate command runs its job after all (src/node/admin.ts):
 * only with a real claim, as the tick's, in ONE statement: the job is on, no run holds its mark, and its
 * nearest slot is not taken yet; it then takes that slot and marks the job running, and a record started
 * by the timer begins. `paused` for a job that is off; `taken` when the slot was run already or a run
 * holds the mark (a tick that came back first); null when nothing can be read or recorded.
 */
export async function fallbackRunStarted(deps: { db: Pick<Db, "run" | "first">; now: () => number }, job: ScheduledJob): Promise<number | "paused" | "taken" | null> {
  const now = deps.now();
  try {
    const r = await deps.db.run(
      `UPDATE job_schedule SET running_since = ?, claimed_slot = ${SLOT_NEAREST_SQL} WHERE job = ? AND enabled = 1 AND ${FREE_SQL} AND (claimed_slot IS NULL OR claimed_slot < ${SLOT_NEAREST_SQL})`,
      [now, now, now, now, now, job, now - RUNNING_STALE_MS, now + AHEAD_TOLERANCE_MS, now, now, now, now],
    );
    if (r.changes !== 1) {
      const row = await deps.db.first<{ enabled: number }>("SELECT enabled FROM job_schedule WHERE job = ?", [job]);
      return row !== null && row.enabled !== 1 ? "paused" : "taken";
    }
  } catch {
    return null;
  }
  try {
    const s = startStatement(job, now, "timer");
    await deps.db.run(s.sql, s.params);
  } catch {
    // The mark is set: the end clears it whatever happened to the record.
  }
  return now;
}

/** Ends the record commandRunStarted or forcedRunStarted began (nothing when it began none). One call; never throws. */
export async function commandRunEnded(deps: { db: Pick<Db, "batch">; now: () => number }, job: ScheduledJob, startedAt: number | null, outcome: "ok" | "failed", counts: Counts | null): Promise<void> {
  if (startedAt === null) return;
  try {
    // A command's run is never queued again: the command itself says when it stopped at a cap.
    await deps.db.batch(endStatements(job, startedAt, { outcome, counts, at: deps.now(), requeue: false }));
  } catch {
    console.error(`${job}: its run could not be recorded for the Admin page`);
  }
}

// ---- What an admin changes ----

export type ScheduleChange = { enabled: boolean; every_minutes: number; at_minute: number };

/** Why a change is refused: the Monitor turned off, a choice of how often this job does not take, an "At" that is no quarter hour of the day (or any for a job without one). */
export function changeProblem(job: ScheduledJob, c: ScheduleChange): "cannot_pause" | "bad_every" | "bad_at" | null {
  if (!c.enabled && !canPause(job)) return "cannot_pause";
  if (!JOB_CHOICES[job].includes(c.every_minutes)) return "bad_every";
  if (!Number.isSafeInteger(c.at_minute) || c.at_minute < 0 || c.at_minute > 1425 || c.at_minute % 15 !== 0) return "bad_at";
  if (!hasAt(job) && c.at_minute !== 0) return "bad_at";
  return null;
}

/**
 * Applies an admin's change of one job, with its audit row, in one batch. The audit event says what
 * changed: job_paused or job_resumed when it was turned off or on, job_schedule_changed otherwise.
 * Pausing notes since when and by whom (kept through later changes) and drops a Run now or a trial run
 * that waits; turning on clears the note. A change takes effect from the next slot: the slot of now
 * under the new schedule counts as taken, so saving never starts a run by itself. Nothing is written
 * when nothing changes. Refused before the jobs are started. Two calls (the read and the batch).
 */
export async function setSchedule(deps: Deps, adminId: string, job: ScheduledJob, c: ScheduleChange): Promise<{ changed: boolean; event: AuditEvent | null } | "not_started" | null> {
  // The admin's username for the audit row (rework round 5, K6), read with the schedule: no call more.
  const old = await deps.db.first<{ enabled: number; every_minutes: number; at_minute: number; started_at: number | null; actor: string | null }>(
    "SELECT enabled, every_minutes, at_minute, (SELECT t.started_at FROM job_tick t WHERE t.id = 1) AS started_at, (SELECT u.username FROM user u WHERE u.id = ?) AS actor FROM job_schedule WHERE job = ?",
    [adminId, job],
  );
  if (old === null) return null;
  if (old.started_at === null) return "not_started";
  const enabled = c.enabled ? 1 : 0;
  if (old.enabled === enabled && old.every_minutes === c.every_minutes && old.at_minute === c.at_minute) return { changed: false, event: null };
  const now = deps.now();
  const current = slotAtOrBefore(now, c.every_minutes, c.at_minute);
  const event: AuditEvent = old.enabled === enabled ? "job_schedule_changed" : enabled === 1 ? "job_resumed" : "job_paused";
  const pause =
    event === "job_paused"
      ? ", paused_at = ?, paused_by = ?, run_queued_at = NULL, run_queued_by = NULL, trial_queued_at = NULL, trial_queued_by = NULL"
      : event === "job_resumed"
        ? ", paused_at = NULL, paused_by = NULL"
        : "";
  const pauseParams = event === "job_paused" ? [now, adminId] : [];
  // The write holds only while the row is as just read; otherwise the audit row, which guards the
  // batch, undoes it, and the caller reads again (another admin changed it at the same moment).
  await deps.db.batch([
    {
      sql: `UPDATE job_schedule SET enabled = ?, every_minutes = ?, at_minute = ?, changed_by = ?, changed_at = ?, claimed_slot = max(coalesce(claimed_slot, 0), ?)${pause} WHERE job = ? AND enabled = ? AND every_minutes = ? AND at_minute = ?`,
      params: [enabled, c.every_minutes, c.at_minute, adminId, now, current, ...pauseParams, job, old.enabled, old.every_minutes, old.at_minute],
    },
    auditStatement(deps, { event, userId: adminId, detail: { job: auditWord(job), on: enabled, every_minutes: c.every_minutes, at_minute: c.at_minute, was_every_minutes: old.every_minutes, was_at_minute: old.at_minute, actor: actorNameFrom(old.actor) } }, { onlyAfterOneChange: true }),
  ]);
  return { changed: true, event };
}

/** A job's name as an audit detail word: the audit takes no hyphen. */
export function auditWord(job: ScheduledJob): string {
  return job.replace(/-/g, "_");
}

/**
 * Queues Run now or Trial run for the next tick, with its audit row (job_run_queued, job_trial_queued),
 * in one batch: the tick claims it like any other run, so it never runs beside a run of the same job.
 * Asking again while one waits keeps the first time asked. Refused before the jobs are started, Run now
 * of a job that is off (`paused`), and a job the database has no row of (`missing`). Two calls.
 */
export async function queueRun(deps: Deps, adminId: string, job: ScheduledJob, kind: "run" | "trial"): Promise<"queued" | "not_started" | "paused" | "missing"> {
  // The admin's username for the audit row (rework round 5, K6), read with the schedule: no call more.
  const row = await deps.db.first<{ enabled: number; started_at: number | null; actor: string | null }>("SELECT enabled, (SELECT t.started_at FROM job_tick t WHERE t.id = 1) AS started_at, (SELECT u.username FROM user u WHERE u.id = ?) AS actor FROM job_schedule WHERE job = ?", [adminId, job]);
  if (row === null) return "missing";
  if (row.started_at === null) return "not_started";
  if (kind === "run" && row.enabled !== 1) return "paused";
  const now = deps.now();
  const sql =
    kind === "run"
      ? "UPDATE job_schedule SET run_queued_by = ?, run_queued_at = coalesce(run_queued_at, ?) WHERE job = ? AND enabled = 1"
      : "UPDATE job_schedule SET trial_queued_by = ?, trial_queued_at = coalesce(trial_queued_at, ?) WHERE job = ?";
  await deps.db.batch([
    { sql, params: [adminId, now, job] },
    auditStatement(deps, { event: kind === "run" ? "job_run_queued" : "job_trial_queued", userId: adminId, detail: { job: auditWord(job), actor: actorNameFrom(row.actor) } }, { onlyAfterOneChange: true }),
  ]);
  return "queued";
}

// ---- What the card shows ----

export type RunView = { started_at: number; ended_at: number | null; outcome: "ok" | "failed" | "trial" | null; started_by: "timer" | "manual" | "trial"; summary: Counts | null };

export type JobView = {
  job: ScheduledJob;
  enabled: boolean;
  every_minutes: number;
  at_minute: number;
  choices: readonly number[];
  can_pause: boolean;
  has_at: boolean;
  has_trial: boolean;
  changed_at: number | null;
  /** The username of the admin who changed it last, or null (none, or an account without a username, or gone). */
  changed_by: string | null;
  /** Since when it is off, and the username of who turned it off. */
  paused_at: number | null;
  paused_by: string | null;
  running: boolean;
  late: boolean;
  due_since: number | null;
  next_at: number | null;
  run_queued: boolean;
  trial_queued: boolean;
  last_run: RunView | null;
  last_trial: RunView | null;
};

type HistoryRow = { job: ScheduledJob; started_at: number; ended_at: number | null; outcome: RunView["outcome"]; started_by: RunView["started_by"]; summary: string | null };

function runView(r: HistoryRow): RunView {
  return { started_at: r.started_at, ended_at: r.ended_at, outcome: r.outcome, started_by: r.started_by, summary: countsOf(r.job, r.summary) };
}

/**
 * `notices`: what the monitor last found that needs no mail but should be seen (the owner's decision of
 * 2026-12-01): a held side of the safety copy, files kept past their time, and, on a site with
 * billing, that BILLING_REMOVAL is off. Read from the monitor's stored results in the same call.
 */
export type JobsView = { now: number; tick_at: number | null; started_at: number | null; jobs: JobView[]; notices: string[] };

/**
 * Every job as the card shows it, when the tick last ran and when the jobs were started: three calls (the
 * schedule with the usernames and the tick's row, each job's newest run and newest trial, and the
 * monitor's notices, monitorNotices in src/monitor-checks.ts). Before
 * the start, no job is late or has a next run. Null on a database migration 0037 has not reached, so the
 * page shows no card rather than failing.
 */
export async function jobsView(deps: Deps): Promise<JobsView | null> {
  const now = deps.now();
  let rows: (ScheduleRow & { changed_by_name: string | null; paused_by_name: string | null; tick_at: number | null; started_at: number | null })[];
  let runs: HistoryRow[];
  try {
    rows = await deps.db.all(
      `SELECT ${SCHEDULE_COLUMNS.split(", ").map((c) => `s.${c}`).join(", ")}, (SELECT u.username FROM user u WHERE u.id = s.changed_by) AS changed_by_name, (SELECT u.username FROM user u WHERE u.id = s.paused_by) AS paused_by_name,` +
        " (SELECT t.last_at FROM job_tick t WHERE t.id = 1) AS tick_at, (SELECT t.started_at FROM job_tick t WHERE t.id = 1) AS started_at FROM job_schedule s",
    );
    runs = await deps.db.all<HistoryRow>(
      "SELECT h.job, h.started_at, h.ended_at, h.outcome, h.started_by, h.summary FROM job_history h WHERE h.id IN" +
        " (SELECT (SELECT x.id FROM job_history x WHERE x.job = s.job AND x.started_by <> 'trial' ORDER BY x.started_at DESC, x.id DESC LIMIT 1) FROM job_schedule s" +
        " UNION SELECT (SELECT x.id FROM job_history x WHERE x.job = s.job AND x.started_by = 'trial' ORDER BY x.started_at DESC, x.id DESC LIMIT 1) FROM job_schedule s)",
    );
  } catch (err) {
    if (isBeforeJobs(err)) return null;
    throw err;
  }
  const started = rows[0]?.started_at ?? null;
  const jobs = byJobOrder(rows.filter((r) => isScheduledJob(r.job))).map((r): JobView => {
    const st = stateOf(r, now);
    const last = runs.find((x) => x.job === r.job && x.started_by !== "trial");
    const trial = runs.find((x) => x.job === r.job && x.started_by === "trial");
    return {
      job: r.job,
      enabled: r.enabled === 1,
      every_minutes: r.every_minutes,
      at_minute: r.at_minute,
      choices: JOB_CHOICES[r.job],
      can_pause: canPause(r.job),
      has_at: hasAt(r.job),
      has_trial: hasTrial(r.job),
      changed_at: r.changed_at,
      changed_by: r.changed_by_name,
      paused_at: r.paused_at,
      paused_by: r.paused_by_name,
      running: st.running,
      late: started !== null && st.late,
      due_since: started === null ? null : st.firstMissed,
      next_at: started === null ? null : st.next,
      run_queued: r.run_queued_at !== null,
      trial_queued: r.trial_queued_at !== null,
      last_run: last === undefined ? null : runView(last),
      last_trial: trial === undefined ? null : runView(trial),
    };
  });
  const first = rows[0];
  // What the monitor found that needs no mail, read through the monitor's own reader (its tables are its alone).
  const notices = await monitorNotices(deps.db);
  return { now, tick_at: first?.tick_at ?? null, started_at: started, jobs, notices };
}

/** A job's newest runs, trials included, newest first, at most RUNS_LISTED. One call; null before migration 0037. */
export async function pastRuns(deps: Deps, job: ScheduledJob): Promise<RunView[] | null> {
  try {
    const rows = await deps.db.all<HistoryRow>(`SELECT job, started_at, ended_at, outcome, started_by, summary FROM job_history WHERE job = ? ORDER BY started_at DESC, id DESC LIMIT ${RUNS_LISTED}`, [job]);
    return rows.map(runView);
  } catch (err) {
    if (isBeforeJobs(err)) return null;
    throw err;
  }
}
