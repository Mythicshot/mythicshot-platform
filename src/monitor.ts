// The monitor: the operator's checks of the service, in the way a remote monitoring tool watches
// machines. Each check has a stable name, a level (`urgent`, `watch` or `info`), an expected
// interval, and a result (`ok`, `warning` or `failed`) with one line of plain text and a time.
// The latest result of each is stored, with a history of 30 days (migration 0028). A check that
// has not reported within twice its interval counts as failed. No platform API.
//
// One entry point, runMonitor, safe to run every hour, late, or twice at once: the server's admin
// command `monitor` (Node, src/node/admin.ts) and the Worker's scheduled handler (Cloudflare,
// src/scheduled.ts). No route of the app reaches it or any of its data: what it stores is the
// operator's alone, and no workspace's session or token can read it.
//
// A run, in order:
// 1. takes the run lock (a row in monitor_note that expires after LOCK_MS): a second run while one
//    holds it does nothing and says so;
// 2. reads its state (its notes, the latest results, when each timer job last started and ended)
//    and notes that the monitor started;
// 3. runs every check, each on its own: a check that throws reports nothing this run, and its last
//    result stands until it is older than twice its interval, when it counts as failed;
// 4. stores the results (a row of history when a result changes, else at most one an hour) and its
//    notes, in one batch. A store that fails is caught: the monitor's own check (`monitor`,
//    urgent) then says it could not store its results, is stored on its own and is mailed. A step
//    after this one that fails makes the next run's `monitor` check fail the same way. A database
//    that refuses every write (the lock, the claim of a mail) cannot record anything at all: the
//    run then sends the monitor's own failure mail once, unrecorded, as far as `unrecordedGate`
//    lets it (on Node at most once an hour, on the Worker once per scheduled run), and throws, so
//    the command ends with exit code 1;
// 5. the mails: urgent incidents, the daily summary of the `watch` checks, the sign-up digest (the
//    `info` check of this round), and on Mondays the safety copy's weekly all-clear;
// 6. deletes history, notes and mail records it no longer needs, notes that it ended (only after
//    a run without an error), and lets the lock go.
//
// An incident (one per group of urgent checks) is mailed at once, again every 24 hours while it
// lasts, and at once when a problem the mails did not name fails too; every mail names every open
// problem of the group. It is over after two passing runs in a row, and each end gets its own mail,
// once: "back to normal", or, when no failure mail of it could be sent, "was down". A failure after
// "back to normal" is a new incident, mailed at once: a failure mail is never held back. Flapping is
// bounded on the other side: once a group's mails changed what the operator was told FLIPS_PER_DAY
// times within 24 hours, its next "back to normal" waits until the group has passed for OVER_HOLD_MS,
// so the operator stays told it is down while it flaps, and a failure during the wait needs no mail
// (see alertGroup).
//
// Every mail is claimed in monitor_mail under a key that names what it is about before it is
// handed to the mail server, so two runs never send the same one at once; the claim is confirmed
// once the mail server took it. A send that failed is recorded and tried again at the next run,
// never thrown. A failure mail whose sending was cut off between the mail server's yes and the
// record of it is taken again after an hour, so at most one such reminder may repeat after a
// crash. The digest, the watch summary and the weekly mail are sent once per day or week at most,
// also across restarts: one handed over and then failed (it may have arrived) is never sent again.
// Without an operator address (OPERATOR_MAIL_TO), or with mail off, every result is recorded and
// nothing is sent.
import { billingConfigured } from "./billing-rules.ts";
import { SUBREQUEST_BUDGET, metered } from "./budget.ts";
import { JOBS, jobEndedStatement, jobRanStatement, type Job } from "./job-runs.ts";
import { isBeforeJobs, readState, type ScheduleState } from "./jobs.ts";
import { NO_MAIL } from "./mail.ts";
import { settleDownClaims } from "./billing.ts";
import { DAY, HOUR, ROUND_ONE_CHECKS, SIDES, dayStart, passedOn, safetyFacts, utcDay } from "./monitor-checks.ts";
import { digestHasLines, digestLines } from "./monitor-digest.ts";
import {
  DIGEST_LINES,
  GROUP_TITLES,
  MONITOR_LINES,
  NOT_COVERED,
  NOT_REPORTED,
  backMail,
  digestMail,
  needsLookMail,
  safetyBackMail,
  safetyNeedsLookMail,
  wasDownMail,
  watchSummaryMail,
  weeklyMail,
  pausedJobsMail,
  type MailText,
} from "./monitor-mail.ts";
import { directObjectsOf, mailOf, type Deps, type Stmt } from "./ports.ts";

export type Level = "urgent" | "watch" | "info";
export type Result = "ok" | "warning" | "failed";

/**
 * What a check says in one run. `mail`: the failure mail an urgent check wants sent instead of
 * its group's own. `key`: what the failure names (such as the failing sides), so a failure that
 * names more than the mails so far is mailed at once.
 */
export type Report = { result: Result; text: string; mail?: MailText; key?: string };

/** The earliest and latest times the monitor stores: whatever a clock or an input says, every stored time is within these. */
const TIME_MIN = 1;
const TIME_MAX = 8_640_000_000_000_000;
/** A time as the monitor stores it: a whole number from TIME_MIN to TIME_MAX. */
export function clampTime(ms: number): number {
  return Number.isFinite(ms) ? Math.min(TIME_MAX, Math.max(TIME_MIN, Math.floor(ms))) : TIME_MIN;
}

/** The facts the monitor keeps between runs (monitor_note), read at the start and written with the results. */
export class Notes {
  private readonly rows = new Map<string, { value: string; at: number }>();
  private readonly changed = new Set<string>();
  constructor(rows: { key: string; value: string; at: number }[]) {
    for (const r of rows) this.rows.set(r.key, { value: r.value, at: r.at });
  }
  get(key: string): { value: string; at: number } | undefined {
    return this.rows.get(key);
  }
  set(key: string, value: string, at: number): void {
    this.rows.set(key, { value: value.slice(0, 100), at: clampTime(at) });
    this.changed.add(key);
  }
  delete(key: string): void {
    if (!this.rows.has(key)) return;
    this.rows.delete(key);
    this.changed.add(key);
  }
  keys(): string[] {
    return [...this.rows.keys()];
  }
  /** The statements that write what changed since the notes were read. */
  statements(): Stmt[] {
    const out: Stmt[] = [];
    for (const key of this.changed) {
      const row = this.rows.get(key);
      out.push(
        row === undefined
          ? { sql: "DELETE FROM monitor_note WHERE key = ?", params: [key] }
          : { sql: "INSERT INTO monitor_note (key, value, at) VALUES (?, ?, ?) ON CONFLICT (key) DO UPDATE SET value = excluded.value, at = excluded.at", params: [key, row.value, row.at] },
      );
    }
    this.changed.clear();
    return out;
  }
}

