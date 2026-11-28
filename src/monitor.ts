// The monitor: the operator's checks of the service, in the way a remote monitoring tool watches
// machines. Each check has a stable name, a level (`urgent`, `watch` or `info`), an expected
// interval, and a result (`ok`, `warning` or `failed`) with one line of plain text and a time.
// The latest result of each is stored, with a history of 30 days (migration 0028). A check that
// has not reported within twice its interval counts as failed. No platform API.
//
// One entry point, runMonitor, safe to run every hour, late, or twice at once: the server's admin
// command `monitor` (Node, src/node/admin.ts) and the Worker's scheduled handler (Cloudflare,
// src/cloudflare/entry.ts). No route of the app reaches it or any of its data: what it stores is
// the operator's alone, and no workspace's session or token can read it.
//
// A run, in order:
// 1. takes the run lock (a row in monitor_note that expires after LOCK_MS): a second run while one
//    holds it does nothing and says so;
// 2. reads its state (its notes, the latest results, the open incidents, when each timer job last
//    ran) and notes that the monitor ran;
// 3. runs every check; a check that throws reports nothing this run, and its last result stands
//    until it is older than twice its interval, when it counts as failed;
// 4. stores the results (a row of history when a result changes, else at most one an hour) and
//    its notes, in one batch;
// 5. the mails: urgent incidents (a failure mail at once, again at most once per 24 hours while it
//    lasts, and once when it is over), the daily summary of the `watch` checks, the sign-up digest
//    (the `info` check of this round), and on Mondays the safety copy's weekly all-clear;
// 6. deletes history, notes and mail records it no longer needs, and lets the lock go.
//
// Every mail is claimed in monitor_mail under a key that names what it is about before it is
// handed to the mail server, so two runs never send the same one; the claim is confirmed once the
// mail server took it. A send that failed is recorded and tried again at the next run, never
// thrown. The digest, the watch summary and the weekly mail are sent once per day or week at most,
// also across restarts: one whose sending was handed over and then failed (it may have arrived)
// is not sent again. Without an operator address (OPERATOR_MAIL_TO), or with mail off, every result
// is recorded and nothing is sent.
import { billingConfigured } from "./billing-rules.ts";
import { SUBREQUEST_BUDGET, metered } from "./budget.ts";
import { JOBS, jobRanStatement, type Job } from "./job-runs.ts";
import { NO_MAIL } from "./mail.ts";
import { DAY, HOUR, ROUND_ONE_CHECKS, SIDES, dayStart, passedOn, safetyFacts, utcDay } from "./monitor-checks.ts";
import { digestHasLines, digestLines } from "./monitor-digest.ts";
import {
  DIGEST_LINES,
  NOT_REPORTED,
  OUTGOING_MAILS,
  TIMER_MAILS,
  digestMail,
  safetyBackMail,
  safetyNeedsLookMail,
  watchSummaryMail,
  weeklyMail,
  type MailText,
} from "./monitor-mail.ts";
import { mailOf, type Deps, type Stmt } from "./ports.ts";

export type Level = "urgent" | "watch" | "info";
export type Result = "ok" | "warning" | "failed";

/** What a check says in one run. `mail`: the failure mail an urgent check wants sent instead of its group's own. */
export type Report = { result: Result; text: string; mail?: MailText };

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
    this.rows.set(key, { value, at });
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
  /** When each timer job last ran, as read before this run noted its own start. */
  jobs: Map<Job, number>;
  /** The site has a mailer. */
  mailOn: boolean;
  /** The site has billing switched on. */
  billing: boolean;
  cache: Map<string, unknown>;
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
  /** The failure mail for a failing check that names none of its own: the one line in the group's "needs a look" mail. */
  needsLook(line: string): MailText;
  /** The mail that says it is over; `reportedOn` is when the first failure mail went out. */
  back(reportedOn: number): MailText;
  /** Whether a group whose checks all pass again is over now. Default: yes. */
  over?(ctx: CheckContext): Promise<boolean>;
  /** The order in which failing checks choose the failure mail. Default: the order of the checks. */
  prefer?: string[];
};

