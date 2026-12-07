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
//   of the terms or an invite, what the Admin page shows anyway; any other id (a tour, a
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
import { ACTOR_EVENTS, ADMIN_EVENTS, ADMIN_EVENTS_SQL } from "./audit.ts";

export { ADMIN_EVENTS, ADMIN_EVENTS_SQL };
import { requireAuth } from "./auth.ts";
import { json } from "./http.ts";
import type { Deps } from "./ports.ts";

/**
 * The admin events only the server does (its command, or the Worker's scheduled trim): their rows
 * are the server operator's, whichever account id they name (first_admin, signin_link_printed and
 * email_changed_on_server name the account they made or changed).
 */
export const SERVER_EVENTS: ReadonlySet<string> = new Set([
  "first_admin",
  "signin_link_printed",
  "email_changed_on_server",
  "jobs_stopped",
  "audit_hold_on",
  "audit_hold_off",
  "audit_trimmed",
  "storage_mail_claim_cleared",
  "billing_warning_claim_cleared",
  "terms_published",
  "safety_copy_forgotten",
  "files_copied",
  "buckets_checked",
  "mail_check_sent",
]);

/** How many rows one page of the viewer holds. */
export const AUDIT_PAGE = 50;
/** The most rows one CSV file of the Admin page holds: the newest of the filter. The server command writes every row. */
export const AUDIT_CSV_ROWS = 10_000;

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

/** Who acted, as far as the record says. */
export type AuditWho =
  /** An account: by its username as the row recorded it (`actor`) or as it is now, and whether it is an admin. */
  | { kind: "account"; username: string | null; admin: boolean }
  /** An account deleted since, by the username the row recorded, if any. */
  | { kind: "deleted"; username: string | null; admin: boolean }
  /** The server operator (its command) or the server itself (the scheduled trim, the billing sweep). */
  | { kind: "server"; username: null; admin: false }
  /** Nobody named: a visitor, Stripe. */
  | { kind: "none"; username: null; admin: false };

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

/** The kinds of id the record shows whole: an account, a workspace, a version of the terms, an invite. */
const SHOWN_KINDS = new Set(["usr", "ws", "trm", "inv"]);
const ROW_ID = /^([a-z]{2,4})_[0-9a-f]{24}$/;

/** An id as the record shows it: whole for SHOWN_KINDS, else its kind and the underscore; anything that is no id, as it is. */
export function shownId(v: unknown): unknown {
  if (typeof v !== "string") return v;
  const m = ROW_ID.exec(v);
  return m === null || SHOWN_KINDS.has(m[1]!) ? v : `${m[1]}_`;
}

type Raw = { id: string; at: number; event: string; user_id: string | null; workspace_id: string | null; subject: string | null; detail: string | null; user_now: string | null; user_admin: number | null };

function viewOf(r: Raw): AuditView {
  let detail: Record<string, unknown> | null = null;
  if (r.detail !== null) {
    try {
      const d: unknown = JSON.parse(r.detail);
      if (d !== null && typeof d === "object" && !Array.isArray(d)) detail = Object.fromEntries(Object.entries(d as Record<string, unknown>).map(([k, x]) => [k, shownId(x)]));
    } catch {
      detail = null;
    }
  }
  const actor = detail !== null && typeof detail.actor === "string" ? detail.actor : null;
  // Who acted is decided by the row's own account first (rework B2): a row recorded under an account
  // that is not the server's names that account, whatever its detail's `by` says (an admin's undo of
  // the sweep's removal carries by: billing_sweep and is the admin's). `by` speaks only for a row
  // recorded under no account. The server's own events are recorded under the account they are about.
  const byServer = SERVER_EVENTS.has(r.event) || r.user_id === SERVER_ID || (r.user_id === null && detail !== null && (detail.by === "cli" || detail.by === "billing_sweep"));
  // An admin's own action names the admin; another row's account is an admin when it is one now.
  const admin = ACTOR_EVENTS.has(r.event) || r.user_admin === 1;
  const who: AuditWho = byServer
    ? { kind: "server", username: null, admin: false }
    : r.user_id === null
      ? { kind: "none", username: null, admin: false }
      : r.user_admin !== null
        ? { kind: "account", username: actor ?? r.user_now, admin }
        : { kind: "deleted", username: actor, admin };
  return { at: r.at, event: r.event, admin_action: (ADMIN_EVENTS as readonly string[]).includes(r.event), user_id: shownId(r.user_id) as string | null, workspace_id: shownId(r.workspace_id) as string | null, subject: shownId(r.subject) as string | null, who, detail };
}

/** What a read asks for: one workspace's rows or every row, the admin's actions or everything, and where to start. */
export type AuditAsk = { workspace: string | null; kind: "admin" | "all"; before: { at: number; id: string } | null; limit: number; oldestFirst?: boolean };

/**
 * One page of rows, newest first (or oldest first, for the server command, with `before` the last
 * row printed), and the cursor of the next page or null. A workspace's rows are those that name it
 * as their workspace or their subject. One statement, reads only.
 */
