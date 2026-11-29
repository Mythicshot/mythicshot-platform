// The audit trim (0.1.76): the audit record (src/audit.ts) is kept for AUDIT_KEEP_DAYS days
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
// - AUDIT_TRIM: `on` (any case, spaces around allowed) lets the trim delete. Anything else,
//   unset included, is off: the trim only counts what it would delete and changes nothing.
//   `audit-trim --dry-run` does the same for one run with AUDIT_TRIM=on.
//
// What is deleted: a row of the `audit` table whose `at` is earlier than the run's clock minus
// AUDIT_KEEP_DAYS days, and whose workspace_id is null or names no row of `audit_hold`
// (migration 0029). A row exactly AUDIT_KEEP_DAYS days old is kept. Nothing of any other table
// is ever deleted. The delete runs in batches of TRIM_BATCH rows, each its own statement that
// reads the holds as it runs, so a batch holds the database for a moment only, a hold set while
// the trim runs protects every row the following batches would have taken, two runs at once
// only split the work between them, and a run stopped at any point leaves only rows that were
// due, which the next run deletes.
//
// It says counts and times only, never a row's content.
import { auditStatement } from "./audit.ts";
import { SUBREQUEST_BUDGET, metered } from "./budget.ts";
import { DAY_MS } from "./lifetimes.ts";
import { isNotNullViolation, type Deps, type Stmt } from "./ports.ts";

/** The setting of how long audit rows are kept, in days. */
export const AUDIT_KEEP_SETTING = "AUDIT_KEEP_DAYS";
/** The setting that lets the trim delete: `on`, else it only counts. */
export const AUDIT_TRIM_SETTING = "AUDIT_TRIM";

/** The days an audit row is kept when AUDIT_KEEP_DAYS is not written: a year. */
export const DEFAULT_KEEP_DAYS = 365;
/** The fewest days AUDIT_KEEP_DAYS may say. */
export const MIN_KEEP_DAYS = 30;
/** The most days AUDIT_KEEP_DAYS may say: ten years. */
export const MAX_KEEP_DAYS = 3650;
/** Rows one delete statement takes at most. */
export const TRIM_BATCH = 500;
/** Calls left unused under the budget of one Worker invocation, for the closing record and the last count. */
const CALLS_KEPT = 3;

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

/** AUDIT_TRIM: `on`, in any case, with spaces around it. Anything else, absent included, is off. */
export function auditTrimSwitchedOn(raw: unknown): boolean {
  return typeof raw === "string" && raw.trim().toLowerCase() === "on";
}

/** The rows the trim may take: older than the bound (`?`), in no held workspace. */
const DUE_SQL = "at < ? AND (workspace_id IS NULL OR workspace_id NOT IN (SELECT h.workspace_id FROM audit_hold h))";
/** Old rows that a hold keeps. */
const HELD_SQL = "at < ? AND workspace_id IN (SELECT h.workspace_id FROM audit_hold h)";

