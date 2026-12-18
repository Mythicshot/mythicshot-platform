// The audit record as proof (docs/design/admin-edits-design.md, Part 2c): reading it, never changing
// it. One read-only route for the Admin page's viewer (GET /api/v1/admin/audit), one CSV file of the
// same rows (GET /api/v1/admin/audit.csv), and the server command's lines (`audit --admin [--csv]`,
// src/node/admin.ts). No platform API.
//
// What holds:
// - The admin's session alone, through requireAuth(..., { admin: true }); everything else, and a
//   malformed workspace id, kind or cursor, is the one 404 of the admin routes.
// - It reads audit rows only: the time, the event, the ids, and the detail (ids, numbers, short words,
//   and the kinds of name the writer takes, src/audit.ts), with the acting account's username and
//   whether it is an admin. Never anything inside a workspace: no tour, picture, title or address,
//   and not even the id of one. An id is shown only when it names an account, a workspace, a version
//   of the terms, an invite or an idea of the ideas board (public on the board), what the Admin page shows anyway; any other id (a tour, a
//   shared item, a session, a token, an upload) is shown as its kind alone ("tour_"), so the record
//   says what kind of thing was acted on and never which one (shownId). A row's own id is not shown
//   either: a page's cursor holds it, encoded, for the next page only.
// - No route of this product edits or deletes an audit row, and none is ever added
//   (test/audit-view.test.ts is the fence): the audit trim (src/audit-trim.ts) is the only deleter,
//   and it records itself.
// - Every value is text wherever it is shown. In a CSV file a cell that a spreadsheet would read as a
//   formula (one starting with =, +, -, @, a tab or a carriage return) starts with an apostrophe, and
//   every cell is quoted; on a terminal every control, line separator and direction character is
//   replaced (forTerminalLine). The Admin page sets every value with textContent.
import type { Hono } from "hono";
import { ACTOR_EVENTS, ADMIN_EVENTS, ADMIN_EVENTS_SQL, SWEEP_ONLY_EVENTS, adminActionSql, type AuditEvent } from "./audit.ts";

export { ADMIN_EVENTS, ADMIN_EVENTS_SQL };
import { requireAuth } from "./auth.ts";
import { apiError, json } from "./http.ts";
import type { Deps } from "./ports.ts";

/**
 * Who acts in each event's rows (rework round 4, H1b), one table for every event the record has (a new
 * event will not compile without its line here):
 * - "server": the site itself (its scheduled jobs, the billing sweep, the audit trim) or its operator's
 *   commands, whatever account the row names (first_admin names the account it made);
 * - "mail": a mail the site could not send, recorded under the account it was for: the site acted, and
 *   that account is what the row is about (its subject);
 * - "visitor": a signed-out person (a viewer asking for a link, signing in with one);
 * - "provider": a notice from the payment provider;
 * - "account": an account, signed in or through a connected app; a row of it with no account recorded is
 *   the site's when its detail says by "cli" or "billing_sweep", a connected app's when it says by "token"
 *   (an older row, before the token's owner was recorded), else the site's.
 */
