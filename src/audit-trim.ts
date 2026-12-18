// The audit trim (0.1.78): the audit record (src/audit.ts) is kept for AUDIT_KEEP_DAYS days
// (default 365) and the rows older than that are deleted, except the rows of a workspace an
// operator has put on hold. No platform API and no web framework, and no route reaches any of
// it: it runs only from the server's admin command (`audit-trim`, `audit-hold`, Node) and the
// Worker's scheduled handler.
//
// Two settings, read by the trim only, never by the app:
//
// - AUDIT_KEEP_DAYS: how many days an audit row is kept, a whole number from 30 to 3650.
//   Unset or empty is 365. Anything else is refused: the trim then deletes nothing and says
//   the one fixed line for it, since falling back to a default could delete rows the operator
//   meant to keep.
// - AUDIT_ADMIN_KEEP_DAYS: how many days a row of an admin's or the server operator's action
//   (ADMIN_EVENTS, src/audit.ts) is kept, the same rule as AUDIT_KEEP_DAYS; unset or empty is 2555
//   (7 years). An admin row is never kept for fewer days than AUDIT_KEEP_DAYS says: the larger of the
//   two applies to it. A value it cannot use is refused as AUDIT_KEEP_DAYS's is.
// - AUDIT_TRIM: `on` (any case, spaces around allowed) lets the trim delete. Anything else,
//   unset included, is off: the trim only counts what it would delete and changes nothing.
//   `audit-trim --dry-run` does the same for one run with AUDIT_TRIM=on.
//
// What is deleted: a row of the `audit` table whose `at` is earlier than the run's clock minus
// AUDIT_KEEP_DAYS days (AUDIT_ADMIN_KEEP_DAYS days for an admin row), and whose workspace_id is null or names no row of `audit_hold`
// (migration 0029). A row exactly AUDIT_KEEP_DAYS days old is kept. The trim's own records
// (`audit_trimmed`) are never deleted. Nothing of any other table is ever deleted, but the rows of idea_change
// (migration 0052, src/ideas.ts) that a deleted row names by its id: the text an admin's change of an idea replaced,
// which would name nothing once its row is gone. They go in the same write, before the rows that name them. The delete runs
// in batches of TRIM_BATCH rows, each one write of its delete statement, which reads the holds as
// it runs, and its own `audit_trimmed` row with its count, so a batch holds the database for a
// moment only, no row is ever deleted without the record of it, a hold set while the trim runs
// protects every row the following batches would have taken, two runs at once only split the work
// between them, and a run stopped at any point leaves only rows that were due, which the next run
// deletes.
//
// A sanity bound, because a wrong clock makes every row look old. Before it deletes, one
// statement counts the rows, the due rows, and reads the newest row's time. It deletes nothing,
// and says why in one fixed line, when:
// - the newest row is more than a day after the run's clock: the clock is wrong now, or it was
//   ahead when those rows were written. The line says how many there are, the earliest and the
//   latest; `audit-trim --future` shows the same without trimming. Nothing lets this through;
// - the table holds LARGE_MIN_ROWS rows or more and more than half of the rows no hold keeps are
//   due (`large`), or, whatever the size, every row no hold keeps is due and there is one at
//   least (`all_due`): a first run on an old install looks like this, and so does a clock set far
//   ahead. Held rows are left out of the comparison, since the trim can never take them, so a
//   large held workspace does not dilute it. On Node `audit-trim --allow-large` lets either
//   through for that one run. On Workers the var AUDIT_TRIM_ALLOW_DUE
//   does, but only while the rows due are no more than its number: the operator sets it to the
//   count the refusal names, and removes it once the backlog is gone (each run says when it is
//   set). A value that is no whole number, or that is more than the rows no hold keeps, is
//   unusable: it lets nothing through, so a number written once as "large enough for ever" never
//   turns the bound off, and each run says so in one fixed line that never holds the value. A
//   run on Node stops after NODE_MAX_BATCHES batches; the next run goes on.
//
// It says counts and times only, never a row's content.
import { adminActionSql, auditStatement } from "./audit.ts";
import { SUBREQUEST_BUDGET, metered } from "./budget.ts";
import { DAY_MS } from "./lifetimes.ts";
import { isBeforeIdeas } from "./idea-removal.ts";
import { isNotNullViolation, type Deps, type Stmt } from "./ports.ts";