/** What a check is given. `cache` is shared by the checks of one run (the safety copy's two read the status file once). */
export type CheckContext = {
  deps: Deps;
  now: number;
  notes: Notes;
  /** Where the site's files are: only an R2 store can hold the safety copy's status file. */
  store: "r2" | "disk";
  /** When each timer job last started and last ended without an error, as read before this run noted its own start. */
  jobs: Map<Job, { ran: number; ended: number | null }>;
  /** The monitor's own expected interval, or null while it is not known yet (learned, on Cloudflare). */
  monitorIntervalMs: number | null;
  /** The site has a mailer. */
  mailOn: boolean;
  /** The site has billing switched on. */
  billing: boolean;
  /** BILLING_REMOVAL is on (removalSwitchedOn), as the caller read it; absent: not known, taken as off for alarms and said as nothing. */
  billingRemoval?: boolean;
  /** The site hands out upload addresses (DIRECT_UPLOADS=on) where its files are object storage, so the clean-up of them is expected. Absent: no. */
  directUploads?: boolean;
  cache: Map<string, unknown>;
  /**
   * The scheduled jobs (Plan 7c, src/jobs.ts) as read before the checks: each job's row, when the tick
   * last ran and when an admin started the jobs. Null on a database without the schedule: then the
   * checks say what they said before it.
   */
  schedule?: ScheduleState | null;
};

export type Check = {
  /** Stable: the key of its stored results. Lowercase letters, digits and hyphens. */
  name: string;
  level: Level;
  intervalMs: number;
  /** The incident it belongs to, for urgent checks that mail together (the safety copy's two). Default: its own name. */
  group?: string;
  run(ctx: CheckContext): Promise<Report>;
};

/** How an incident of a group is mailed, and when it is over. */
export type AlertGroup = {
  /** The group's name in the subject of a "was down" mail. */
  title: string;
  /** The failure mail for a failing check that names none of its own: the one line in the group's "needs a look" mail. */
  needsLook(line: string): MailText;
  /** The mail that says it is over; `reportedOn` is when the first failure mail went out. */
  back(reportedOn: number): MailText;
  /** Whether a group whose checks all pass again is over now (besides two passing runs in a row). Default: yes. */
  over?(ctx: CheckContext): Promise<boolean>;
  /** The order in which failing checks choose the failure mail. Default: the order of the checks. */
  prefer?: string[];
  /**
   * True: an incident of this group ends with no mail ("back to normal" or "was down"): one mail per
   * incident. For a check whose failure is an event that passes by itself (billing-prices), not a state.
   */
  silentEnd?: boolean;
  /** How long after its last mail a lasting incident is mailed again. Default: a day. */
  repeatMs?: number;
};

/** A group of no special words: the "needs a look" and "back to normal" pattern with its title. */
export function plainGroup(name: string): AlertGroup {
  const title = GROUP_TITLES[name] ?? name;
  return { title, needsLook: (line) => needsLookMail(title, line), back: (on) => backMail(name, title, on) };
}

/** The groups of round 1. A group not named here mails with plainGroup's words. */
export const ALERT_GROUPS: Readonly<Record<string, AlertGroup>> = {
  safety: {
    title: GROUP_TITLES.safety,
    needsLook: safetyNeedsLookMail,
    back: safetyBackMail,
    // Over once both checks pass and today's restore test passed on both sides, as mail 3 says.
    async over(ctx) {
      const today = utcDay(ctx.now);
      return SIDES.every((side) => passedOn(ctx, side, today));
    },
    // A failed restore test is said with its own mail; anything else with the line of the first failing check.
    prefer: ["restore-test", "safety-copy"],
  },
  "timer-jobs": plainGroup("timer-jobs"),
  "outgoing-mail": plainGroup("outgoing-mail"),
  monitor: plainGroup("monitor"),
  // A price difference is an event, not a state: mailed once, and its end not at all.
  "billing-prices": { ...plainGroup("billing-prices"), silentEnd: true },
  // Files kept past their time (the owner's addition of 2026-12-01): mailed when it first fails, again
  // at most once a week while it lasts (or at once for a kind it did not name), never when it clears.
  overdue: { ...plainGroup("overdue"), silentEnd: true, repeatMs: 7 * DAY },
};

/** The sign-up digest's check (info): its result is what the digest did. */
export const DIGEST_CHECK = { name: "sign-up-digest", level: "info" as const, intervalMs: HOUR };
/** The monitor's own check (urgent): whether it could store its results and run in full. */
export const MONITOR_CHECK: Check = { name: "monitor", level: "urgent", intervalMs: HOUR, run: async () => ({ result: "ok", text: MONITOR_LINES.ok }) };

/** How long the run lock holds when a run stops without letting it go. */
export const LOCK_MS = 30 * 60_000;
/** A history row at most this often per check while its result stays the same. */
const LOG_EVERY_MS = 55 * 60_000;
/** How long the history is kept. */
export const HISTORY_MS = 30 * DAY;
/** A claim on a failure mail older than this, never confirmed, is taken again (the run that made it stopped). */
const CLAIM_STALE_MS = HOUR;
/** Past days the digest and the watch summary catch up on after missed runs; older ones are named as not covered. */
export const CATCH_UP_DAYS = 3;
/** Passing runs in a row before an incident is over. */
export const OK_RUNS_TO_CLOSE = 2;
/** Mails per group in any 24 hours that change what the operator was told, before its "back to normal" waits (OVER_HOLD_MS). */
export const FLIPS_PER_DAY = 4;
/** How long a flapping group must pass before its "back to normal" goes out. */
export const OVER_HOLD_MS = 6 * HOUR;
/** A lock is taken over when it runs out further ahead than LOCK_MS and this margin: a clock set back by more. */
export const LOCK_SKEW_MS = 10 * 60_000;
/** The calls a metered run keeps in hand for its end: the last writes and the lock. */
const CALLS_KEPT = 3;
const TEXT_MAX = 400;