export const ACTOR_OF_EVENT: Readonly<Record<AuditEvent, "server" | "mail" | "visitor" | "provider" | "account">> = {
  first_admin: "server",
  signin_link_sent: "visitor",
  signin_link_printed: "server",
  signin: "account",
  signout: "account",
  signout_everywhere: "account",
  session_revoked: "account",
  allowance_set: "account",
  email_change_requested: "account",
  email_changed: "account",
  email_changed_on_server: "server",
  connection_confirmed: "account",
  connection_refused: "account",
  connection_collected: "account",
  connection_mail_not_sent: "mail",
  token_renamed: "account",
  token_revoked: "account",
  token_ended_itself: "account",
  invite_sent: "account",
  invite_resent: "account",
  invite_cancelled: "account",
  invite_accepted: "account",
  account_disabled: "account",
  account_enabled: "account",
  account_deleted: "account",
  account_removal_undone: "account",
  billing_warning_sent: "server",
  billing_removal_started: "server",
  billing_removal_step: "server",
  billing_removal_finished: "server",
  billing_content_removed: "server",
  billing_removal_stopped: "server",
  billing_warning_claim_cleared: "server",
  billing_checkout_paid_unlinked: "provider",
  billing_price_mismatch: "server",
  tour_access_changed: "account",
  media_access_changed: "account",
  viewer_link_sent: "visitor",
  viewer_signin: "visitor",
  terms_agreed: "account",
  billing_checkout_started: "account",
  billing_changed: "provider",
  billing_checkout_mismatch: "provider",
  billing_checkout_unmatched: "provider",
  billing_second_subscription: "provider",
  billing_unlinked_subscription: "provider",
  billing_payment_failed: "provider",
  billing_risk: "provider",
  billing_cancelled_for_deletion: "account",
  billing_invoices_voided: "account",
  billing_checkout_expired: "account",
  action_started: "account",
  billing_stale_confirmed: "server",
  billing_answer_refused: "server",
  data_exported: "account",
  storage_mail_sent: "server",
  storage_mail_claim_cleared: "server",
  audit_trimmed: "server",
  audit_hold_on: "server",
  audit_hold_off: "server",
  mail_not_sent: "mail",
  credit_line_changed: "account",
  brand_changed: "account",
  brand_logo_set: "account",
  brand_logo_removed: "account",
  brand_stamp_changed: "account",
  direct_put_unreadable: "server",
  job_schedule_changed: "account",
  job_paused: "account",
  job_resumed: "account",
  job_run_queued: "account",
  job_trial_queued: "account",
  jobs_started: "account",
  jobs_stopped: "server",
  signup_completed: "account",
  deletion_notice_not_sent: "mail",
  plan_granted: "account",
  trial_end_set: "account",
  workspace_renamed: "account",
  username_changed: "account",
  account_delete_started: "account",
  terms_published: "server",
  safety_copy_forgotten: "server",
  files_copied: "server",
  buckets_checked: "server",
  mail_check_sent: "server",
  content_mark_cleared: "server",
  warning_cycle_restarted: "server",
  plan_change_requested: "account",
  plan_change_outcome: "provider",
  plan_change_undone: "account",
  plan_change_cleared: "server",
  idea_approved: "account",
  idea_declined: "account",
  idea_hidden: "account",
  idea_unhidden: "account",
  idea_edited: "account",
  idea_status_set: "account",
  idea_merged: "account",
};

/** How many rows one page of the viewer holds. */
export const AUDIT_PAGE = 50;
/** The most rows one CSV file without a part holds (the newest of the filter; rework round 4 I5: a few megabytes at most). The server command writes every row. */
export const AUDIT_CSV_ROWS = 5_000;

const WORKSPACE_ID = /^ws_[0-9a-f]{24}$/;
/** The fixed account id the server's own rows are recorded under (OPERATOR_ACTOR in src/jobs.ts, SWEEP_ACTOR in src/removal-rules.ts). */
const SERVER_ID = "usr_000000000000000000000000";