/** The setting of how long audit rows are kept, in days. */
export const AUDIT_KEEP_SETTING = "AUDIT_KEEP_DAYS";
/** The setting of how long the rows of the admin's and the server operator's actions are kept, in days. */
export const AUDIT_ADMIN_KEEP_SETTING = "AUDIT_ADMIN_KEEP_DAYS";
/** The setting that lets the trim delete: `on`, else it only counts. */
export const AUDIT_TRIM_SETTING = "AUDIT_TRIM";

/** The days an audit row is kept when AUDIT_KEEP_DAYS is not written: a year. */
export const DEFAULT_KEEP_DAYS = 365;
/** The days an admin row is kept when AUDIT_ADMIN_KEEP_DAYS is not written: 7 years. */
export const DEFAULT_ADMIN_KEEP_DAYS = 2555;
/** The fewest days AUDIT_KEEP_DAYS may say. */
export const MIN_KEEP_DAYS = 30;
/** The most days AUDIT_KEEP_DAYS may say: ten years. */
export const MAX_KEEP_DAYS = 3650;
/** Rows one delete statement takes at most. */
export const TRIM_BATCH = 500;
/** How many times a batch whose count changed under it (a hold set in between) is counted again before the run gives up. */
const TRIM_TRIES = 5;
/** Calls left unused under the budget of one Worker invocation, for the last count and one to spare (each batch writes its own record, D3). */
const CALLS_KEPT = 2;
/** The fewest calls a Worker trim starts with: the probe and one batch (its count, then its delete with its record), besides the CALLS_KEPT. */
export const TRIM_MIN_CALLS = 3 + CALLS_KEPT;
/** What the Worker's trim says when AUDIT_TRIM is not on: it reads nothing, so it counts nothing either. */
export const TRIM_OFF_UNREAD = `Audit trim is off (${AUDIT_TRIM_SETTING} is not on): nothing was read or deleted.`;
/** What the Worker's trim says when the steps before it left it less than TRIM_MIN_CALLS. */
export const TRIM_NO_ROOM = "audit trim: the steps before it left too little of this run's call budget, so it read and deleted nothing; the next run goes on.";
/** The most delete statements one run of the admin command makes: 100,000 rows; the next run goes on. */
export const NODE_MAX_BATCHES = 200;
/** From this many rows on, a run that finds more than half of them due refuses (see the top). */
export const LARGE_MIN_ROWS = 1000;
/** How far after the clock the newest row may be before the clock is taken to be wrong. */
export const FUTURE_SLACK_MS = DAY_MS;
/** The Worker var that lets a large trim through while the rows due are no more than its number. */
export const AUDIT_ALLOW_DUE_SETTING = "AUDIT_TRIM_ALLOW_DUE";

const iso = (ms: number) => new Date(ms).toISOString();

/** What lets a refused large or all-due trim through on this target. */
function allowHow(target: "node" | "worker", due: number): string {
  return target === "node"
    ? "check the server's clock, then run audit-trim --allow-large once"
    : `check the clock, then set the var ${AUDIT_ALLOW_DUE_SETTING} to ${due}; it lets through only while the rows due are no more than it, and it may be no more than the audit rows no hold keeps, so set it again to the count each later refusal names, lower or higher, and remove it once they are cleared`;
}

/** The fixed line of a refused large trim: how many rows are due of the rows no hold keeps, and what lets it through on this target. */
export function LARGE_REFUSED(target: "node" | "worker", due: number, unheld: number, now: number): string {
  return `Audit trim refused: ${due} of the ${unheld} audit rows no hold keeps are due, more than half, as a clock set too far ahead would also make them. Nothing was deleted. The clock says ${iso(now)}: ${allowHow(target, due)}.`;
}

/** The fixed line of a trim refused because every row it could delete is due, whatever the size of the record. */
export function ALL_DUE_REFUSED(target: "node" | "worker", due: number, now: number): string {
  return `Audit trim refused: all ${due} audit rows no hold keeps are due, as a clock set too far ahead would also make them. Nothing was deleted. The clock says ${iso(now)}: ${allowHow(target, due)}.`;
}

/**
 * The fixed line of a trim refused for rows from after the clock: how many, the earliest and the
 * latest, and the two ways it comes about. A clock wrong now is put right; rows written while the
 * clock was ahead stay ahead of a clock that is right again, and nothing lets the trim past them
 * (README, "How long it is kept", says how an operator goes on).
 */