/** The WHERE clause and its parameters of a read (auditPage, csvNextOf). */
function whereOf(ask: AuditAsk): { where: string[]; params: (string | number)[] } {
  const where: string[] = [];
  const params: (string | number)[] = [];
  if (ask.workspace !== null) {
    where.push("(a.workspace_id = ? OR a.subject = ?)");
    params.push(ask.workspace, ask.workspace);
  }
  if (ask.kind === "admin") where.push(`a.event IN (${ADMIN_EVENTS_SQL})`);
  const desc = ask.oldestFirst !== true;
  if (ask.before !== null) {
    where.push(desc ? "(a.at < ? OR (a.at = ? AND a.id < ?))" : "(a.at > ? OR (a.at = ? AND a.id > ?))");
    params.push(ask.before.at, ask.before.at, ask.before.id);
  }
  return { where, params };
}

/** The one statement of a page's read and its parameters (exported for the query plans' test: migration 0050's indexes). */
export function auditPageSql(ask: AuditAsk): { sql: string; params: (string | number)[] } {
  const { where, params } = whereOf(ask);
  const desc = ask.oldestFirst !== true;
  return {
    sql: `SELECT a.id, a.at, a.event, a.user_id, a.workspace_id, a.subject, a.detail, u.username AS user_now, u.is_admin AS user_admin
       FROM audit a LEFT JOIN user u ON u.id = a.user_id${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""}
      ORDER BY a.at ${desc ? "DESC" : "ASC"}, a.id ${desc ? "DESC" : "ASC"} LIMIT ?`,
    params: [...params, ask.limit + 1],
  };
}

export async function auditPage(deps: Deps, ask: AuditAsk): Promise<{ rows: AuditView[]; next: string | null; after: { at: number; id: string } | null }> {
  const q = auditPageSql(ask);
  const rows = await deps.db.all<Raw>(q.sql, q.params);
  const page = rows.slice(0, ask.limit);
  const last = page[page.length - 1];
  const more = rows.length > ask.limit && last !== undefined;
  return { rows: page.map(viewOf), next: more ? encodeAuditCursor(last.at, last.id) : null, after: more ? { at: last.at, id: last.id } : null };
}

/**
 * The cursor where the next CSV part of a read starts (rework B3): after the AUDIT_CSV_ROWS rows the
 * file from `ask.before` holds, newest first; null when that file holds every row left. One indexed
 * read of two rows, so the Admin page can offer "Download the next part" on either target.
 */
export async function csvNextOf(deps: Deps, ask: AuditAsk): Promise<string | null> {
  const { where, params } = whereOf({ ...ask, oldestFirst: false });
  const rows = await deps.db.all<{ at: number; id: string }>(
    `SELECT a.at, a.id FROM audit a${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY a.at DESC, a.id DESC LIMIT 2 OFFSET ?`,
    [...params, AUDIT_CSV_ROWS - 1],
  );
  return rows.length === 2 ? encodeAuditCursor(rows[0]!.at, rows[0]!.id) : null;
}

/** The last line of a CSV file the cap cut short (rework B3): the file says itself that older entries are left. UNAPPROVED wording. */
export const CSV_MORE_LINE = `"This file ends here, but the record has older entries. Download the next part from the Admin page."`;

/** The start of a cell a spreadsheet would read as a formula: =, +, -, @, a tab or a carriage return. */
const FORMULA_START = /^[=+\-@\t\r]/;

/** One CSV cell: always quoted, quotes doubled, and an apostrophe before a formula's start, so no cell is ever run. */
export function csvCell(v: unknown): string {
  const text = v === null || v === undefined ? "" : typeof v === "string" ? v : typeof v === "number" || typeof v === "boolean" ? String(v) : JSON.stringify(v);
  const safe = FORMULA_START.test(text) ? `'${text}` : text;
  return `"${safe.replace(/"/g, '""')}"`;
}

/** The CSV file's columns, in order. */
export const CSV_COLUMNS = ["time_utc", "event", "admin_action", "who", "who_username", "who_is_admin", "account_id", "workspace_id", "subject", "detail"] as const;

/** One row as a CSV line (no line end). */
export function csvLine(r: AuditView): string {
  return [new Date(r.at).toISOString(), r.event, r.admin_action ? "yes" : "no", r.who.kind, r.who.username, r.who.admin ? "yes" : "no", r.user_id, r.workspace_id, r.subject, r.detail === null ? null : JSON.stringify(r.detail)].map(csvCell).join(",");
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
  parts.push(r.who.kind === "server" ? "by=server" : r.who.kind === "none" ? "by=nobody" : `by=${r.who.kind === "deleted" ? "deleted:" : ""}${r.who.username ?? "-"}${r.who.admin ? "(admin)" : ""}`);
  if (r.user_id !== null) parts.push(`account=${r.user_id}`);
  if (r.workspace_id !== null) parts.push(`workspace=${r.workspace_id}`);
  if (r.subject !== null) parts.push(`subject=${r.subject}`);
  if (r.detail !== null) parts.push(JSON.stringify(r.detail));
  return forTerminalLine(parts.join("  "));
}