export type MonitorOptions = {
  /** The operator's address (OPERATOR_MAIL_TO, checked by the caller), or null: nothing is mailed. */
  operatorTo: string | null;
  store: "r2" | "disk";
  /**
   * How the monitor knows its own interval: `hourly` (the default: the crontab line runs it every
   * hour), or `learned` from the shortest of its last three gaps (the Worker, whose cron trigger is
   * the install's own), with no gap alarm until three are known.
   */
  interval?: "hourly" | "learned";
  /** Replaces the checks of round 1 (tests). The digest's and the monitor's own checks are always there. */
  checks?: readonly Check[];
  /** Replaces the groups (tests). */
  groups?: Readonly<Record<string, AlertGroup>>;
  /** BILLING_REMOVAL as the caller read it (removalSwitchedOn): the kept-past-time check counts accounts past their removal day only with it on. */
  billingRemoval?: boolean;
  /** The calls made so far on these deps, when they are metered for one invocation (the Worker's scheduled handler). */
  calls?: () => number;
  /**
   * Whether the monitor's own failure mail may go out unrecorded now, when the database refuses
   * writes (it is sent at most once per run whatever this says). Node: at most once an hour, by a
   * small file in the data folder. Absent: once per run.
   */
  unrecordedGate?: () => Promise<boolean>;
  /**
   * Counts the runs in a row that found the database busy, outside the database (Node: a small file
   * in the data folder). `busy` notes one more and answers whether it is time to alarm; `reset` is
   * called by every run that got the lock. Absent (the Worker, which has nowhere else to count): a
   * busy database alarms at once, as a database that refuses writes does.
   */
  busyRuns?: { busy(now: number): Promise<boolean>; reset(): Promise<void> };
};

export type MonitorSummary = {
  alreadyRunning: boolean;
  mail: "on" | "off" | "no_address";
  results: { name: string; level: Level; result: Result; text: string }[];
  silent: string[];
  mailsSent: number;
  mailsFailed: number;
  mailsUnconfirmed: number;
  stoppedEarly: boolean;
  /** The steps that failed this run (the next run's `monitor` check says so). */
  errors: string[];
};

type CheckRow = { name: string; level: Level; interval_ms: number; result: Result; text: string; at: number; since: number; logged_at: number };
type AlertRow = {
  grp: string;
  opened_at: number;
  mails: number;
  first_mail_at: number | null;
  last_mail_at: number | null;
  closed_at: number | null;
  recovery: number;
  tried: number;
  ok_runs: number;
  line: string;
  mailed_key: string;
  told: "none" | "down" | "up";
  flips: string;
};

const cut = (text: string) => {
  const chars = [...text.replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, " ").trim()];
  const t = chars.length > TEXT_MAX ? chars.slice(0, TEXT_MAX - 1).join("") + "…" : chars.join("");
  return t === "" ? "-" : t;
};

/**
 * Takes the run lock: its token, or null when another run holds it. Two calls. A lock that has run
 * out is taken over, and so is one that runs out further ahead than LOCK_MS and LOCK_SKEW_MS: a lock
 * taken before the clock was set back by more than that would otherwise hold for as long as the
 * clock went back. The margin keeps a fresh lock of a run that started a moment ago (a clock a
 * second ahead, a read before the other's insert) from being taken over.
 */
export async function takeLock(deps: Pick<Deps, "db">, now: number): Promise<string | null> {
  await deps.db.run("DELETE FROM monitor_note WHERE key = 'lock' AND (at <= ? OR at > ?)", [now, clampTime(now + LOCK_MS + LOCK_SKEW_MS)]);
  const token = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const took = await deps.db.run("INSERT INTO monitor_note (key, value, at) VALUES ('lock', ?, ?) ON CONFLICT (key) DO NOTHING", [token, clampTime(now + LOCK_MS)]);
  return took.changes === 1 ? token : null;
}

/**
 * Runs `work` under the run lock, as a run of the monitor holds it: null when a run holds it now.
 * For the admin command's `monitor --forget-safety-copy`, so a run going on cannot undo it.
 */
export async function underRunLock<T>(deps: Pick<Deps, "db">, now: number, work: () => Promise<T>): Promise<T | null> {
  const token = await takeLock(deps, clampTime(now));
  if (token === null) return null;
  try {
    return await work();
  } finally {
    await deps.db.run("DELETE FROM monitor_note WHERE key = 'lock' AND value = ?", [token]);
  }
}

/**
 * One run of the monitor (see the top of this file). Never throws for a check, a mail or a step
 * after its results are stored; a database that cannot even be read throws, as the sweeps do, and
 * the caller says one fixed line.
 */
export async function runMonitor(deps: Deps, opts: MonitorOptions): Promise<MonitorSummary> {
  const hasMailer = mailOf(deps) !== NO_MAIL;
  const s: MonitorSummary = {
    alreadyRunning: false,
    mail: !hasMailer ? "off" : opts.operatorTo === null ? "no_address" : "on",
    results: [],
    silent: [],
    mailsSent: 0,
    mailsFailed: 0,
    mailsUnconfirmed: 0,
    stoppedEarly: false,
    errors: [],
  };
  const calls = opts.calls;
  const room = (cost: number) => calls === undefined || calls() + cost + CALLS_KEPT <= SUBREQUEST_BUDGET;
  // The monitor's own failure mail, unrecorded, once per run at most, for a database that refuses writes.
  let unrecordedTried = false;
  const unrecorded = async (): Promise<void> => {
    if (unrecordedTried || s.mail !== "on" || opts.operatorTo === null) return;
    unrecordedTried = true;
    try {
      if (opts.unrecordedGate !== undefined && !(await opts.unrecordedGate())) return;
    } catch {
      // A gate that cannot say: the mail goes, once for this run.
    }
    const mail = (opts.groups ?? ALERT_GROUPS)[MONITOR_CHECK.name]?.needsLook(MONITOR_LINES.notStored) ?? plainGroup(MONITOR_CHECK.name).needsLook(MONITOR_LINES.notStored);
    try {
      await mailOf(deps).send({ to: opts.operatorTo, subject: mail.subject, text: mail.text });
      s.mailsSent += 1;
    } catch {
      s.mailsFailed += 1;
    }
  };
  let token: string | null;
  try {
    token = await takeLock(deps, clampTime(deps.now()));
  } catch (err) {
    // A database busy with another writer (another run, the app): once is no refusal, and this run does
    // nothing, as when a run holds the lock. Busy run after run (busyRuns says when) is one: the
    // monitor's own failure mail goes, unrecorded, and the run throws.
    if (isBusy(err)) {
      let alarm = true;
      try {
        if (opts.busyRuns !== undefined) alarm = await opts.busyRuns.busy(clampTime(deps.now()));
      } catch {
        // A count that cannot be kept: no alarm on a guess, this run does nothing.
        alarm = false;
      }
      if (!alarm) {
        s.alreadyRunning = true;
        return s;
      }
    }
    await unrecorded();
    throw err;
  }
  if (token !== null && opts.busyRuns !== undefined) {
    try {
      await opts.busyRuns.reset();
    } catch {
      // The count stays; the next run that gets the lock clears it.
    }
  }
  if (token === null) {
    s.alreadyRunning = true;
    return s;
  }
  try {
    await underLock(deps, opts, s, room, unrecorded);
  } catch (err) {
    await unrecorded();
    throw err;
  } finally {
    try {
      await deps.db.run("DELETE FROM monitor_note WHERE key = 'lock' AND value = ?", [token]);
    } catch {
      // A lock that cannot be let go runs out after LOCK_MS.
    }
  }
  return s;
}