export function FUTURE_REFUSED(target: "node" | "worker", ahead: number, first: number, last: number, now: number): string {
  const rowsAre = ahead === 1 ? "1 audit row is" : `${ahead} audit rows are`;
  const see = target === "node" ? "audit-trim --future shows their times, and the README (How long it is kept) says how to go on" : "the README (How long it is kept) says how to go on";
  return `Audit trim refused: ${rowsAre} dated more than a day after this run's clock (${iso(now)}), the earliest ${iso(first)}, the latest ${iso(last)}. Nothing was deleted. Either the clock is wrong now: put it right and run it again. Or it was ahead when those rows were written and is right now: then the trim deletes nothing while they are there; ${see}.`;
}

/** The rows from more than FUTURE_SLACK_MS after the clock, the ones that make the trim refuse: how many, the earliest, the latest. Reads only. */
export async function futureAuditRows(deps: Deps): Promise<{ count: number; first: number | null; last: number | null; now: number }> {
  const now = deps.now();
  const r = await deps.db.first<{ n: number; first: number | null; last: number | null }>("SELECT count(*) AS n, min(at) AS first, max(at) AS last FROM audit WHERE at > ?", [now + FUTURE_SLACK_MS]);
  return { count: r?.n ?? 0, first: r?.first ?? null, last: r?.last ?? null, now };
}

/** What `audit-trim --future` says: counts and times only. */
export function futureAuditLines(f: { count: number; first: number | null; last: number | null; now: number }): string[] {
  if (f.count === 0) return [`No audit row is dated more than a day after the clock (${iso(f.now)}). Nothing was changed.`];
  return [`Audit rows dated more than a day after the clock (${iso(f.now)}): ${f.count}, the earliest ${iso(f.first!)}, the latest ${iso(f.last!)}. Nothing was changed.`];
}

/** The one line for an AUDIT_TRIM_ALLOW_DUE that is set but cannot be used. It never repeats the value. */
export const ALLOW_DUE_UNUSABLE = `audit trim: ${AUDIT_ALLOW_DUE_SETTING} is set but cannot be used (a whole number of rows, no more than the audit rows no hold keeps), so it lets nothing through.`;

/** The line `audit-hold ... on` adds: the rows no hold can keep. */
export const HOLD_NOT_HELD = "Rows that name no workspace (a visitor's link and sign-in on a shared tour, a checkout that matched no workspace) are not held.";

/** AUDIT_TRIM_ALLOW_DUE: a whole number of rows, or null for anything else. */
export function allowDueSetting(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) return raw;
  if (typeof raw !== "string" || !/^[0-9]{1,12}$/.test(raw.trim())) return null;
  return Number(raw.trim());
}

/** The one fixed line for an AUDIT_KEEP_DAYS that cannot be used. It never repeats the value. */
export const KEEP_UNUSABLE = `audit trim: ${AUDIT_KEEP_SETTING} is not a whole number of days from ${MIN_KEEP_DAYS} to ${MAX_KEEP_DAYS}, so nothing was deleted. Correct or remove the line.`;

/**
 * AUDIT_KEEP_DAYS: unset, null or empty (spaces only included) is DEFAULT_KEEP_DAYS; digits only,
 * MIN_KEEP_DAYS to MAX_KEEP_DAYS once leading zeros are dropped, are that many days (a Worker
 * var written as a JSON number is read as its digits); anything else is null, and the trim
 * deletes nothing.
 */
export function keepDaysSetting(raw: unknown): number | null {
  if (raw === undefined || raw === null) return DEFAULT_KEEP_DAYS;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) raw = String(raw);
  if (typeof raw !== "string") return null;
  const text = raw.trim();
  if (text === "") return DEFAULT_KEEP_DAYS;
  if (!/^[0-9]{1,9}$/.test(text)) return null;
  const n = Number(text);
  return n >= MIN_KEEP_DAYS && n <= MAX_KEEP_DAYS ? n : null;
}

/** The one fixed line for an AUDIT_ADMIN_KEEP_DAYS that cannot be used. It never repeats the value. */
export const ADMIN_KEEP_UNUSABLE = `audit trim: ${AUDIT_ADMIN_KEEP_SETTING} is not a whole number of days from ${MIN_KEEP_DAYS} to ${MAX_KEEP_DAYS}, so nothing was deleted. Correct or remove the line.`;

/** AUDIT_ADMIN_KEEP_DAYS: keepDaysSetting's rule, with DEFAULT_ADMIN_KEEP_DAYS when unset or empty. */
export function adminKeepDaysSetting(raw: unknown): number | null {
  if (raw === undefined || raw === null || (typeof raw === "string" && raw.trim() === "")) return DEFAULT_ADMIN_KEEP_DAYS;
  return keepDaysSetting(raw);
}