/** The groups of round 1. A group not named here mails with the outgoing-mail wording's pattern. */
export const ALERT_GROUPS: Readonly<Record<string, AlertGroup>> = {
  safety: {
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
  "timer-jobs": { needsLook: TIMER_MAILS.needsLook, back: TIMER_MAILS.back },
  "outgoing-mail": { needsLook: OUTGOING_MAILS.needsLook, back: OUTGOING_MAILS.back },
};

/** The sign-up digest's check (info): its result is what the digest did. */
export const DIGEST_CHECK = { name: "sign-up-digest", level: "info" as const, intervalMs: HOUR };

/** How long the run lock holds when a run stops without letting it go. */
export const LOCK_MS = 30 * 60_000;
/** A history row at most this often per check while its result stays the same. */
const LOG_EVERY_MS = 55 * 60_000;
/** How long the history is kept. */
export const HISTORY_MS = 30 * DAY;
/** A claim on a failure mail older than this, never confirmed, is taken again (the run that made it stopped). */
const CLAIM_STALE_MS = HOUR;
/** Past days the digest and the watch summary catch up on after missed runs. */
export const CATCH_UP_DAYS = 3;
/** The calls a metered run keeps in hand for its end: the last writes and the lock. */
const CALLS_KEPT = 3;
const TEXT_MAX = 400;

export type MonitorOptions = {
  /** The operator's address (OPERATOR_MAIL_TO, checked by the caller), or null: nothing is mailed. */
  operatorTo: string | null;
  store: "r2" | "disk";
  /** Replaces the checks of round 1 (tests). The digest's check is always the monitor's own. */
  checks?: readonly Check[];
  /** Replaces the groups (tests). */
  groups?: Readonly<Record<string, AlertGroup>>;
  /** The calls made so far on these deps, when they are metered for one invocation (the Worker's scheduled handler). */
  calls?: () => number;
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
};

type CheckRow = { name: string; level: Level; interval_ms: number; result: Result; text: string; at: number; since: number; logged_at: number };
type AlertRow = { grp: string; opened_at: number; mails: number; first_mail_at: number | null; last_mail_at: number | null; closed_at: number | null; recovery: number };

const cut = (text: string) => {
  const chars = [...text.replace(/[\p{Cc}\p{Zl}\p{Zp}]/gu, " ").trim()];
  const t = chars.length > TEXT_MAX ? chars.slice(0, TEXT_MAX - 1).join("") + "…" : chars.join("");
  return t === "" ? "-" : t;
};

/** Takes the run lock: its token, or null when another run holds it. Two calls. */
async function takeLock(deps: Deps, now: number): Promise<string | null> {
  await deps.db.run("DELETE FROM monitor_note WHERE key = 'lock' AND at <= ?", [now]);
  const token = [...crypto.getRandomValues(new Uint8Array(8))].map((b) => b.toString(16).padStart(2, "0")).join("");
  const took = await deps.db.run("INSERT INTO monitor_note (key, value, at) VALUES ('lock', ?, ?) ON CONFLICT (key) DO NOTHING", [token, now + LOCK_MS]);
  return took.changes === 1 ? token : null;
}

/**
 * One run of the monitor (see the top of this file). Never throws for a check or a mail; a
 * database that fails throws, as the sweeps do, and the caller says one fixed line.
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
  };
  const calls = opts.calls;
  const room = (cost: number) => calls === undefined || calls() + cost + CALLS_KEPT <= SUBREQUEST_BUDGET;
  const start = deps.now();
  const token = await takeLock(deps, start);
  if (token === null) {
    s.alreadyRunning = true;
    return s;
  }
  try {
    await underLock(deps, opts, s, room);
  } finally {
    await deps.db.run("DELETE FROM monitor_note WHERE key = 'lock' AND value = ?", [token]);
  }
  return s;
}

async function underLock(deps: Deps, opts: MonitorOptions, s: MonitorSummary, room: (cost: number) => boolean): Promise<void> {
  const now = deps.now();
  const noteRows = await deps.db.all<{ key: string; value: string; at: number }>("SELECT key, value, at FROM monitor_note WHERE key != 'lock'");
  const notes = new Notes(noteRows);
  const checkRows = new Map((await deps.db.all<CheckRow>("SELECT name, level, interval_ms, result, text, at, since, logged_at FROM monitor_check")).map((r) => [r.name, r]));
  const jobs = new Map<Job, number>();
  for (const r of await deps.db.all<{ job: string; last_ran_at: number }>("SELECT job, last_ran_at FROM job_run")) if ((JOBS as readonly string[]).includes(r.job)) jobs.set(r.job as Job, r.last_ran_at);
  const ran = jobRanStatement("monitor", now);
  await deps.db.run(ran.sql, ran.params);
  if (notes.get("first-run") === undefined) notes.set("first-run", "1", now);

  const ctx: CheckContext = { deps, now, notes, store: opts.store, jobs, mailOn: mailOf(deps) !== NO_MAIL, billing: billingConfigured(deps.config), cache: new Map() };
  const checks = opts.checks ?? ROUND_ONE_CHECKS;
  const groups = opts.groups ?? ALERT_GROUPS;

  // 3. The checks.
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
    if (now - since > 2 * check.intervalMs) reports.set(check.name, { result: "failed", text: cut(`${check.name} ${NOT_REPORTED(since)}`) });
  }

  // 4. The results and the notes, in one batch.
  const stmts: Stmt[] = [];
  for (const check of checks) {
    const r = reports.get(check.name);
    if (r === undefined) continue;
    stmts.push(...resultStatements(check, r, checkRows.get(check.name), now));
  }
  stmts.push(...notes.statements());
  await deps.db.batch(stmts);

  // 5. The mails.
  const mailer = s.mail === "on" ? opts.operatorTo : null;
  const send = mailer === null ? null : sender(deps, mailer, s);
  if (!room(4)) {
    s.stoppedEarly = true;
  } else {
    await alerts(ctx, checks, groups, reports, send, room, s);
  }

  // The digest (the info check) and the watch summary, for the previous day and any missed ones.
  const digest = await digestStep(ctx, send, room, s);
  if (digest !== null) {
    const r = { ...digest, text: cut(digest.text) };
    reports.set(DIGEST_CHECK.name, r);
    await deps.db.batch([...resultStatements(DIGEST_CHECK, r, checkRows.get(DIGEST_CHECK.name), now), ...notes.statements()]);
  }
  if (send !== null) await watchStep(ctx, checks, send, room, s);
  if (send !== null) await weeklyStep(ctx, send, room, s);

  for (const check of [...checks, DIGEST_CHECK]) {
    const r = reports.get(check.name);
    if (r !== undefined) s.results.push({ name: check.name, level: check.level, result: r.result, text: r.text });
  }

  // 6. What is no longer needed.
  if (room(1)) {
    const oldPass = `pass:%`;
    await deps.db.batch([
      { sql: "DELETE FROM monitor_history WHERE at < ?", params: [now - HISTORY_MS] },
      { sql: "DELETE FROM monitor_note WHERE key LIKE ? AND at < ?", params: [oldPass, now - HISTORY_MS] },
      { sql: "DELETE FROM monitor_mail WHERE coalesce(sent_at, failed_at, claimed_at, 0) < ?", params: [now - 3 * HISTORY_MS] },
      ...notes.statements(),
    ]);
  }
}

/** The statements that store one check's result: its latest row, and a row of history when it changed or an hour has passed. */
function resultStatements(check: Pick<Check, "name" | "level" | "intervalMs">, r: Report, row: CheckRow | undefined, now: number): Stmt[] {
  const changed = row === undefined || row.result !== r.result;
  const log = changed || now - row.logged_at >= LOG_EVERY_MS;
  const since = changed ? now : row.since;
  const out: Stmt[] = [
    {
      sql:
        "INSERT INTO monitor_check (name, level, interval_ms, result, text, at, since, logged_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)" +
        " ON CONFLICT (name) DO UPDATE SET level = excluded.level, interval_ms = excluded.interval_ms, result = excluded.result, text = excluded.text, at = excluded.at, since = excluded.since, logged_at = excluded.logged_at",
      params: [check.name, check.level, check.intervalMs, r.result, r.text, now, since, log ? now : row!.logged_at],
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
 */
function sender(deps: Deps, to: string, s: MonitorSummary): Send {
  return async (key, mail, { once, after = [] }) => {
    const now = deps.now();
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
      await deps.db.run("UPDATE monitor_mail SET claimed_at = NULL, failures = failures + 1, failed_at = ? WHERE key = ? AND sent_at IS NULL", [deps.now(), key]);
      s.mailsFailed += 1;
      return "failed";
    }
    await deps.db.batch([{ sql: "UPDATE monitor_mail SET sent_at = ? WHERE key = ?", params: [deps.now(), key] }, ...after]);
    s.mailsSent += 1;
    return "sent";
  };
}

/** The groups' incidents: opened, mailed, reminded, closed and said to be over. */
async function alerts(
  ctx: CheckContext,
  checks: readonly Check[],
  groups: Readonly<Record<string, AlertGroup>>,
  reports: Map<string, Report>,
  send: Send | null,
  room: (cost: number) => boolean,
  s: MonitorSummary,
): Promise<void> {
  const { deps, now } = ctx;
  const urgent = checks.filter((c) => c.level === "urgent");
  const names = [...new Set(urgent.map((c) => c.group ?? c.name))];
  if (names.length === 0) return;
  const rows = new Map((await deps.db.all<AlertRow>("SELECT grp, opened_at, mails, first_mail_at, last_mail_at, closed_at, recovery FROM monitor_alert")).map((r) => [r.grp, r]));
  for (const name of names) {
    if (!room(4)) {
      s.stoppedEarly = true;
      return;
    }
    const group = groups[name] ?? { needsLook: OUTGOING_MAILS.needsLook, back: OUTGOING_MAILS.back };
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
    let row = rows.get(name);
    if (failing.length > 0) {
      if (row === undefined || row.closed_at !== null) {
        row = { grp: name, opened_at: now, mails: 0, first_mail_at: null, last_mail_at: null, closed_at: null, recovery: 0 };
        await deps.db.run(
          "INSERT INTO monitor_alert (grp, opened_at, mails, first_mail_at, last_mail_at, closed_at, recovery) VALUES (?, ?, 0, NULL, NULL, NULL, 0)" +
            " ON CONFLICT (grp) DO UPDATE SET opened_at = excluded.opened_at, mails = 0, first_mail_at = NULL, last_mail_at = NULL, closed_at = NULL, recovery = 0",
          [name, now],
        );
      }
      const due = row.mails === 0 || row.last_mail_at === null || now - row.last_mail_at >= DAY;
      if (send === null || !due) continue;
      const first = failing[0];
      const mail = first.r.mail ?? group.needsLook(first.r.text);
      const key = `alert:${name}:${row.opened_at}:${row.mails}`;
      await send(key, mail, {
        once: false,
        after: [
          {
            sql: "UPDATE monitor_alert SET mails = mails + 1, last_mail_at = ?, first_mail_at = coalesce(first_mail_at, ?) WHERE grp = ? AND opened_at = ? AND mails = ?",
            params: [now, now, name, row.opened_at, row.mails],
          },
        ],
      });
      continue;
    }
    if (row === undefined) continue;
    if (row.closed_at === null) {
      if (group.over !== undefined && !(await group.over(ctx))) continue;
      row = { ...row, closed_at: now, recovery: row.mails > 0 ? 1 : 0 };
      await deps.db.run("UPDATE monitor_alert SET closed_at = ?, recovery = ? WHERE grp = ? AND opened_at = ? AND closed_at IS NULL", [now, row.recovery, name, row.opened_at]);
    }
    if (row.recovery === 1 && send !== null) {
      await send(`recovered:${name}:${row.opened_at}`, group.back(row.first_mail_at ?? row.opened_at), {
        once: false,
        after: [{ sql: "UPDATE monitor_alert SET recovery = 0 WHERE grp = ? AND opened_at = ?", params: [name, row.opened_at] }],
      });
    }
  }
}

/** The days, oldest first, a daily mail of `kind` covers in this run: those after its start note up to yesterday, at most CATCH_UP_DAYS back. */
function daysToCover(ctx: CheckContext, kind: string): string[] {
  const today = dayStart(ctx.now);
  const key = `${kind}:from`;
  // A first run covers the previous day only: never a back-fill of the days before the monitor.
  if (ctx.notes.get(key) === undefined) ctx.notes.set(key, utcDay(today - DAY), ctx.now);
  const from = ctx.notes.get(key)!.value;
  const days: string[] = [];
  for (let d = today - CATCH_UP_DAYS * DAY; d < today; d += DAY) {
    const day = utcDay(d);
    if (day >= from) days.push(day);
  }
  return days;
}

/** The sign-up digest for the previous day and any missed ones: the info check's result, or null when the run had no room left. */
async function digestStep(ctx: CheckContext, send: Send | null, room: (cost: number) => boolean, s: MonitorSummary): Promise<Report | null> {
  if (s.mail === "off") return { result: "ok", text: DIGEST_LINES.mailOff };
  if (s.mail === "no_address" || send === null) return { result: "ok", text: DIGEST_LINES.noAddress };
  const days = daysToCover(ctx, "digest");
  if (days.length === 0) return { result: "ok", text: DIGEST_LINES.waiting };
  let report: Report = { result: "ok", text: DIGEST_LINES.nothing(days[days.length - 1]) };
  for (const day of days) {
    const done = await ctx.deps.db.first<{ sent_at: number | null; claimed_at: number | null }>("SELECT sent_at, claimed_at FROM monitor_mail WHERE key = ?", [`digest:${day}`]);
    if (done !== null && (done.sent_at !== null || done.claimed_at !== null)) {
      if (done.sent_at !== null) report = { result: "ok", text: DIGEST_LINES.sent(day) };
      continue;
    }
    if (!room(10)) {
      s.stoppedEarly = true;
      return report;
    }
    const lines = await digestLines(ctx.deps, Date.parse(`${day}T00:00:00Z`));
    if (!digestHasLines(lines)) {
      report = { result: "ok", text: DIGEST_LINES.nothing(day) };
      continue;
    }
    const out = await send(`digest:${day}`, digestMail(day, lines), { once: true });
    report = out === "sent" || out === "already" ? { result: "ok", text: DIGEST_LINES.sent(day) } : out === "failed" ? { result: "warning", text: DIGEST_LINES.failed(day) } : report;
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
      return;
    }
    const start = Date.parse(`${day}T00:00:00Z`);
    const rows = await ctx.deps.db.all<{ name: string; result: Result; text: string; at: number }>(
      "SELECT name, result, text, at FROM monitor_history WHERE result != 'ok' AND at >= ? AND at < ? AND name IN (SELECT value FROM json_each(?)) ORDER BY at, rowid",
      [start, start + DAY, JSON.stringify(watched)],
    );
    if (rows.length === 0) continue;
    const latest = new Map<string, { name: string; result: string; text: string }>();
    for (const r of rows) latest.set(r.name, { name: r.name, result: r.result, text: r.text });
    await send(`watch:${day}`, watchSummaryMail(day, watched.filter((n) => latest.has(n)).map((n) => latest.get(n)!)), { once: true });
  }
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
  if (s.stoppedEarly) lines.push("The run stopped at its call budget; the next run goes on.");
  return lines;
}

/**
 * One run within the call budget of one invocation (SUBREQUEST_BUDGET), as the Worker's scheduled
 * handler runs it: the deps are metered here and each line goes to `log`.
 */
export async function monitorWithinBudget(deps: Deps, opts: Omit<MonitorOptions, "calls">, log: (line: string) => void = (line) => console.log(line)): Promise<{ summary: MonitorSummary; calls: number }> {
  const meter = metered(deps);
  const summary = await runMonitor(meter.deps, { ...opts, calls: meter.calls });
  for (const line of monitorLines(summary)) log(line);
  return { summary, calls: meter.calls() };
}