/** True for a database that was busy with another writer past its wait (SQLite's busy answer), on either target. */
export function isBusy(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/\bdatabase is locked\b|\bSQLITE_BUSY\b/i.test(e.message)) return true;
  }
  return false;
}

/** Runs one step after the results are stored; a step that throws is noted, never thrown. */
async function step(s: MonitorSummary, name: string, work: () => Promise<void>): Promise<void> {
  try {
    await work();
  } catch {
    s.errors.push(name);
    console.error(`monitor: the step ${name} stopped on an unexpected error; the next run says so`);
  }
}

/** The monitor's own interval: an hour, or learned from its last three gaps (null until three are known). */
function monitorInterval(notes: Notes, opts: MonitorOptions, previous: number | undefined, now: number): number | null {
  if (opts.interval !== "learned") return HOUR;
  const known = (notes.get("gaps")?.value ?? "").split(",").filter((x) => /^[1-9][0-9]{0,12}$/.test(x)).map(Number);
  const gaps = previous === undefined || now <= previous ? known : [...known, now - previous].slice(-3);
  if (gaps.length > 0) notes.set("gaps", gaps.join(","), now);
  return gaps.length >= 3 ? Math.max(HOUR, Math.min(...gaps)) : null;
}

async function underLock(deps: Deps, opts: MonitorOptions, s: MonitorSummary, room: (cost: number) => boolean, unrecorded: () => Promise<void>): Promise<void> {
  const now = clampTime(deps.now());
  const noteRows = await deps.db.all<{ key: string; value: string; at: number }>("SELECT key, value, at FROM monitor_note WHERE key != 'lock'");
  const notes = new Notes(noteRows);
  const checkRows = new Map((await deps.db.all<CheckRow>("SELECT name, level, interval_ms, result, text, at, since, logged_at FROM monitor_check")).map((r) => [r.name, r]));
  const jobs = new Map<Job, { ran: number; ended: number | null }>();
  for (const r of await deps.db.all<{ job: string; last_ran_at: number; last_ended_at: number | null }>("SELECT job, last_ran_at, last_ended_at FROM job_run")) {
    if ((JOBS as readonly string[]).includes(r.job)) jobs.set(r.job as Job, { ran: r.last_ran_at, ended: r.last_ended_at });
  }
  const schedule = await readJobsSchedule(deps);
  const ran = jobRanStatement("monitor", now);
  await deps.db.run(ran.sql, ran.params);
  if (notes.get("first-run") === undefined) notes.set("first-run", "1", now);
  const previousErrors = notes.get("run-error");

  const ctx: CheckContext = {
    deps,
    now,
    notes,
    store: opts.store,
    jobs,
    monitorIntervalMs: monitorInterval(notes, opts, jobs.get("monitor")?.ran, now),
    mailOn: mailOf(deps) !== NO_MAIL,
    billing: billingConfigured(deps.config),
    ...(opts.billingRemoval === undefined ? {} : { billingRemoval: opts.billingRemoval }),
    directUploads: deps.config.directUploads === true && directObjectsOf(deps) !== undefined,
    cache: new Map(),
    schedule,
  };
  const checks = opts.checks ?? ROUND_ONE_CHECKS;
  const groups = opts.groups ?? ALERT_GROUPS;

  // 3. The checks, each on its own.
  const reports = new Map<string, Report>();
  for (const check of checks) {
    if (!room(3)) {
      s.stoppedEarly = true;
      break;
    }
    try {
      const r = await check.run(ctx);
      reports.set(check.name, { ...r, text: cut(r.text) });
    } catch {
      // Reported nothing this run: its last result stands until it is too old.
      s.silent.push(check.name);
      console.error(`monitor: the check ${check.name} could not be made just now`);
    }
  }
  // A check that did not report within twice its interval counts as failed.
  for (const check of checks) {
    if (reports.has(check.name)) continue;
    const row = checkRows.get(check.name);
    const since = row?.at ?? notes.get("first-run")!.at;
    if (now - since > 2 * check.intervalMs) reports.set(check.name, { result: "failed", text: cut(NOT_REPORTED(check.name, since)), key: "silent" });
  }

  // 4. The results and the notes, in one batch; a store that fails is the monitor's own urgent failure.
  let stored = true;
  try {
    const stmts: Stmt[] = [];
    for (const check of checks) {
      const r = reports.get(check.name);
      if (r !== undefined) stmts.push(...resultStatements(check, r, checkRows.get(check.name), now));
    }
    stmts.push(...notes.statements());
    await deps.db.batch(stmts);
  } catch {
    stored = false;
    s.errors.push("store");
    console.error("monitor: the results could not be stored; the monitor's own check says so");
  }
  const own: Report = !stored
    ? { result: "failed", text: MONITOR_LINES.notStored, key: "not-stored" }
    : previousErrors !== undefined
      ? { result: "failed", text: MONITOR_LINES.partly, key: "partly" }
      : { result: "ok", text: MONITOR_LINES.ok };
  reports.set(MONITOR_CHECK.name, own);
  await step(s, "store-own", async () => {
    await deps.db.batch(resultStatements(MONITOR_CHECK, own, checkRows.get(MONITOR_CHECK.name), now));
  });

  // 5. The mails.
  const send = s.mail === "on" && opts.operatorTo !== null ? sender(deps, opts.operatorTo, s) : null;
  const urgent = [...checks, MONITOR_CHECK].filter((c) => c.level === "urgent");
  await step(s, "alerts", () => alerts(ctx, urgent, groups, reports, send, room, s, unrecorded));

  // The digest (the info check) and the watch summary, for the previous day and any missed ones.
  await step(s, "digest", async () => {
    const digest = await digestStep(ctx, send, room, s, checkRows.get(DIGEST_CHECK.name));
    if (digest === null) return;
    const r = { ...digest, text: cut(digest.text) };
    reports.set(DIGEST_CHECK.name, r);
    await deps.db.batch([...resultStatements(DIGEST_CHECK, r, checkRows.get(DIGEST_CHECK.name), now), ...notes.statements()]);
  });
  if (send !== null) await step(s, "watch", () => watchStep(ctx, checks, send, room, s));
  if (send !== null) await step(s, "weekly", () => weeklyStep(ctx, send, room, s));
  if (send !== null) await step(s, "paused", () => pausedStep(ctx, send, room, s));

  for (const check of [...checks, MONITOR_CHECK, DIGEST_CHECK]) {
    const r = reports.get(check.name);
    if (r !== undefined) s.results.push({ name: check.name, level: check.level, result: r.result, text: r.text });
  }

  // 6. What is no longer needed, then the run's end: noted only after a run without an error.
  await step(s, "prune", async () => {
    if (!room(1)) return;
    await deps.db.batch([
      { sql: "DELETE FROM monitor_history WHERE at < ?", params: [now - HISTORY_MS] },
      { sql: "DELETE FROM monitor_note WHERE key LIKE 'pass:%' AND at < ?", params: [now - HISTORY_MS] },
      { sql: "DELETE FROM monitor_note WHERE (key LIKE 'safety:heldday:%' OR key LIKE 'safety:accounted:%') AND at < ?", params: [now - 8 * DAY] },
      { sql: "DELETE FROM monitor_mail WHERE coalesce(sent_at, failed_at, claimed_at, 0) < ?", params: [now - 3 * HISTORY_MS] },
    ]);
  });
  // The move down's stale claims (Plan 14 step 3, sandbox fixes rework 5 and 6): last, after the monitor's own work is
  // stored and mailed, within what is left of the run's budget (`room` keeps CALLS_KEPT for the end below), so a claim
  // Stripe does not answer never costs a result or an alert. Not while the billing sweep is paused on the Admin page
  // (it makes Stripe writes); nothing with billing off; one query and no Stripe call when there is none. Never throws,
  // and never counts as the run's error.
  if (ctx.billing && !sweepPaused(ctx)) await settleDownClaims(deps, room);

  if (s.errors.length > 0) notes.set("run-error", s.errors.join(",").slice(0, 100), now);
  else notes.delete("run-error");
  const end: Stmt[] = [...notes.statements()];
  if (s.errors.length === 0) end.push(jobEndedStatement("monitor", now));
  try {
    await deps.db.batch(end);
  } catch {
    console.error("monitor: the end of the run could not be noted");
  }
}