/** AUDIT_TRIM: `on`, in any case, with spaces around it. Anything else, absent included, is off. */
export function auditTrimSwitchedOn(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim().toLowerCase() === "on";
}

/** Older than the bound of its kind: the admin rows' bound, then every other row's (two values). */
// The admin rows are the page's admin actions, by the one shared rule (rework round 6, N2): the sweep's own rows are not.
const OLD_SQL = `(CASE WHEN ${adminActionSql("")} THEN at < ? ELSE at < ? END)`;
/** The rows old enough for the trim: older than the bound of their kind (OLD_SQL's two values), in no held workspace. The sanity bound counts these, as before. */
const DUE_SQL = `${OLD_SQL} AND (workspace_id IS NULL OR workspace_id NOT IN (SELECT h.workspace_id FROM audit_hold h))`;
/**
 * The rows the trim takes: the due rows but its own records (rework round 2, D3). An `audit_trimmed` row
 * is never deleted, so the record always holds every deletion there ever was.
 */
const DELETABLE_SQL = `${DUE_SQL} AND event <> 'audit_trimmed'`;
/** Rows that no hold keeps, whatever their age. */
const UNHELD_SQL = "workspace_id IS NULL OR workspace_id NOT IN (SELECT h.workspace_id FROM audit_hold h)";
/** Rows other than the trim's and the hold's own records, which the all-due rule leaves out. */
const NOT_BOOKKEEPING_SQL = "event NOT IN ('audit_trimmed', 'audit_hold_on', 'audit_hold_off')";
/** Old rows that a hold keeps (OLD_SQL's two values). */
const HELD_SQL = `${OLD_SQL} AND workspace_id IN (SELECT h.workspace_id FROM audit_hold h)`;

/** What one trim did, in counts and times. */
export type AuditTrimSummary = {
  /** `deleted` when it could delete, `counted` when it only counted (AUDIT_TRIM off, or a dry run), `refused` for an AUDIT_KEEP_DAYS that cannot be used. */
  mode: "deleted" | "counted" | "refused";
  /** Why it only counted, when it did: off, a dry run, or the sanity bound (`refusal`). */
  why: "off" | "dry_run" | "refused" | null;
  /** The sanity bound this run met, or null: `large` (more than half of many unheld rows due), `all_due` (every unheld row due), `future` (a row after the clock). In a count-only run, what a deleting run would meet. */
  refusal: "large" | "all_due" | "future" | null;
  /** Which target's way through the bound the lines name. */
  target: "node" | "worker";
  /** Rows of the record before the run, the newest row's time, and the clock of the run. */
  total: number;
  /** Rows of the record no hold keeps, whatever their age. */
  unheld: number;
  newest: number | null;
  now: number;
  /** Rows from more than FUTURE_SLACK_MS after the clock, and the earliest of them (the latest is `newest`). */
  ahead: number;
  aheadFirst: number | null;
  /** AUDIT_TRIM_ALLOW_DUE (Worker): not set, set to a number it may use, or set to something it cannot use (no whole number, or more than `unheld`), which lets nothing through. */
  allow: "none" | "usable" | "unusable";
  keepDays: number | null;
  /** Rows older than this time are due. */
  cutoff: number | null;
  /** The days an admin row is kept (AUDIT_ADMIN_KEEP_DAYS, never fewer than keepDays), and the time before which one is due. */
  adminKeepDays: number | null;
  adminCutoff: number | null;
  deleted: number;
  /** Rows that are due, when it only counted. */
  wouldDelete: number;
  /** Rows older than the cutoff that a hold keeps. */
  held: number;
  /** Workspaces on hold. */
  holds: number;
  /** The time of the oldest row the trim keeps, or null when it keeps none. */
  oldestKept: number | null;
  /** True when it stopped at the call budget (Worker) or the batch cap, with rows still due. */
  stoppedEarly: boolean;
};

/**
 * One trim. `keepDays` is keepDaysSetting's answer, `remove` whether it may delete (AUDIT_TRIM
 * on and no dry run). With `calls` (a metered invocation, the Worker's scheduled handler) it
 * stops before the call budget; with `maxBatches` after that many delete statements. When it
 * deleted anything it wrote one audit row, `audit_trimmed`, with each batch it deleted, in the same write (its count and the days).
 */