/** The query of both routes: ?workspace=<id>&kind=admin|all&before=<cursor>, each at most once; null for anything else. */
function askOf(url: URL, limit: number): AuditAsk | null {
  const keys = [...url.searchParams.keys()];
  if (keys.some((k) => k !== "workspace" && k !== "kind" && k !== "before") || new Set(keys).size !== keys.length) return null;
  const workspace = url.searchParams.get("workspace");
  if (workspace !== null && !WORKSPACE_ID.test(workspace)) return null;
  const kind = url.searchParams.get("kind") ?? "admin";
  if (kind !== "admin" && kind !== "all") return null;
  const beforeText = url.searchParams.get("before");
  const before = beforeText === null ? null : decodeAuditCursor(beforeText);
  if (beforeText !== null && before === null) return null;
  return { workspace, kind, before, limit };
}

/**
 * How long the record keeps its rows, as the audit trim's own last run says (the app never reads the
 * trim's settings): its newest finished run, no trial and no dry run, that says whether it could delete.
 * - null only when no row has ever been deleted: no `audit_trimmed` row and no run that removed any
 *   (the trim never ran, was always off, or deleted nothing; or the database has no record of runs yet,
 *   before migration 0037). Then "none are deleted" is true.
 * - Both days null when rows were deleted once but the newest run was off or could not use a setting,
 *   or was recorded before the trim counted its days: only that entries cannot be changed here is said.
 * - Otherwise the days it keeps a row and an admin row (each null for a run recorded before it counted them).
 */
export async function auditKeepOf(deps: Pick<Deps, "db">): Promise<{ keep_days: number | null; admin_keep_days: number | null } | null> {
  const missing = (err: unknown) => /no such table: job_history/.test(String((err as Error)?.message ?? err));
  let row: { keep: unknown; admin: unknown; off: unknown } | null;
  let removedOnce = false;
  try {
    row = await deps.db.first<{ keep: unknown; admin: unknown; off: unknown }>(
      `SELECT json_extract(summary, '$.keep_days') AS keep, json_extract(summary, '$.admin_keep_days') AS admin,
              coalesce(json_extract(summary, '$.off'), 0) + coalesce(json_extract(summary, '$.bad_setting'), 0) + coalesce(json_extract(summary, '$.bad_admin_setting'), 0) AS off
         FROM job_history WHERE job = 'audit-trim' AND outcome = 'ok' AND summary IS NOT NULL
          AND (json_extract(summary, '$.keep_days') IS NOT NULL OR json_extract(summary, '$.removed') > 0 OR json_extract(summary, '$.refused') = 1
               OR json_extract(summary, '$.off') = 1 OR json_extract(summary, '$.bad_setting') = 1 OR json_extract(summary, '$.bad_admin_setting') = 1)
        ORDER BY started_at DESC, id DESC LIMIT 1`,
    );
    removedOnce = (await deps.db.first("SELECT 1 AS x FROM job_history WHERE job = 'audit-trim' AND outcome = 'ok' AND json_extract(summary, '$.removed') > 0 LIMIT 1")) !== null;
  } catch (err) {
    if (!missing(err)) throw err;
    row = null;
  }
  // The trim's own row of what it deleted is never deleted (it is bookkeeping): it outlives the run record.
  if (!removedOnce) removedOnce = (await deps.db.first("SELECT 1 AS x FROM audit WHERE event = 'audit_trimmed' LIMIT 1")) !== null;
  if (row === null || Number(row.off) > 0) return removedOnce ? { keep_days: null, admin_keep_days: null } : null;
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
    const ask = askOf(new URL(c.req.url), AUDIT_PAGE);
    if (ask === null) return notFound();
    const page = await auditPage(deps, ask);
    // The detail as the JSON text it is stored as: the page reads it as text, never as markup.
    return json(200, { rows: page.rows.map((r) => ({ ...r, detail: r.detail === null ? null : JSON.stringify(r.detail) })), next: page.next, keep: await auditKeepOf(deps), csv_next: await csvNextOf(deps, ask) });
  });

  /** GET /api/v1/admin/audit.csv: the same rows as a CSV file, at most AUDIT_CSV_ROWS, newest first; x-next-cursor names the rest. It only reads. */
  app.get("/api/v1/admin/audit.csv", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const ask = askOf(new URL(c.req.url), AUDIT_CSV_ROWS);
    if (ask === null) return notFound();
    const page = await auditPage(deps, ask);
    const body = [CSV_HEADER, ...page.rows.map(csvLine), ...(page.next !== null ? [CSV_MORE_LINE] : [])].join("\r\n") + "\r\n";
    const headers: Record<string, string> = {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="audit-${ask.workspace ?? "site"}-${ask.kind}.csv"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (page.next !== null) headers["x-next-cursor"] = page.next;
    return new Response(body, { status: 200, headers });
  });
}