/** The statements that store one check's result: its latest row, and a row of history when it changed or an hour has passed. */
function resultStatements(check: Pick<Check, "name" | "level" | "intervalMs">, r: Report, row: CheckRow | undefined, now: number): Stmt[] {
  const changed = row === undefined || row.result !== r.result;
  const log = changed || now - row.logged_at >= LOG_EVERY_MS;
  const since = changed ? now : clampTime(row.since);
  const out: Stmt[] = [
    {
      sql:
        "INSERT INTO monitor_check (name, level, interval_ms, result, text, at, since, logged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)" +
        " ON CONFLICT (name) DO UPDATE SET level = excluded.level, interval_ms = excluded.interval_ms, result = excluded.result, text = excluded.text, at = excluded.at, since = excluded.since, logged_at = excluded.logged_at",
      params: [check.name, check.level, check.intervalMs, r.result, r.text, now, since, log ? now : clampTime(row!.logged_at)],
    },
  ];
  if (log) out.push({ sql: "INSERT INTO monitor_history (name, result, text, at) VALUES (?, ?, ?, ?)", params: [check.name, r.result, r.text, now] });
  return out;
}

type Outcome = "sent" | "already" | "failed" | "unconfirmed" | "busy";
type Send = (key: string, mail: MailText, opts: { once: boolean; after?: Stmt[] }) => Promise<Outcome>;

/**
 * The one way the monitor mails: to the operator alone, through the app's mailer. The key is
 * claimed first; a claim already confirmed is "already", one held by another run "busy". On the
 * mail server's yes, the claim is confirmed together with `after`. A send that failed gives the
 * claim back and counts the failure, so the next run tries again; with `once`, one whose message
 * was handed over before it failed (it may have arrived) keeps its claim and is never sent again.
 * Without `once`, a claim never confirmed for an hour is taken again: the one repeat after a crash.
 * A claim that cannot even be written (a database that refuses writes) throws.
 */
function sender(deps: Deps, to: string, s: MonitorSummary): Send {
  return async (key, mail, { once, after = [] }) => {
    const now = clampTime(deps.now());
    const claimed = await deps.db.run(
      "INSERT INTO monitor_mail (key, claimed_at, sent_at, failures, failed_at) VALUES (?, ?, NULL, 0, NULL)" +
        " ON CONFLICT (key) DO UPDATE SET claimed_at = excluded.claimed_at WHERE monitor_mail.sent_at IS NULL AND (monitor_mail.claimed_at IS NULL OR (? = 0 AND monitor_mail.claimed_at < ?))",
      [key, now, once ? 1 : 0, now - CLAIM_STALE_MS],
    );
    if (claimed.changes !== 1) {
      const row = await deps.db.first<{ sent_at: number | null }>("SELECT sent_at FROM monitor_mail WHERE key = ?", [key]);
      if (row?.sent_at !== null && row?.sent_at !== undefined) {
        if (after.length > 0) await deps.db.batch(after);
        return "already";
      }
      return "busy";
    }
    try {
      await mailOf(deps).send({ to, subject: mail.subject, text: mail.text });
    } catch (err) {
      if (once && (err as { bodyWritten?: unknown } | null)?.bodyWritten === true) {
        s.mailsUnconfirmed += 1;
        return "unconfirmed";
      }
      await deps.db.run("UPDATE monitor_mail SET claimed_at = NULL, failures = failures + 1, failed_at = ? WHERE key = ? AND sent_at IS NULL", [clampTime(deps.now()), key]);
      s.mailsFailed += 1;
      return "failed";
    }
    s.mailsSent += 1;
    await deps.db.batch([{ sql: "UPDATE monitor_mail SET sent_at = ? WHERE key = ?", params: [clampTime(deps.now()), key] }, ...after]);
    return "sent";
  };
}

/** The parts of a list separated by commas. */
const partsOf = (list: string) => list.split(",").filter((x) => x !== "");

/** Every problem a failing check names, each as `<check>:<problem>` (just `<check>` when it names none). */
function problemsOf(name: string, r: Report): string[] {
  const keys = partsOf(r.key ?? "");
  return keys.length === 0 ? [name] : keys.map((k) => `${name}:${k}`);
}

/** The times of the mails that changed what the operator was told, within the last day. */
function flipsWithin(flips: string, now: number): number[] {
  return partsOf(flips)
    .map(Number)
    .filter((t) => Number.isSafeInteger(t) && t > now - DAY && t <= now);
}

/** True when the group's "back to normal" may go now: fewer than FLIPS_PER_DAY changes in 24 hours, or it has passed for OVER_HOLD_MS since its end. */
function overAllowed(row: AlertRow, now: number): boolean {
  return flipsWithin(row.flips, now).length < FLIPS_PER_DAY || (row.closed_at !== null && now - row.closed_at >= OVER_HOLD_MS);
}