export async function auditTrim(
  deps: Deps,
  opts: {
    keepDays: number | null;
    /** adminKeepDaysSetting's answer; absent is DEFAULT_ADMIN_KEEP_DAYS. */
    adminKeepDays?: number | null;
    remove: boolean;
    why?: "off" | "dry_run";
    calls?: () => number;
    batch?: number;
    maxBatches?: number;
    /** true: past the large bound for this run (Node, --allow-large); a number: while the rows due are no more than it, and only when it is no more than the rows no hold keeps (Worker, AUDIT_TRIM_ALLOW_DUE). */
    allowLarge?: true | number | null;
    /** AUDIT_TRIM_ALLOW_DUE was set to something that is no number of rows: it lets nothing through, and the lines say so. */
    allowUnusable?: boolean;
    target?: "node" | "worker";
  },
): Promise<AuditTrimSummary> {
  const now = deps.now();
  const s: AuditTrimSummary = {
    mode: "refused", why: null, refusal: null, target: opts.target ?? "node", total: 0, unheld: 0, newest: null, now, ahead: 0, aheadFirst: null, allow: opts.allowUnusable === true ? "unusable" : typeof opts.allowLarge === "number" ? "usable" : "none",
    keepDays: opts.keepDays, cutoff: null, adminKeepDays: null, adminCutoff: null, deleted: 0, wouldDelete: 0, held: 0, holds: 0, oldestKept: null, stoppedEarly: false,
  };
  if (opts.keepDays === null || !Number.isSafeInteger(opts.keepDays) || opts.keepDays < MIN_KEEP_DAYS || opts.keepDays > MAX_KEEP_DAYS) {
    s.keepDays = null;
    return s;
  }
  const adminSetting = opts.adminKeepDays === undefined ? DEFAULT_ADMIN_KEEP_DAYS : opts.adminKeepDays;
  if (adminSetting === null || !Number.isSafeInteger(adminSetting) || adminSetting < MIN_KEEP_DAYS || adminSetting > MAX_KEEP_DAYS) return s;
  const cutoff = now - opts.keepDays * DAY_MS;
  s.cutoff = cutoff;
  // An admin row is never kept for fewer days than any other row.
  const adminKeepDays = Math.max(adminSetting, opts.keepDays);
  const adminCutoff = now - adminKeepDays * DAY_MS;
  s.adminKeepDays = adminKeepDays;
  s.adminCutoff = adminCutoff;
  // The sanity bound, from one statement: rows, due rows, the newest row's time, and the rows from
  // after the clock with the earliest of them.
  const ahead = now + FUTURE_SLACK_MS;
  const sizes = await deps.db.first<{ total: number; unheld: number | null; unheld_work: number | null; due: number | null; due_work: number | null; deletable: number | null; newest: number | null; ahead: number | null; ahead_first: number | null }>(
    `SELECT count(*) AS total, sum(CASE WHEN ${UNHELD_SQL} THEN 1 ELSE 0 END) AS unheld, sum(CASE WHEN (${UNHELD_SQL}) AND ${NOT_BOOKKEEPING_SQL} THEN 1 ELSE 0 END) AS unheld_work, sum(CASE WHEN ${DUE_SQL} THEN 1 ELSE 0 END) AS due, sum(CASE WHEN ${DUE_SQL} AND ${NOT_BOOKKEEPING_SQL} THEN 1 ELSE 0 END) AS due_work, sum(CASE WHEN ${DELETABLE_SQL} THEN 1 ELSE 0 END) AS deletable, max(at) AS newest, sum(CASE WHEN at > ? THEN 1 ELSE 0 END) AS ahead, min(CASE WHEN at > ? THEN at END) AS ahead_first FROM audit`,
    [adminCutoff, cutoff, adminCutoff, cutoff, adminCutoff, cutoff, ahead, ahead],
  );
  s.total = sizes?.total ?? 0;
  s.unheld = sizes?.unheld ?? 0;
  s.newest = sizes?.newest ?? null;
  s.ahead = sizes?.ahead ?? 0;
  s.aheadFirst = sizes?.ahead_first ?? null;
  const due = sizes?.due ?? 0;
  const deletable = sizes?.deletable ?? 0;
  // The all-due rule counts neither the trim's nor the hold's own rows: on a quiet install the last
  // trim's audit_trimmed row becomes the only unheld row, and due, which would refuse every day;
  // and a fresh one beside rows that are all due must not hide a clock set ahead either.
  const dueWork = sizes?.due_work ?? 0;
  const unheldWork = sizes?.unheld_work ?? 0;
  // A number above the rows no hold keeps cannot be the count a refusal named: unusable.
  let allowLarge = opts.allowLarge;
  if (typeof allowLarge === "number" && allowLarge > s.unheld) {
    allowLarge = null;
    s.allow = "unusable";
  }
  if (s.newest !== null && s.newest > ahead) s.refusal = "future";
  else {
    // The size is counted over every row, as before; the rows it would delete (its own records are
    // never deleted, rework round 3 F3) are compared with the rows no hold keeps, and with an
    // AUDIT_TRIM_ALLOW_DUE, which a refusal names as that same count: so the number a refusal says
    // always lets the next run through.
    const bound = s.total >= LARGE_MIN_ROWS && deletable * 2 > s.unheld ? "large" : dueWork > 0 && dueWork === unheldWork ? "all_due" : null;
    const allowed = allowLarge === true || (typeof allowLarge === "number" && deletable <= allowLarge);
    if (bound !== null && !allowed) s.refusal = bound;
  }
  if (opts.remove && s.refusal !== null) {
    s.mode = "counted";
    s.why = "refused";
    s.wouldDelete = deletable;
    return finish(deps, s, adminCutoff, cutoff);
  }
  const batch = opts.batch ?? TRIM_BATCH;
  const calls = opts.calls;
  const room = (cost: number) => calls === undefined || calls() + cost + CALLS_KEPT <= SUBREQUEST_BUDGET;
  if (opts.remove) {
    s.mode = "deleted";
    let batches = 0;
    let tries = 0;
    let ideaChanges = true;
    for (;;) {
      if (!room(2) || (opts.maxBatches !== undefined && batches >= opts.maxBatches)) {
        s.stoppedEarly = true;
        break;
      }
      // Each batch: the count of the oldest due rows it takes (by time, then id), then one write of
      // the delete and its own audit_trimmed row with that count (rework round 2, D3). The row is the
      // delete's guard: unless the delete took exactly that many rows (a hold set in between), neither
      // is written, and the batch is counted again. So no row is ever deleted without its record, and a
      // stop between two batches leaves every batch before it recorded. The holds are read inside the
      // delete, so a hold written between two batches applies to the next one.
      const planned = (await deps.db.first<{ n: number }>(`SELECT count(*) AS n FROM (SELECT id FROM audit WHERE ${DELETABLE_SQL} ORDER BY at, id LIMIT ?)`, [adminCutoff, cutoff, batch]))?.n ?? 0;
      if (planned === 0) break;
      try {
        await deps.db.batch([
          // The idea_change rows of the very rows deleted next (the same choice, in the same write); none on a database before 0052.
          ...(ideaChanges ? [{ sql: `DELETE FROM idea_change WHERE audit_id IN (SELECT id FROM audit WHERE ${DELETABLE_SQL} ORDER BY at, id LIMIT ?)`, params: [adminCutoff, cutoff, planned] }] : []),
          { sql: `DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE ${DELETABLE_SQL} ORDER BY at, id LIMIT ?)`, params: [adminCutoff, cutoff, planned] },
          auditStatement(deps, { event: "audit_trimmed", detail: { rows: planned, keep_days: opts.keepDays, admin_keep_days: adminKeepDays } }, { onlyAfterChanges: planned }),
        ]);
      } catch (err) {
        // A database before migration 0052 has no idea_change table: the same write without its delete.
        if (ideaChanges && isBeforeIdeas(err)) {
          ideaChanges = false;
          continue;
        }
        if (!isNotNullViolation(err) || ++tries >= TRIM_TRIES) throw err;
        continue;
      }
      batches += 1;
      s.deleted += planned;
      if (planned < batch) break;
    }
  } else {
    s.mode = "counted";
    s.why = opts.why ?? "off";
    s.wouldDelete = deletable;
  }
  return finish(deps, s, adminCutoff, cutoff);
}