/** What one trim did, in counts and times. */
export type AuditTrimSummary = {
  /** `deleted` when it could delete, `counted` when it only counted (AUDIT_TRIM off, or a dry run), `refused` for an AUDIT_KEEP_DAYS that cannot be used. */
  mode: "deleted" | "counted" | "refused";
  /** Why it only counted, when it did. */
  why: "off" | "dry_run" | null;
  keepDays: number | null;
  /** Rows older than this time are due. */
  cutoff: number | null;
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
 * deleted anything it writes one audit row, `audit_trimmed`, with the count and the days.
 */
export async function auditTrim(
  deps: Deps,
  opts: { keepDays: number | null; remove: boolean; why?: "off" | "dry_run"; calls?: () => number; batch?: number; maxBatches?: number },
): Promise<AuditTrimSummary> {
  const s: AuditTrimSummary = { mode: "refused", why: null, keepDays: opts.keepDays, cutoff: null, deleted: 0, wouldDelete: 0, held: 0, holds: 0, oldestKept: null, stoppedEarly: false };
  if (opts.keepDays === null || !Number.isSafeInteger(opts.keepDays) || opts.keepDays < MIN_KEEP_DAYS || opts.keepDays > MAX_KEEP_DAYS) {
    s.keepDays = null;
    return s;
  }
  const cutoff = deps.now() - opts.keepDays * DAY_MS;
  s.cutoff = cutoff;
  const batch = opts.batch ?? TRIM_BATCH;
  const calls = opts.calls;
  const room = (cost: number) => calls === undefined || calls() + cost + CALLS_KEPT <= SUBREQUEST_BUDGET;
  if (opts.remove) {
    s.mode = "deleted";
    let batches = 0;
    for (;;) {
      if (!room(1) || (opts.maxBatches !== undefined && batches >= opts.maxBatches)) {
        s.stoppedEarly = true;
        break;
      }
      // Each batch is one statement: the oldest due rows by time, then id. The holds are read
      // inside it, so a hold written between two batches applies to the next one.
      const r = await deps.db.run(`DELETE FROM audit WHERE id IN (SELECT id FROM audit WHERE ${DUE_SQL} ORDER BY at, id LIMIT ?)`, [cutoff, batch]);
      batches += 1;
      s.deleted += r.changes;
      if (r.changes < batch) break;
    }
    if (s.deleted > 0) await deps.db.batch([auditStatement(deps, { event: "audit_trimmed", detail: { rows: s.deleted, keep_days: opts.keepDays } })]);
  } else {
    s.mode = "counted";
    s.why = opts.why ?? "off";
    const due = await deps.db.first<{ n: number }>(`SELECT count(*) AS n FROM audit WHERE ${DUE_SQL}`, [cutoff]);
    s.wouldDelete = due?.n ?? 0;
  }
  // The counts after: one statement, so they agree with each other.
  const after = await deps.db.first<{ held: number; holds: number; oldest: number | null }>(
    `SELECT (SELECT count(*) FROM audit WHERE ${HELD_SQL}) AS held, (SELECT count(*) FROM audit_hold) AS holds, (SELECT min(at) FROM audit WHERE NOT (${DUE_SQL})) AS oldest`,
    [cutoff, cutoff],
  );
  s.held = after?.held ?? 0;
  s.holds = after?.holds ?? 0;
  s.oldestKept = after?.oldest ?? null;
  return s;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** What a trim says, one line each, counts and times only. The admin command prints these; the Worker's scheduled handler logs them. */
export function auditTrimLines(s: AuditTrimSummary): string[] {
  if (s.mode === "refused") return [KEEP_UNUSABLE];
  const lines: string[] = [];
  if (s.mode === "counted") {
    lines.push(
      s.why === "dry_run"
        ? "Audit trim, dry run: nothing was deleted."
        : `Audit trim is off (${AUDIT_TRIM_SETTING} is not on): nothing was deleted.`,
    );
  } else {
    lines.push("Audit trim done.");
  }
  lines.push(`Audit rows are kept for ${s.keepDays} days: rows from before ${iso(s.cutoff!)} are due.`);
  lines.push(s.mode === "counted" ? `Audit rows that would be deleted: ${s.wouldDelete}.` : `Audit rows deleted: ${s.deleted}.`);
  lines.push(`Older audit rows kept because their workspace is on hold: ${s.held} (workspaces on hold: ${s.holds}).`);
  lines.push(s.oldestKept === null ? "The audit record keeps no row." : `Oldest audit row kept: ${iso(s.oldestKept)}.`);
  if (s.stoppedEarly) lines.push("The trim stopped before it was done; the next run goes on.");
  return lines;
}

/**
 * One trim within the call budget of one invocation (SUBREQUEST_BUDGET), as the Worker's
 * scheduled handler runs it, from the two vars: the deps are metered here and each line goes to
 * `log`. `spent` is the calls the invocation already made before it (the two sweeps of the same
 * scheduled handler), which the trim counts as its own, so the invocation as a whole stays within
 * the budget. Answers the summary and the calls the trim made.
 */
export async function auditTrimWithinBudget(
  deps: Deps,
  vars: { keep: unknown; trim: unknown },
  log: (line: string) => void = (line) => console.log(line),
  spent = 0,
): Promise<{ summary: AuditTrimSummary; calls: number }> {
  const meter = metered(deps);
  const remove = auditTrimSwitchedOn(vars.trim);
  const summary = await auditTrim(meter.deps, { keepDays: keepDaysSetting(vars.keep), remove, ...(remove ? {} : { why: "off" as const }), calls: () => spent + meter.calls() });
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