/** A short code of a list of problems, for a mail's claim key: the same problems give the same code. */
function codeOf(problems: readonly string[]): string {
  let h = 0x811c9dc5;
  for (const ch of [...new Set(problems)].sort().join(",")) {
    h ^= ch.charCodeAt(0);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, "0");
}

/** The flips with `now` added, the last FLIPS_PER_DAY of the last day. */
function withFlip(flips: string, now: number): string {
  return [...flipsWithin(flips, now), now].slice(-FLIPS_PER_DAY).join(",");
}

/** The groups' incidents, each group on its own (see alertGroup). */
async function alerts(
  ctx: CheckContext,
  urgent: readonly Check[],
  groups: Readonly<Record<string, AlertGroup>>,
  reports: Map<string, Report>,
  send: Send | null,
  room: (cost: number) => boolean,
  s: MonitorSummary,
  unrecorded: () => Promise<void>,
): Promise<void> {
  const names = [...new Set(urgent.map((c) => c.group ?? c.name))];
  if (names.length === 0) return;
  const rows = new Map(
    (await ctx.deps.db.all<AlertRow>("SELECT grp, opened_at, mails, first_mail_at, last_mail_at, closed_at, recovery, tried, ok_runs, line, mailed_key, told, flips FROM monitor_alert")).map((r) => [r.grp, r]),
  );
  for (const name of names) {
    // The worst case of a group: its row, per mail a claim, the send, its record and the confirm, the
    // last update; two mails for a group whose checks have mails of their own (the safety copy).
    const own = urgent.filter((c) => (c.group ?? c.name) === name).length;
    if (!room(2 + 4 * Math.max(1, Math.min(own, 2)))) {
      s.stoppedEarly = true;
      return;
    }
    await step(s, `alert:${name}`, async () => {
      try {
        await alertGroup(ctx, name, groups[name] ?? plainGroup(name), urgent, reports, rows.get(name), send);
      } catch (err) {
        // The monitor's own failure still reaches the operator when its records cannot be written.
        if (name === MONITOR_CHECK.name && reports.get(MONITOR_CHECK.name)?.result === "failed") await unrecorded();
        throw err;
      }
    });
  }
}

/**
 * One group's incident and mails.
 *
 * - Failing: an incident is opened when none is open. A mail goes out at once when the operator
 *   was not told the group is down (a mail that changes what they were told), when a problem fails
 *   that the mails since the last "back to normal" did not name, and every 24 hours while it lasts.
 *   It names every open problem of the group: a failing check's own mail (a failed restore test's
 *   mail 1), and one "needs a look" mail with the line of every other failing check.
 * - Passing: the incident is over after two passing runs in a row (and, for the safety copy, once
 *   today's test passed on both sides). Each end gets its own mail, once: "back to normal" when the
 *   operator was told it is down, "was down" when no failure mail of it could be sent.
 * - Flapping: a failure mail is never held. Once the group's mails changed what the operator was
 *   told FLIPS_PER_DAY times within 24 hours, its "back to normal" waits until it has passed for
 *   OVER_HOLD_MS: meanwhile the operator stays told it is down, and a failure needs no mail (unless
 *   it names a new problem, or 24 hours passed). The last mail always matches the final state.
 */
async function alertGroup(ctx: CheckContext, name: string, group: AlertGroup, urgent: readonly Check[], reports: Map<string, Report>, found: AlertRow | undefined, send: Send | null): Promise<void> {
  const { deps, now } = ctx;
  const members = urgent.filter((c) => (c.group ?? c.name) === name);
  // The failing members, those the group prefers first, then the rest in their own order.
  const rank = (n: string) => {
    const i = (group.prefer ?? []).indexOf(n);
    return i === -1 ? Number.MAX_SAFE_INTEGER : i;
  };
  const failing = members
    .map((m, i) => ({ name: m.name, i, r: reports.get(m.name) }))
    .filter((x): x is { name: string; i: number; r: Report } => x.r?.result === "failed")
    .sort((a, b) => rank(a.name) - rank(b.name) || a.i - b.i);
  let row = found;
  if (failing.length > 0) {
    const line = failing[0].r.text;
    if (row === undefined) {
      row = { grp: name, opened_at: now, mails: 0, first_mail_at: null, last_mail_at: null, closed_at: null, recovery: 0, tried: 0, ok_runs: 0, line, mailed_key: "", told: "none", flips: "" };
      await deps.db.run(
        "INSERT INTO monitor_alert (grp, opened_at, mails, first_mail_at, last_mail_at, closed_at, recovery, tried, ok_runs, line, mailed_key, told, flips) VALUES (?, ?, 0, NULL, NULL, NULL, 0, 0, 0, ?, '', 'none', '')",
        [name, now, line],
      );
    } else if (row.closed_at !== null) {
      // A new incident. An end not yet mailed is dropped: what the operator was told stays true.
      row = { ...row, opened_at: now, mails: 0, closed_at: null, recovery: 0, tried: 0, ok_runs: 0, line };
      await deps.db.run("UPDATE monitor_alert SET opened_at = ?, mails = 0, closed_at = NULL, recovery = 0, tried = 0, ok_runs = 0, line = ? WHERE grp = ?", [now, line, name]);
    } else {
      row = { ...row, ok_runs: 0, line };
      await deps.db.run("UPDATE monitor_alert SET ok_runs = 0, line = ? WHERE grp = ? AND opened_at = ?", [line, name, row.opened_at]);
    }
    const problems = failing.flatMap((f) => problemsOf(f.name, f.r));
    const told = new Set(partsOf(row.mailed_key));
    const change = row.told !== "down";
    const due = change || problems.some((p) => !told.has(p)) || row.last_mail_at === null || now - row.last_mail_at >= (group.repeatMs ?? DAY);
    if (send === null || !due) return;
    // Every open problem: a check's own mail, and one "needs a look" with the lines of the others.
    const mails = [...failing.filter((f) => f.r.mail !== undefined).map((f) => f.r.mail!)];
    const plain = [...new Set(failing.filter((f) => f.r.mail === undefined).map((f) => f.r.text))];
    if (plain.length > 0) mails.push(group.needsLook(plain.join("\n")));
    let all = true;
    // Each mail's claim names the problems it is about, never its place in the list.
    const about = [...failing.filter((f) => f.r.mail !== undefined).map((f) => problemsOf(f.name, f.r)), failing.filter((f) => f.r.mail === undefined).flatMap((f) => problemsOf(f.name, f.r))];
    for (const [i, mail] of mails.entries()) {
      const out = await send(`alert:${name}:${row.opened_at}:${row.mails}:${codeOf(about[i] ?? [])}`, mail, { once: false });
      if (out !== "sent" && out !== "already") all = false;
    }
    if (!all) {
      await deps.db.run("UPDATE monitor_alert SET tried = tried + 1 WHERE grp = ? AND opened_at = ?", [name, row.opened_at]);
      return;
    }
    const mailedKey = [...new Set([...told, ...problems])].join(",").slice(0, 1000);
    await deps.db.run(
      "UPDATE monitor_alert SET mails = mails + 1, last_mail_at = ?, first_mail_at = CASE WHEN told = 'down' THEN coalesce(first_mail_at, ?) ELSE ? END, told = 'down', mailed_key = ?, flips = ? WHERE grp = ? AND opened_at = ?",
      [now, now, now, mailedKey, change ? withFlip(row.flips, now) : row.flips, name, row.opened_at],
    );
    return;
  }
  if (row === undefined) return;
  if (row.closed_at === null) {
    const okRuns = row.ok_runs + 1;
    const over = okRuns >= OK_RUNS_TO_CLOSE && (group.over === undefined || (await group.over(ctx)));
    if (!over) {
      await deps.db.run("UPDATE monitor_alert SET ok_runs = ? WHERE grp = ? AND opened_at = ?", [Math.min(okRuns, 1000), name, row.opened_at]);
      return;
    }
    // Over: "back to normal" when the operator was told it is down, "was down" when no failure mail of it could be sent.
    const recovery = row.told === "down" ? 1 : row.tried > 0 ? 2 : 0;
    row = { ...row, closed_at: now, recovery, ok_runs: okRuns };
    await deps.db.run("UPDATE monitor_alert SET closed_at = ?, recovery = ?, ok_runs = ? WHERE grp = ? AND opened_at = ? AND closed_at IS NULL", [now, recovery, Math.min(okRuns, 1000), name, row.opened_at]);
  }
  if (group.silentEnd === true && row.closed_at !== null && row.recovery !== 0) {
    // Its end is not mailed (silentEnd): the incident is over, and nothing more is sent of it.
    await deps.db.run("UPDATE monitor_alert SET recovery = 0, told = 'up', mailed_key = '' WHERE grp = ? AND closed_at = ?", [name, row.closed_at]);
    return;
  }
  if (row.recovery === 0 || send === null || row.closed_at === null) return;
  if (row.recovery === 1 && !overAllowed(row, now)) return;
  const mail = row.recovery === 1 ? group.back(row.first_mail_at ?? row.opened_at) : wasDownMail(group.title, row.opened_at, row.closed_at, row.line);
  // Its own key for every end, so a second end of the same group is mailed too.
  await send(`over:${name}:${row.closed_at}`, mail, {
    once: false,
    after: [
      row.recovery === 1
        ? { sql: "UPDATE monitor_alert SET recovery = 0, told = 'up', mailed_key = '', flips = ? WHERE grp = ? AND closed_at = ?", params: [withFlip(row.flips, now), name, row.closed_at] }
        : { sql: "UPDATE monitor_alert SET recovery = 0 WHERE grp = ? AND closed_at = ?", params: [name, row.closed_at] },
    ],
  });
}