/** The counts after a run: one statement, so they agree with each other. */
async function finish(deps: Deps, s: AuditTrimSummary, adminCutoff: number, cutoff: number): Promise<AuditTrimSummary> {
  const after = await deps.db.first<{ held: number; holds: number; oldest: number | null }>(
    `SELECT (SELECT count(*) FROM audit WHERE ${HELD_SQL}) AS held, (SELECT count(*) FROM audit_hold) AS holds, (SELECT min(at) FROM audit WHERE NOT (${DELETABLE_SQL})) AS oldest`,
    [adminCutoff, cutoff, adminCutoff, cutoff],
  );
  s.held = after?.held ?? 0;
  s.holds = after?.holds ?? 0;
  s.oldestKept = after?.oldest ?? null;
  return s;
}

/** What a trim says, one line each, counts and times only. The admin command prints these; the Worker's scheduled handler logs them. */
export function auditTrimLines(s: AuditTrimSummary): string[] {
  if (s.mode === "refused") return [s.keepDays === null ? KEEP_UNUSABLE : ADMIN_KEEP_UNUSABLE];
  const lines: string[] = [];
  const bound = s.refusal === "future" ? FUTURE_REFUSED(s.target, s.ahead, s.aheadFirst!, s.newest!, s.now) : s.refusal === "large" ? LARGE_REFUSED(s.target, s.wouldDelete, s.unheld, s.now) : s.refusal === "all_due" ? ALL_DUE_REFUSED(s.target, s.wouldDelete, s.now) : null;
  if (s.why === "refused") {
    lines.push(bound!);
  } else if (s.mode === "counted") {
    lines.push(
      s.why === "dry_run"
        ? "Audit trim, dry run: nothing was deleted."
        : `Audit trim is off (${AUDIT_TRIM_SETTING} is not on): nothing was deleted.`,
    );
  } else {
    lines.push("Audit trim done.");
  }
  lines.push(`Audit rows are kept for ${s.keepDays} days: rows from before ${iso(s.cutoff!)} are due.`);
  lines.push(`Rows of the admin's and the server operator's actions are kept for ${s.adminKeepDays} days: those from before ${iso(s.adminCutoff!)} are due.`);
  lines.push(s.mode === "counted" ? `Audit rows that would be deleted: ${s.wouldDelete}.` : `Audit rows deleted: ${s.deleted}.`);
  lines.push(`Older audit rows kept because their workspace is on hold: ${s.held} (workspaces on hold: ${s.holds}).`);
  lines.push(s.oldestKept === null ? "The audit record keeps no row." : `Oldest audit row kept: ${iso(s.oldestKept)}.`);
  if (s.why !== "refused" && bound !== null) lines.push(`A run that deletes would refuse: ${bound}`);
  if (s.allow === "unusable") lines.push(ALLOW_DUE_UNUSABLE);
  if (s.allow === "usable") lines.push(`${AUDIT_ALLOW_DUE_SETTING} is set: remove it once the rows due are back to a day's worth.`);
  if (s.stoppedEarly) lines.push("The trim stopped before it was done; the next run goes on.");
  return lines;
}