/** A cursor: the time and id of the last row of a page, as base64url text. Opaque to a client. */
export function encodeAuditCursor(at: number, id: string): string {
  return btoa(`${at}.${id}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The time and id of a cursor encodeAuditCursor made, or null for anything else. */
export function decodeAuditCursor(cursor: string): { at: number; id: string } | null {
  if (!/^[A-Za-z0-9_-]{1,100}$/.test(cursor)) return null;
  let text: string;
  try {
    text = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const m = /^(0|[1-9][0-9]{0,15})\.(aud_[0-9a-f]{24})$/.exec(text);
  if (m === null || !Number.isSafeInteger(Number(m[1]))) return null;
  return { at: Number(m[1]), id: m[2]! };
}

/** Who acted, as far as the record says (rework round 4, H1b): ACTOR_OF_EVENT and the row's own fields decide. */
export type AuditWho =
  /**
   * An account: by its username as the row recorded it (`actor`, an admin's at that moment) or as it is now; whether
   * it acted as an admin, as the row records it, or null where the row does not say (rework round 6, N3); and whether
   * it acted through a connected app.
   */
  | { kind: "account"; username: string | null; admin: boolean | null; app: boolean }
  /** An account deleted since, by the username the row recorded, if any. */
  | { kind: "deleted"; username: string | null; admin: boolean | null; app: boolean }
  /** The site itself (its scheduled jobs) or its operator's commands. */
  | { kind: "server"; username: null; admin: null; app: false }
  /** A signed-out person. */
  | { kind: "visitor"; username: null; admin: null; app: false }
  /** A notice from the payment provider. */
  | { kind: "provider"; username: null; admin: null; app: false }
  /** A connected app whose account an older row did not record. */
  | { kind: "app"; username: null; admin: null; app: true };

/** One row as the viewer, the file and the command show it. */
export type AuditView = {
  at: number;
  event: string;
  admin_action: boolean;
  user_id: string | null;
  workspace_id: string | null;
  subject: string | null;
  who: AuditWho;
  detail: Record<string, unknown> | null;
};

/**
 * The kinds of id the record shows whole: an account, a workspace, a version of the terms, an invite, and an idea of
 * the ideas board (src/ideas.ts), whose id is public: the board's own address carries it.
 */
const SHOWN_KINDS = new Set(["usr", "ws", "trm", "inv", "idea"]);
const ROW_ID = /^([a-z]{2,4})_[0-9a-f]{24}$/;

/** An id as the record shows it: whole for SHOWN_KINDS, else its kind and the underscore; anything that is no id, as it is. */
export function shownId(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const m = ROW_ID.exec(v);
  return m === null || SHOWN_KINDS.has(m[1]!) ? v : `${m[1]}_`;
}

type Raw = { id: string; at: number; seq?: number | null; event: string; user_id: string | null; workspace_id: string | null; subject: string | null; detail: string | null; user_now: string | null; user_admin: number | null };

function viewOf(r: Raw): AuditView {
  let detail: Record<string, unknown> | null = null;
  if (r.detail !== null) {
    try {
      const d: unknown = JSON.parse(r.detail);
      // A direct_put_unreadable row's storage_key names a file inside a workspace: shown as its store's kind alone,
      // "u/" or "m/", as an id is (rework round 7, Q6); the stored row keeps it whole for the operator's own reading.
      if (d !== null && typeof d === "object" && !Array.isArray(d)) detail = Object.fromEntries(Object.entries(d as Record<string, unknown>).map(([k, x]) => [k, k === "storage_key" && typeof x === "string" ? x.slice(0, 2) : shownId(x)]));
    } catch {
      detail = null;
    }
  }
  const actor = detail !== null && typeof detail.actor === "string" ? detail.actor : null;
  const family = (ACTOR_OF_EVENT as Record<string, string>)[r.event] ?? "account";
  const by = detail !== null ? detail.by : undefined;
  const app = by === "token";
  // An admin action is one of ADMIN_EVENTS that the billing sweep did not do itself (rework round 5, K5): by
  // billing_sweep under no account or the server's id. An admin's undo of the sweep's removal says by billing_sweep
  // too, but is recorded under the admin, and is the admin's.
  // A row an earlier build wrote for the sweep under the all-zero id with no `by` is not one either (rework round 7,
  // Q5): the command line never writes those events. adminActionSql in src/audit.ts is the same rule in SQL.
  const adminAction = (ADMIN_EVENTS as readonly string[]).includes(r.event) && !(by === "billing_sweep" && (r.user_id === null || r.user_id === SERVER_ID)) && !(SWEEP_ONLY_EVENTS.includes(r.event as AuditEvent) && r.user_id === SERVER_ID);
  // Admin as recorded at the time (rework round 5, K6): an admin action done by an account was done by an admin;
  // whether the account of any other row was an admin then the record does not say, so it is null, never "no"
  // (rework round 6, N3).
  const admin = ACTOR_EVENTS.has(r.event) ? adminAction : null;
  const nobody = (kind: "server" | "visitor" | "provider" | "app"): AuditWho => ({ kind, username: null, admin: null, app: kind === "app" }) as AuditWho;
  const someone = (): AuditWho => (r.user_admin !== null ? { kind: "account", username: actor ?? r.user_now, admin, app } : { kind: "deleted", username: actor, admin, app });
  const who: AuditWho =
    r.user_id === SERVER_ID || family === "server" || family === "mail"
      ? nobody("server")
      : family === "visitor"
        ? nobody("visitor")
        : r.user_id !== null
          ? someone()
          : family === "provider"
            ? nobody("provider")
            : app
              ? nobody("app")
              : actor !== null
                ? { kind: "deleted", username: actor, admin, app: false }
                : nobody("server");
  // A mail row and a visitor's request for an account's link: that account is what the row is about (K3).
  const subject = r.subject === null && (family === "mail" || family === "visitor") ? r.user_id : r.subject;
  return { at: r.at, event: r.event, admin_action: adminAction, user_id: shownId(r.user_id) as string | null, workspace_id: shownId(r.workspace_id) as string | null, subject: shownId(subject) as string | null, who, detail };
}

/** What a read asks for: one workspace's rows or every row, the admin's actions or everything, and where to start. */
export type AuditAsk = {
  workspace: string | null;
  kind: "admin" | "all";
  before: { at: number; id: string } | null;
  limit: number;
  oldestFirst?: boolean;
  /** A CSV part: the rows of the record numbered above `lo` and up to `hi` (seq, rework round 4 I1), oldest first. */
  part?: { lo: number; hi: number };
  /**
   * Paged on the record's own order instead of time (rework round 5, L4): "desc" newest first below `seqBefore`
   * (the CSV file without a part), "asc" oldest first above `seqAfter` (the server command), so a row written later
   * with an older time is never skipped.
   */
  bySeq?: "asc" | "desc";
  seqBefore?: number;
  seqAfter?: number;
};

/**
 * One page of rows, newest first (or oldest first, for the server command, with `before` the last
 * row printed), and the cursor of the next page or null. A workspace's rows are those that name it
 * as their workspace or their subject. One statement, reads only.
 */
/** The WHERE clause and its parameters of a read (auditPage, auditPartOf). */
function whereOf(ask: AuditAsk): { where: string[]; params: (string | number)[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (ask.workspace !== null) {
    where.push("(a.workspace_id = ? OR a.subject = ?)");
    params.push(ask.workspace, ask.workspace);
  }
  // The admin actions: ADMIN_EVENTS, less the rows the billing sweep wrote itself (rework round 5, K5).
  if (ask.kind === "admin") where.push(adminActionSql("a."));
  const desc = ask.oldestFirst !== true;
  if (ask.before !== null) {
    where.push(desc ? "(a.at < ? OR (a.at = ? AND a.id < ?))" : "(a.at > ? OR (a.at = ? AND a.id > ?))");
    params.push(ask.before.at, ask.before.at, ask.before.id);
  }
  if (ask.part !== undefined) {
    where.push("a.seq > ? AND a.seq <= ?");
    params.push(ask.part.lo, ask.part.hi);
  }
  if (ask.seqBefore !== undefined) {
    where.push("a.seq < ?");
    params.push(ask.seqBefore);
  }
  if (ask.seqAfter !== undefined) {
    where.push("a.seq > ?");
    params.push(ask.seqAfter);
  }
  return { where, params };
}

/** The one statement of a page's read and its parameters (exported for the query plans' test: migration 0050's indexes). */
export function auditPageSql(ask: AuditAsk): { sql: string; params: (string | number)[] } {
  const { where, params } = whereOf(ask);
  const desc = ask.oldestFirst !== true;
  return {
    sql: `SELECT a.id, a.at,${ask.part !== undefined || ask.bySeq !== undefined ? " a.seq," : ""} a.event, a.user_id, a.workspace_id, a.subject, a.detail, u.username AS user_now, u.is_admin AS user_admin
       FROM audit a LEFT JOIN user u ON u.id = a.user_id${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}
      ORDER BY ${ask.part !== undefined || ask.bySeq === "asc" ? "a.seq ASC" : ask.bySeq === "desc" ? "a.seq DESC" : `a.at ${desc ? "DESC" : "ASC"}, a.id ${desc ? "DESC" : "ASC"}`} LIMIT ?`,
    params: [...params, ask.limit + 1],
  };
}

export async function auditPage(deps: Deps, ask: AuditAsk): Promise<{ rows: AuditView[]; seqs: (number | null)[]; next: string | null; after: { at: number; id: string } | null; last: { at: number; id: string; seq: number | null } | null; more: boolean }> {
  const q = auditPageSql(ask);
  const rows = await deps.db.all<Raw>(q.sql, q.params);
  const page = rows.slice(0, ask.limit);
  const last = page[page.length - 1];
  const more = rows.length > ask.limit && last !== undefined;
  return { rows: page.map(viewOf), seqs: page.map((r) => r.seq ?? null), next: more ? encodeAuditCursor(last.at, last.id) : null, after: more ? { at: last.at, id: last.id } : null, last: last === undefined ? null : { at: last.at, id: last.id, seq: last.seq ?? null }, more };
}

/** The cursor of the CSV file without a part (rework round 5, L4): the number in the record's own order its next file starts below. */
export function encodeEntryCursor(seq: number): string {
  return btoa(`e1.${seq}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
export function decodeEntryCursor(cursor: string): number | null {
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(cursor)) return null;
  let text: string;
  try {
    text = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const m = /^e1\.([1-9][0-9]{0,15})$/.exec(text);
  return m === null || !Number.isSafeInteger(Number(m[1])) ? null : Number(m[1]);
}

/** The most rows a planned CSV part holds (rework round 4, I5): with every detail at its 1000-byte cap, a few megabytes of text. */
export const AUDIT_PART_ROWS = 5_000;
/** The most rows a part may be asked for with (a cursor made by hand): above it, audit_part_too_large and no file. */
export const AUDIT_PART_MAX = 10_000;

/** A part's cursor: its filter and its range of the record's numbers (I4: a part is only ever read with the filter it was planned with). */
export type PartCursor = { workspace: string | null; kind: "admin" | "all"; lo: number; hi: number; rows: number };

export function encodePartCursor(c: PartCursor): string {
  return btoa(`p2.${c.kind}.${c.workspace ?? "-"}.${c.lo}.${c.hi}.${c.rows}`).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** The part a cursor names, or null for anything encodePartCursor did not make. */
export function decodePartCursor(cursor: string): PartCursor | null {
  if (!/^[A-Za-z0-9_-]{1,140}$/.test(cursor)) return null;
  let text: string;
  try {
    text = atob(cursor.replace(/-/g, "+").replace(/_/g, "/"));
  } catch {
    return null;
  }
  const m = /^p2\.(admin|all)\.(-|ws_[0-9a-f]{24})\.(0|[1-9][0-9]{0,15})\.([1-9][0-9]{0,15})\.([1-9][0-9]{0,15})$/.exec(text);
  if (m === null) return null;
  const lo = Number(m[3]);
  const hi = Number(m[4]);
  const rows = Number(m[5]);
  if (!Number.isSafeInteger(lo) || !Number.isSafeInteger(hi) || !Number.isSafeInteger(rows) || hi <= lo || rows > hi - lo) return null;
  return { kind: m[1] as "admin" | "all", workspace: m[2] === "-" ? null : m[2]!, lo, hi, rows };
}

/**
 * The plan of one CSV part (rework round 4, I1 and I5): the first AUDIT_PART_ROWS rows of the filter
 * numbered above `after` (the end of the part before it, or 0), oldest first, as the cursor of their range
 * of numbers, with the first and last number and time and whether rows after it are there. A row written
 * later has a larger number than any planned now, so it is in a later part and never in the gap between
 * two; a row the trim deletes is in no part. An export can be continued at any later time from the last
 * part's end. Two reads: the row at the cap's number (an index walk of up to AUDIT_PART_ROWS + 1 entries)
 * and, when there are fewer rows, the last; then the first. Only when the Admin page asks for a part.
 * Null for no row after `after`.
 */
export async function auditPartOf(deps: Deps, ask: AuditAsk, after: number, rows = AUDIT_PART_ROWS): Promise<{ part: string; rows: number; first_seq: number; last_seq: number; first_at: number; last_at: number; more: boolean } | null> {
  const { where, params } = whereOf({ ...ask, before: null, part: undefined, oldestFirst: true });
  const conds = [...where, "a.seq > ?"];
  const whereSql = ` WHERE ${conds.join(" AND ")}`;
  const first = await deps.db.first<{ at: number; seq: number }>(`SELECT a.at, a.seq FROM audit a${whereSql} ORDER BY a.seq ASC LIMIT 1`, [...params, after]);
  if (first === null) return null;
  const atCap = await deps.db.all<{ at: number; seq: number }>(`SELECT a.at, a.seq FROM audit a${whereSql} ORDER BY a.seq ASC LIMIT 2 OFFSET ?`, [...params, after, rows - 1]);
  const last = atCap[0] ?? (await deps.db.first<{ at: number; seq: number }>(`SELECT a.at, a.seq FROM audit a${whereSql} ORDER BY a.seq DESC LIMIT 1`, [...params, after]))!;
  // How many rows the part holds now (rework round 5, L1 and L3): the cap when it is full, else the count read.
  const held = atCap.length > 0 ? rows : (await deps.db.first<{ n: number }>(`SELECT count(*) AS n FROM audit a${whereSql} AND a.seq <= ?`, [...params, after, last.seq]))!.n;
  return {
    // The range starts just before its first entry, not at after (rework round 5, L1/L3): no entry of this filter lies
    // between the two, and none can be written there later (numbers only grow), so the file names the same first and
    // last number as the page.
    part: encodePartCursor({ workspace: ask.workspace, kind: ask.kind, lo: first.seq - 1, hi: last.seq, rows: held }),
    rows: held,
    first_seq: first.seq,
    last_seq: last.seq,
    first_at: first.at,
    last_at: last.at,
    more: atCap.length === 2,
  };
}

/**
 * The last line of a CSV file without a part that the cap cut short (rework B3, round 5 L4): one row, padded to the
 * header's columns, whose first cell names the number and time of its last entry in the record's own order.
 * Formula-safe and quoted like every cell. UNAPPROVED wording.
 */
export function csvMoreLine(lastSeq: number, lastAt: number): string {
  return padded(`This file ends with entry ${lastSeq} of the record, of ${new Date(lastAt).toISOString()}. The record has older entries: download them from the Admin page.`);
}

/**
 * The last line of every part (rework round 4 I3, round 5 L1): the range it was planned for, how many entries it was
 * planned with and how many it holds, when fewer that the others were deleted from the record after it was planned,
 * its last entry's number and time, and whether newer entries are there. UNAPPROVED wording.
 */
export function partEndLine(p: { lo: number; hi: number; rows: number }, held: number, last: { seq: number; at: number } | null, newer: boolean): string {
  const parts = [`This part was planned as ${p.rows} ${p.rows === 1 ? "entry" : "entries"}, numbered ${p.lo + 1} to ${p.hi} in the record's own order; this file holds ${held}.`];
  if (held < p.rows) parts.push(`The other ${p.rows - held} ${p.rows - held === 1 ? "was" : "were"} deleted from the record after the part was planned.`);
  if (last !== null) parts.push(`Its last entry is number ${last.seq}, of ${new Date(last.at).toISOString()}.`);
  if (newer) parts.push("The record has newer entries: download the next part from the Admin page.");
  return padded(parts.join(" "));
}

/** One cell of text in the first column, the rest empty, as one row of the header's columns. */
function padded(text: string): string {
  return [text, ...CSV_COLUMNS.slice(1).map(() => "")].map(csvCell).join(",");
}

/** The start of a cell a spreadsheet would read as a formula: =, +, -, @, a tab or a carriage return. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** One CSV cell: always quoted, quotes doubled, and an apostrophe before a formula's start, so no cell is ever run. */
export function csvCell(v: unknown): string {
  const text = v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** The CSV file's columns, in order: first the entry's number in the record's own order (rework round 5, L1). */
export const CSV_COLUMNS = ["entry", "time_utc", "event", "admin_action", "who", "who_username", "who_is_admin", "account_id", "workspace_id", "subject", "detail"] as const;

/** One row as a CSV line (no line end), with its number in the record's own order (null: a database before 0050). */
export function csvLine(r: AuditView, seq: number | null): string {
  return [seq, new Date(r.at).toISOString(), r.event, r.admin_action ? "yes" : "no", r.who.kind, r.who.username, r.who.admin === null ? null : r.who.admin ? "yes" : "no", r.user_id, r.workspace_id, r.subject, r.detail === null ? null : JSON.stringify(r.detail)].map(csvCell).join(",");
}

/** The header line of a CSV file. */
export const CSV_HEADER = CSV_COLUMNS.join(",");

/** The code points forTerminalLine replaces, as ranges; built from numbers so no such character is ever in this file. */
const UNSAFE_RANGES: readonly (readonly [number, number])[] = [
  [0x0000, 0x001f],
  [0x007f, 0x009f],
  [0x061c, 0x061c],
  [0x200e, 0x200f],
  [0x2028, 0x2029],
  [0x202a, 0x202e],
  [0x2066, 0x2069],
  [0xfeff, 0xfeff],
];
const TERMINAL_UNSAFE = new RegExp(`[${UNSAFE_RANGES.map(([a, b]) => `${String.fromCharCode(a)}-${String.fromCharCode(b)}`).join("")}]`, "g");

/** A line of stored text made safe for a terminal: every control, line or paragraph separator, direction control and byte-order mark becomes U+FFFD. */
export function forTerminalLine(text: string): string {
  return text.replace(TERMINAL_UNSAFE, String.fromCharCode(0xfffd));
}

/** One row as the server command prints it: time, event, who, the ids that are set, and the detail; made safe for a terminal. */
export function terminalLine(r: AuditView): string {
  const parts = [new Date(r.at).toISOString(), r.event];
  parts.push(r.who.kind === "account" || r.who.kind === "deleted" ? `by=${r.who.kind === "deleted" ? "deleted:" : ""}${r.who.username ?? "-"}${r.who.admin ? "(admin)" : ""}${r.who.app ? "(app)" : ""}` : `by=${r.who.kind}`);
  if (r.user_id !== null) parts.push(`account=${r.user_id}`);
  if (r.workspace_id !== null) parts.push(`workspace=${r.workspace_id}`);
  if (r.subject !== null) parts.push(`subject=${r.subject}`);
  if (r.detail !== null) parts.push(JSON.stringify(r.detail));
  return forTerminalLine(parts.join("  "));
}

/**
 * The query of both routes: ?workspace=<id>&kind=admin|all&before=<cursor>, each at most once; the CSV
 * file also takes a part, ?part=<cursor> (without before), and the viewer ?csv_part=1 for the plan of a
 * part (auditPartOf), with ?after=<cursor> for the part after that one. Null for anything else.
 */
function askOf(url: URL, limit: number, extra: readonly string[] = []): AuditAsk | null {
  const keys = [...url.searchParams.keys()];
  if (keys.some((k) => k !== "workspace" && k !== "kind" && k !== "before" && !extra.includes(k)) || new Set(keys).size !== keys.length) return null;
  const workspace = url.searchParams.get("workspace");
  if (workspace !== null && !WORKSPACE_ID.test(workspace)) return null;
  const kind = url.searchParams.get("kind") ?? "admin";
  if (kind !== "admin" && kind !== "all") return null;
  const beforeText = url.searchParams.get("before");
  const before = beforeText === null ? null : decodeAuditCursor(beforeText);
  if (beforeText !== null && before === null) return null;
  const ask: AuditAsk = { workspace, kind, before, limit };
  // A part's cursor (the CSV file's part=, the plan's after=) holds the filter it was planned with: any other
  // filter, a before= beside it, or a cursor that is not one, is the one 404 (rework round 4, I4).
  for (const key of ["part", "after"]) {
    if (!extra.includes(key)) continue;
    const text = url.searchParams.get(key);
    if (text === null) continue;
    const c = decodePartCursor(text);
    if (c === null || before !== null || c.kind !== kind || c.workspace !== workspace) return null;
    ask.part = { lo: c.lo, hi: c.hi };
  }
  if (extra.includes("csv_part")) {
    const part = url.searchParams.get("csv_part");
    if (part !== null && part !== "1") return null;
    if (part === null && url.searchParams.has("after")) return null;
  }
  return ask;
}

/**
 * How long the record keeps its rows, as the audit trim's own last run says (the app never reads the
 * trim's settings): its newest finished run, no trial and no dry run, that says whether it could delete.
 * The days it keeps a row and an admin row when that run could delete, counted them and finished its
 * deletes (rework round 4, H5: one a safety bound refused, or one that stopped early with rows still due,
 * leaves older rows in the record, so it gives no period); both null otherwise (no run recorded yet, the trim
 * off, a setting it could not use, or a run recorded before it counted its days). The page then says only that entries cannot be changed here: it never says that
 * none are deleted, which no record can prove on a site upgraded from an earlier trim (rework round 3, F4).
 */
export async function auditKeepOf(deps: Pick<Deps, "db">): Promise<{ keep_days: number | null; admin_keep_days: number | null }> {
  const missing = (err: unknown) => /no such table: job_history/.test(String((err as Error)?.message ?? err));
  let row: { keep: unknown; admin: unknown; off: unknown; unfinished: unknown } | null;
  try {
    row = await deps.db.first<{ keep: unknown; admin: unknown; off: unknown; unfinished: unknown }>(
      `SELECT json_extract(summary, '$.keep_days') AS keep, json_extract(summary, '$.admin_keep_days') AS admin,
              coalesce(json_extract(summary, '$.off'), 0) + coalesce(json_extract(summary, '$.bad_setting'), 0) + coalesce(json_extract(summary, '$.bad_admin_setting'), 0) AS off,
              coalesce(json_extract(summary, '$.refused'), 0) + coalesce(json_extract(summary, '$.more'), 0) AS unfinished
         FROM job_history WHERE job = 'audit-trim' AND outcome = 'ok' AND summary IS NOT NULL
          AND (json_extract(summary, '$.keep_days') IS NOT NULL OR json_extract(summary, '$.removed') > 0 OR json_extract(summary, '$.refused') = 1
               OR json_extract(summary, '$.off') = 1 OR json_extract(summary, '$.bad_setting') = 1 OR json_extract(summary, '$.bad_admin_setting') = 1)
        ORDER BY started_at DESC, id DESC LIMIT 1`,
    );
  } catch (err) {
    if (!missing(err)) throw err;
    row = null;
  }
  if (row === null || Number(row.off) > 0 || Number(row.unfinished) > 0) return { keep_days: null, admin_keep_days: null };
  const days = (v: unknown) => (typeof v === "number" && Number.isSafeInteger(v) && v > 0 ? v : null);
  return { keep_days: days(row.keep), admin_keep_days: days(row.admin) };
}

function notFound(): Response {
  return json(404, { error: "not_found" });
}

export function auditViewRoutes(app: Hono, deps: Deps): void {
  /** GET /api/v1/admin/audit: one page of the audit record, newest first. It only reads. */
  app.get("/api/v1/admin/audit", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const url = new URL(c.req.url);
    const ask = askOf(url, AUDIT_PAGE, ["csv_part", "after"]);
    if (ask === null) return notFound();
    const pageOf = await auditPage(deps, { ...ask, part: undefined });
    // A held workspace's rows are kept for as long as it is held (rework round 4, H5): its card gives no period.
    const keep = ask.workspace !== null && (await deps.db.first("SELECT 1 AS x FROM audit_hold WHERE workspace_id = ?", [ask.workspace])) !== null ? { keep_days: null, admin_keep_days: null } : await auditKeepOf(deps);
    // The plan of a CSV part only when the Admin page asks for one (D4): no read of the cap's rows on a viewer's page.
    const after = ask.part?.hi ?? 0;
    const part = url.searchParams.get("csv_part") === "1" ? { csv_part: await auditPartOf(deps, { ...ask, part: undefined }, after) } : {};
    // The page reads the viewer's own rows as before (the part's cursor is only for the plan).
    const page = ask.part === undefined ? pageOf : await auditPage(deps, { ...ask, part: undefined });
    // The detail as the JSON text it is stored as: the page reads it as text, never as markup.
    return json(200, { rows: page.rows.map((r) => ({ ...r, detail: r.detail === null ? null : JSON.stringify(r.detail) })), next: page.next, keep, ...part });
  });

  /** GET /api/v1/admin/audit.csv: the same rows as a CSV file, in the record's own order: at most AUDIT_CSV_ROWS of the newest, or one planned part's (part=); x-next-cursor or x-part-after names the rest. It only reads. */
  app.get("/api/v1/admin/audit.csv", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const url = new URL(c.req.url);
    // The file without a part pages on the record's own order (rework round 5, L4): its before= is an entry cursor.
    const entryText = url.searchParams.get("before");
    const entryBefore = entryText === null ? null : decodeEntryCursor(entryText);
    if (entryText !== null && entryBefore === null) return notFound();
    const withoutBefore = new URL(url);
    withoutBefore.searchParams.delete("before");
    const planned = askOf(withoutBefore, AUDIT_CSV_ROWS, ["part"]);
    if (planned === null || (entryBefore !== null && planned.part !== undefined)) return notFound();
    const part = planned.part ?? null;
    const cursor = url.searchParams.get("part");
    const plan = part === null || cursor === null ? null : decodePartCursor(cursor);
    // A part is every row of its range of numbers, oldest first, never cut: above AUDIT_PART_MAX (a cursor made by
    // hand), no file at all. No row can join a planned range later (a later row has a larger number).
    const ask: AuditAsk = part === null ? { ...planned, bySeq: "desc", ...(entryBefore !== null ? { seqBefore: entryBefore } : {}) } : { ...planned, limit: AUDIT_PART_MAX };
    const page = await auditPage(deps, ask);
    if (part !== null && page.more) return apiError(409, "audit_part_too_large", `this part of the audit record holds more than ${AUDIT_PART_MAX.toLocaleString("en-US")} entries; plan the part again`);
    let lines: string[];
    let next: string | null = null;
    if (part !== null && plan !== null) {
      const { where, params } = whereOf({ ...planned, before: null, part: undefined });
      const newer = (await deps.db.first(`SELECT 1 AS x FROM audit a WHERE ${[...where, "a.seq > ?"].join(" AND ")} LIMIT 1`, [...params, part.hi])) !== null;
      const last = page.last !== null && page.last.seq !== null ? { seq: page.last.seq, at: page.last.at } : null;
      lines = [partEndLine(plan, page.rows.length, last, newer)];
      if (newer) next = encodePartCursor({ workspace: planned.workspace, kind: planned.kind, lo: part.lo, hi: part.hi, rows: plan.rows });
    } else {
      const last = page.last;
      lines = page.more && last !== null && last.seq !== null ? [csvMoreLine(last.seq, last.at)] : [];
      if (page.more && last !== null && last.seq !== null) next = encodeEntryCursor(last.seq);
    }
    const body = [CSV_HEADER, ...page.rows.map((r, n) => csvLine(r, page.seqs[n] ?? null)), ...lines].join("\r\n") + "\r\n";
    // Each part its own file name: its range of the record's numbers.
    const range = part === null ? "" : `-${part.lo + 1}-${part.hi}`;
    const headers: Record<string, string> = {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="audit-${planned.workspace ?? "site"}-${planned.kind}${range}.csv"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (next !== null) headers[part === null ? "x-next-cursor" : "x-part-after"] = next;
    return new Response(body, { status: 200, headers });
  });
}