/**
 * The days, oldest first, a daily mail of `kind` covers in this run: those after the last it
 * covered (`<kind>:done`), up to yesterday, at most CATCH_UP_DAYS of them. A first run covers the
 * previous day only, never the days before the monitor. Days further back that were missed are
 * noted (`<kind>:gap`), for the next mail to name.
 */
function daysToCover(ctx: CheckContext, kind: string): string[] {
  const today = dayStart(ctx.now);
  const key = `${kind}:done`;
  if (ctx.notes.get(key) === undefined) ctx.notes.set(key, utcDay(today - 2 * DAY), ctx.now);
  const done = ctx.notes.get(key)!.value;
  const days: string[] = [];
  for (let d = Date.parse(`${done}T00:00:00Z`) + DAY; d < today && days.length < 400; d += DAY) days.push(utcDay(d));
  if (days.length > CATCH_UP_DAYS) {
    const missed = days.slice(0, days.length - CATCH_UP_DAYS);
    const before = ctx.notes.get(`${kind}:gap`)?.value.split(":")[0];
    ctx.notes.set(`${kind}:gap`, `${before ?? missed[0]}:${missed[missed.length - 1]}`, ctx.now);
    ctx.notes.set(key, missed[missed.length - 1], ctx.now);
    return days.slice(-CATCH_UP_DAYS);
  }
  return days;
}

/** The sign-up digest for the previous day and any missed ones: the info check's result, or null when the run had no room left. */
async function digestStep(ctx: CheckContext, send: Send | null, room: (cost: number) => boolean, s: MonitorSummary, previous: CheckRow | undefined): Promise<Report | null> {
  // Switched on: said again if it is ever switched off.
  if (ctx.billingRemoval === true) ctx.notes.delete("billing-removal:said");
  if (s.mail === "off") return { result: "ok", text: DIGEST_LINES.mailOff };
  if (s.mail === "no_address" || send === null) return { result: "ok", text: DIGEST_LINES.noAddress };
  const days = daysToCover(ctx, "digest");
  // Nothing new to cover this run: what the last run said of its day stands.
  if (days.length === 0) return previous === undefined ? { result: "ok", text: DIGEST_LINES.waiting } : { result: previous.result, text: previous.text };
  let report: Report = { result: "ok", text: DIGEST_LINES.nothing(days[days.length - 1]) };
  for (const day of days) {
    const done = await ctx.deps.db.first<{ sent_at: number | null; claimed_at: number | null }>("SELECT sent_at, claimed_at FROM monitor_mail WHERE key = ?", [`digest:${day}`]);
    if (done !== null && (done.sent_at !== null || done.claimed_at !== null)) {
      report = { result: "ok", text: done.sent_at !== null ? DIGEST_LINES.sent(day) : DIGEST_LINES.uncertain(day) };
      ctx.notes.set("digest:done", day, ctx.now);
      continue;
    }
    if (!room(10)) {
      s.stoppedEarly = true;
      return report;
    }
    const lines = await digestLines(ctx.deps, Date.parse(`${day}T00:00:00Z`));
    // BILLING_REMOVAL off on a site with billing: said once, in the first digest after it is known.
    const sayOff = ctx.billing && ctx.billingRemoval === false && ctx.notes.get("billing-removal:said") === undefined;
    if (sayOff) lines.billingRemovalOff = true;
    const gap = ctx.notes.get("digest:gap")?.value.split(":") ?? null;
    const notCovered = gap === null || gap.length !== 2 ? null : NOT_COVERED(gap[0], gap[1]);
    if (!digestHasLines(lines) && notCovered === null) {
      report = { result: "ok", text: DIGEST_LINES.nothing(day) };
      ctx.notes.set("digest:done", day, ctx.now);
      continue;
    }
    const out = await send(`digest:${day}`, digestMail(day, lines, notCovered), { once: true });
    if (out === "failed") {
      // Tried again at the next run: the days after it wait for it.
      return { result: "warning", text: DIGEST_LINES.failed(day) };
    }
    report = { result: "ok", text: out === "sent" || out === "already" ? DIGEST_LINES.sent(day) : DIGEST_LINES.uncertain(day) };
    if (notCovered !== null) ctx.notes.delete("digest:gap");
    if (sayOff) ctx.notes.set("billing-removal:said", "1", ctx.now);
    ctx.notes.set("digest:done", day, ctx.now);
  }
  return report;
}