/**
 * One trim within the call budget of one invocation (SUBREQUEST_BUDGET), as the Worker's
 * scheduled handler runs it, from the two vars: the deps are metered here and each line goes to
 * `log`. `spent` is the calls the invocation already made before it (the two sweeps of the same
 * scheduled handler), which the trim counts as its own. Answers the summary and the calls the
 * trim made; the summary is null when it read nothing at all:
 * - with AUDIT_TRIM not on. Unlike the admin command it does not count what it would delete, so
 *   a trim that is off scans no table every day, and a database without migration 0029 does not
 *   fail the scheduled run;
 * - when what is left of the budget after `spent` is less than TRIM_MIN_CALLS: the probe alone
 *   would only take calls from the closing record and the last count.
 * An AUDIT_KEEP_DAYS it cannot use says its line in either case, reading nothing either.
 * With `dryRun` (a trial run of the tick, Plan 7c) it deletes nothing and counts what it would delete,
 * whatever AUDIT_TRIM says, as the admin command's --dry-run does.
 */
export async function auditTrimWithinBudget(
  deps: Deps,
  vars: { keep: unknown; trim: unknown; allowDue?: unknown; adminKeep?: unknown },
  log: (line: string) => void = (line) => console.log(line),
  spent = 0,
  dryRun = false,
): Promise<{ summary: AuditTrimSummary | null; calls: number }> {
  const remove = !dryRun && auditTrimSwitchedOn(vars.trim);
  if (keepDaysSetting(vars.keep) !== null && adminKeepDaysSetting(vars.adminKeep) !== null) {
    if (!remove && !dryRun) {
      log(TRIM_OFF_UNREAD);
      return { summary: null, calls: 0 };
    }
    if (spent + TRIM_MIN_CALLS > SUBREQUEST_BUDGET) {
      log(TRIM_NO_ROOM);
      return { summary: null, calls: 0 };
    }
  }
  const meter = metered(deps);
  // Unset, or written empty, is not set; anything else that is no whole number is set but unusable.
  const given = vars.allowDue !== undefined && vars.allowDue !== null && !(typeof vars.allowDue === "string" && vars.allowDue.trim() === "");
  const allowDue = given ? allowDueSetting(vars.allowDue) : null;
  const summary = await auditTrim(meter.deps, {
    keepDays: keepDaysSetting(vars.keep),
    adminKeepDays: adminKeepDaysSetting(vars.adminKeep),
    remove,
    ...(remove ? {} : { why: dryRun ? ("dry_run" as const) : ("off" as const) }),
    calls: () => spent + meter.calls(),
    target: "worker",
    allowLarge: allowDue,
    allowUnusable: given && allowDue === null,
  });
  for (const line of auditTrimLines(summary)) log(line);
  return { summary, calls: meter.calls() };
}