/** The daily summary of the `watch` checks that did not pass, for the previous day and any missed ones; none on a day without one. */
async function watchStep(ctx: CheckContext, checks: readonly Check[], send: Send, room: (cost: number) => boolean, s: MonitorSummary): Promise<void> {
  const watched = checks.filter((c) => c.level === "watch").map((c) => c.name);
  if (watched.length === 0) return;
  for (const day of daysToCover(ctx, "watch")) {
    if (!room(4)) {
      s.stoppedEarly = true;
      break;
    }
    const start = Date.parse(`${day}T00:00:00Z`);
    const rows = await ctx.deps.db.all<{ name: string; result: Result; text: string; at: number }>(
      "SELECT name, result, text, at FROM monitor_history WHERE result != 'ok' AND at >= ? AND at < ? AND name IN (SELECT value FROM json_each(?)) ORDER BY at, rowid",
      [start, start + DAY, JSON.stringify(watched)],
    );
    if (rows.length > 0) {
      const latest = new Map<string, { name: string; result: string; text: string }>();
      for (const r of rows) latest.set(r.name, { name: r.name, result: r.result, text: r.text });
      const out = await send(`watch:${day}`, watchSummaryMail(day, watched.filter((n) => latest.has(n)).map((n) => latest.get(n)!)), { once: true });
      if (out === "failed") break;
    }
    ctx.notes.set("watch:done", day, ctx.now);
  }
  ctx.notes.delete("watch:gap");
  await ctx.deps.db.batch(ctx.notes.statements());
}

/** On Mondays (UTC): the safety copy's weekly all-clear, only when every day of the past week passed on both sides. */
async function weeklyStep(ctx: CheckContext, send: Send, room: (cost: number) => boolean, s: MonitorSummary): Promise<void> {
  if (new Date(ctx.now).getUTCDay() !== 1) return;
  const facts = await safetyFacts(ctx);
  if (facts.kind !== "status") return;
  const today = dayStart(ctx.now);
  const monday = utcDay(today - 7 * DAY);
  for (let d = today - 7 * DAY; d < today; d += DAY) {
    if (!SIDES.every((side) => passedOn(ctx, side, utcDay(d)))) return;
  }
  if (!room(3)) {
    s.stoppedEarly = true;
    return;
  }
  // A side whose first pass has not finished has no count yet (null): it adds nothing.
  const files = (facts.status.run.copies.private ?? 0) + (facts.status.run.copies.public ?? 0);
  await send(`weekly:${monday}`, weeklyMail(monday, files), { once: true });
}

/**
 * The scheduled jobs (Plan 7c): every job's row, when the tick last ran and when the jobs were started,
 * in one call. Null on a database without the schedule (migration 0037).
 */
async function readJobsSchedule(deps: Deps): Promise<CheckContext["schedule"]> {
  try {
    return await readState(deps.db);
  } catch (err) {
    if (isBeforeJobs(err)) return null;
    throw err;
  }
}

/**
 * Once a week (the UTC week from Monday), while a scheduled job is paused on the Admin page: one mail
 * naming each paused job and since when, so a pause that stops real work (a paused billing sweep sends
 * no warning and removes nothing) is never forgotten (Plan 7c).
 */
async function pausedStep(ctx: CheckContext, send: Send, room: (cost: number) => boolean, s: MonitorSummary): Promise<void> {
  // Only while the scheduled jobs are started: after jobs-stop the separate commands run a paused job again.
  if (ctx.schedule?.startedAt == null) return;
  const paused = (ctx.schedule.rows ?? []).filter((r) => r.enabled === 0);
  if (paused.length === 0) return;
  if (!room(3)) {
    s.stoppedEarly = true;
    return;
  }
  const today = dayStart(ctx.now);
  const monday = utcDay(today - ((new Date(today).getUTCDay() + 6) % 7) * DAY);
  await send(`paused:${monday}`, pausedJobsMail(paused.map((r) => ({ job: r.job, since: r.paused_at }))), { once: true });
}

/** The billing sweep paused on the Admin page, while the scheduled jobs are started (as pausedStep and the timer check read it). */
function sweepPaused(ctx: CheckContext): boolean {
  if (ctx.schedule?.startedAt == null) return false;
  return (ctx.schedule.rows ?? []).some((r) => r.job === "billing-sweep" && r.enabled === 0);
}

/** What a run says, one line each. No line holds an address. The admin command prints these; the Worker logs them. */
export function monitorLines(s: MonitorSummary): string[] {
  if (s.alreadyRunning) return ["The monitor is already running. Nothing was done."];
  const lines = ["Monitor run done."];
  for (const r of s.results) lines.push(`${r.name} (${r.level}): ${r.result}, ${r.text}`);
  for (const name of s.silent) lines.push(`${name}: could not be checked this run.`);
  if (s.mail === "off") lines.push("Mail is off, so no monitor mail was sent.");
  else if (s.mail === "no_address") lines.push("No operator address is set (OPERATOR_MAIL_TO), so no monitor mail was sent.");
  else lines.push(`Monitor mails sent: ${s.mailsSent}. Not sent, tried again next run: ${s.mailsFailed}.`);
  if (s.mailsUnconfirmed > 0) lines.push(`Monitor mails handed to the mail server but never confirmed, not sent again: ${s.mailsUnconfirmed}.`);
  if (s.errors.length > 0) lines.push("Part of the run stopped on an unexpected error; the next run says so.");
  if (s.stoppedEarly) lines.push("The run stopped at its call budget; the next run goes on.");
  return lines;
}

/**
 * One run within the call budget of one invocation (SUBREQUEST_BUDGET), on deps of its own meter.
 * The Worker's scheduled handler shares one meter with the sweeps instead (src/scheduled.ts).
 */
export async function monitorWithinBudget(deps: Deps, opts: Omit<MonitorOptions, "calls">, log: (line: string) => void = (line) => console.log(line)): Promise<{ summary: MonitorSummary; calls: number }> {
  const meter = metered(deps);
  const summary = await runMonitor(meter.deps, { ...opts, calls: meter.calls });
  for (const line of monitorLines(summary)) log(line);
  return { summary, calls: meter.calls() };
}