// ---- The hold ----

const WORKSPACE_ID = /^ws_[0-9a-f]{24}$/;

/** A hold as `audit-hold list` shows it: the id, when it began, whether the workspace still exists, and how many audit rows name it. */
export type AuditHold = { workspaceId: string; heldSince: number; exists: boolean; rows: number };

/**
 * Puts a workspace on hold, or takes it off. `on` needs the id of a workspace that exists or
 * that audit rows name (the workspace may be deleted: its rows outlive it), so a mistyped id is
 * refused. `already` when nothing changed. Each change writes an audit row naming the
 * workspace (`audit_hold_on` or `audit_hold_off`) in the same batch.
 */
export async function setAuditHold(deps: Deps, workspaceId: string, on: boolean): Promise<{ ok: true; changed: boolean; heldSince: number | null } | { ok: false; problem: "bad_id" | "unknown" }> {
  if (!WORKSPACE_ID.test(workspaceId)) return { ok: false, problem: "bad_id" };
  const held = await deps.db.first<{ held_since: number }>("SELECT held_since FROM audit_hold WHERE workspace_id = ?", [workspaceId]);
  if (on) {
    if (held !== null) return { ok: true, changed: false, heldSince: held.held_since };
    const known = await deps.db.first<{ x: number }>("SELECT 1 AS x WHERE EXISTS (SELECT 1 FROM workspace WHERE id = ?) OR EXISTS (SELECT 1 FROM audit WHERE workspace_id = ?)", [workspaceId, workspaceId]);
    if (known === null) return { ok: false, problem: "unknown" };
    const now = deps.now();
    // The audit row guards the batch: unless the insert added the hold, the batch is undone
    // (another run put it on at the same moment) and nothing was changed by this one.
    const changed = await guarded(deps, [
      { sql: "INSERT INTO audit_hold (workspace_id, held_since) VALUES (?, ?) ON CONFLICT (workspace_id) DO NOTHING", params: [workspaceId, now] },
      auditStatement(deps, { event: "audit_hold_on", workspaceId }, { onlyAfterOneChange: true }),
    ]);
    const since = await deps.db.first<{ held_since: number }>("SELECT held_since FROM audit_hold WHERE workspace_id = ?", [workspaceId]);
    return { ok: true, changed, heldSince: since?.held_since ?? null };
  }
  if (held === null) return { ok: true, changed: false, heldSince: null };
  const changed = await guarded(deps, [
    { sql: "DELETE FROM audit_hold WHERE workspace_id = ?", params: [workspaceId] },
    auditStatement(deps, { event: "audit_hold_off", workspaceId, detail: { days: Math.max(0, Math.floor((deps.now() - held.held_since) / DAY_MS)) } }, { onlyAfterOneChange: true }),
  ]);
  return { ok: true, changed, heldSince: held.held_since };
}

/** Runs a batch whose audit row guards it: true when it was written, false when the guard undid it. */
async function guarded(deps: Deps, stmts: Stmt[]): Promise<boolean> {
  try {
    await deps.db.batch(stmts);
    return true;
  } catch (err) {
    if (isNotNullViolation(err)) return false;
    throw err;
  }
}

/** Every hold, oldest first. */
export async function listAuditHolds(deps: Deps): Promise<AuditHold[]> {
  const rows = await deps.db.all<{ workspace_id: string; held_since: number; present: number; rows: number }>(
    "SELECT h.workspace_id, h.held_since, EXISTS (SELECT 1 FROM workspace w WHERE w.id = h.workspace_id) AS present, (SELECT count(*) FROM audit a WHERE a.workspace_id = h.workspace_id) AS rows FROM audit_hold h ORDER BY h.held_since, h.workspace_id",
  );
  return rows.map((r) => ({ workspaceId: r.workspace_id, heldSince: r.held_since, exists: r.present === 1, rows: r.rows }));
}
