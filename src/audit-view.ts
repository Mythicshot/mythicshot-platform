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

/**
 * The rows the scheduled sweeps write about an account, under no account of their own (rework round 2,
 * D8): the billing sweep's warnings and removal steps, and the storage sweep's mail. They are the
 * server's, as the sweep's other rows are (recorded under its fixed id, or with by: billing_sweep).
 */
export const SWEEP_EVENTS: ReadonlySet<string> = new Set(["billing_warning_sent", "billing_removal_step", "billing_removal_finished", "billing_removal_stopped", "storage_mail_sent"]);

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
  const byServer = SERVER_EVENTS.has(r.event) || r.user_id === SERVER_ID || (r.user_id === null && (SWEEP_EVENTS.has(r.event) || (detail !== null && (detail.by === "cli" || detail.by === "billing_sweep"))));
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
export type AuditAsk = {
  workspace: string | null;
  kind: "admin" | "all";
  before: { at: number; id: string } | null;
  limit: number;
  oldestFirst?: boolean;
  /** A CSV part's two ends, both included (the newest row, then the oldest), as auditPartOf planned it (rework round 2, D1). */
  from?: { at: number; id: string };
  through?: { at: number; id: string };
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
  if (ask.kind === "admin") where.push(`a.event IN (${ADMIN_EVENTS_SQL})`);
  const desc = ask.oldestFirst !== true;
  if (ask.before !== null) {
    where.push(desc ? "(a.at < ? OR (a.at = ? AND a.id < ?))" : "(a.at > ? OR (a.at = ? AND a.id > ?))");
    params.push(ask.before.at, ask.before.at, ask.before.id);
  }
  if (ask.from !== undefined) {
    where.push("(a.at < ? OR (a.at = ? AND a.id <= ?))");
    params.push(ask.from.at, ask.from.at, ask.from.id);
  }
  if (ask.through !== undefined) {
    where.push("(a.at > ? OR (a.at = ? AND a.id >= ?))");
    params.push(ask.through.at, ask.through.at, ask.through.id);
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
 * The plan of one CSV part (rework round 2, D1 and D4): the newest row of the filter older than
 * `ask.before` (none: the newest of all) and the oldest of the AUDIT_CSV_ROWS rows from it, both as
 * cursors, with their times and whether older rows are left. The part is then downloaded as exactly the
 * rows between the two, both included (?from=&through=), so the file and the next part's start
 * (before= its `through`) come from the same two rows and cannot drift: a row written meanwhile is newer
 * than both, a row the trim deleted meanwhile is gone from both. Two indexed reads of one row each,
 * and only when the Admin page asks for a part, never on the viewer's pages. Null for no row.
 */
export async function auditPartOf(deps: Deps, ask: AuditAsk): Promise<{ from: string; through: string; first_at: number; last_at: number; more: boolean } | null> {
  const { where, params } = whereOf({ ...ask, oldestFirst: false, from: undefined, through: undefined });
  const at = (offset: number) =>
    deps.db.first<{ at: number; id: string }>(`SELECT a.at, a.id FROM audit a${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY a.at DESC, a.id DESC LIMIT 1 OFFSET ?`, [...params, offset]);
  const newest = await at(0);
  if (newest === null) return null;
  const cut = await at(AUDIT_CSV_ROWS - 1);
  const oldest = cut ?? (await deps.db.first<{ at: number; id: string }>(`SELECT a.at, a.id FROM audit a${where.length > 0 ? ` WHERE ${where.join(" AND ")}` : ""} ORDER BY a.at ASC, a.id ASC LIMIT 1`, params))!;
  const more = cut !== null && (await at(AUDIT_CSV_ROWS)) !== null;
  return { from: encodeAuditCursor(newest.at, newest.id), through: encodeAuditCursor(oldest.at, oldest.id), first_at: newest.at, last_at: oldest.at, more };
}

/**
 * The last line of a CSV file the cap or its part cut short (rework B3, round 2 D1 and D13): one row,
 * padded to the header's columns, whose first cell says, in words a person holding the files can check,
 * the time and id of the last entry in this file, so the next part's first entry is the one right after.
 * Formula-safe and quoted like every cell. UNAPPROVED wording.
 */
export function csvMoreLine(lastAt: number, lastId: string): string {
  const text = `This part ends with the entry of ${new Date(lastAt).toISOString()} (${lastId}). The record has older entries: download the next part from the Admin page.`;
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

/**
 * The query of both routes: ?workspace=<id>&kind=admin|all&before=<cursor>, each at most once; the CSV
 * file also takes a part's two ends, ?from=<cursor>&through=<cursor> together and without before, and the
 * viewer ?csv_part=1 for the plan of a part (auditPartOf). Null for anything else.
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
  if (extra.includes("from")) {
    const fromText = url.searchParams.get("from");
    const throughText = url.searchParams.get("through");
    if ((fromText === null) !== (throughText === null)) return null;
    if (fromText !== null && throughText !== null) {
      const from = decodeAuditCursor(fromText);
      const through = decodeAuditCursor(throughText);
      if (from === null || through === null || before !== null) return null;
      if (through.at > from.at || (through.at === from.at && through.id > from.id)) return null;
      ask.from = from;
      ask.through = through;
    }
  }
  if (extra.includes("csv_part")) {
    const part = url.searchParams.get("csv_part");
    if (part !== null && part !== "1") return null;
  }
  return ask;
}

/**
 * How long the record keeps its rows, as the audit trim's own last run says (the app never reads the
 * trim's settings): its newest finished run, no trial and no dry run, that says whether it could delete.
 * - null only when the trim has run and was off every time it said so, and no row has ever been deleted
 *   (no `audit_trimmed` row: the trim writes one with every delete, in the same write, and never deletes
 *   it, rework round 2 D3). Then "none are deleted" is true.
 * - Both days null when no run is recorded yet (a new site, the jobs not started, or a database before
 *   migration 0037): with AUDIT_TRIM on, the first run may delete, so nothing is promised (D3); and when
 *   rows were deleted once but the newest run was off or could not use a setting, or was recorded
 *   before the trim counted its days. The page then says only that entries cannot be changed here.
 * - Otherwise the days it keeps a row and an admin row (each null for a run recorded before it counted them).
 */
export async function auditKeepOf(deps: Pick<Deps, "db">): Promise<{ keep_days: number | null; admin_keep_days: number | null } | null> {
  const missing = (err: unknown) => /no such table: job_history/.test(String((err as Error)?.message ?? err));
  let row: { keep: unknown; admin: unknown; off: unknown } | null;
  try {
    row = await deps.db.first<{ keep: unknown; admin: unknown; off: unknown }>(
      `SELECT json_extract(summary, '$.keep_days') AS keep, json_extract(summary, '$.admin_keep_days') AS admin,
              coalesce(json_extract(summary, '$.off'), 0) + coalesce(json_extract(summary, '$.bad_setting'), 0) + coalesce(json_extract(summary, '$.bad_admin_setting'), 0) AS off
         FROM job_history WHERE job = 'audit-trim' AND outcome = 'ok' AND summary IS NOT NULL
          AND (json_extract(summary, '$.keep_days') IS NOT NULL OR json_extract(summary, '$.removed') > 0 OR json_extract(summary, '$.refused') = 1
               OR json_extract(summary, '$.off') = 1 OR json_extract(summary, '$.bad_setting') = 1 OR json_extract(summary, '$.bad_admin_setting') = 1)
        ORDER BY started_at DESC, id DESC LIMIT 1`,
    );
  } catch (err) {
    if (!missing(err)) throw err;
    row = null;
  }
  const unknown = { keep_days: null, admin_keep_days: null };
  if (row === null) return unknown;
  if (Number(row.off) > 0) {
    // Every deletion has its audit_trimmed row, written with it and never deleted; the run record says it too while it is kept.
    const removedOnce =
      (await deps.db.first("SELECT 1 AS x FROM audit WHERE event = 'audit_trimmed' LIMIT 1")) !== null ||
      (await deps.db.first("SELECT 1 AS x FROM job_history WHERE job = 'audit-trim' AND outcome = 'ok' AND json_extract(summary, '$.removed') > 0 LIMIT 1")) !== null;
    return removedOnce ? unknown : null;
  }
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
    const ask = askOf(url, AUDIT_PAGE, ["csv_part"]);
    if (ask === null) return notFound();
    const page = await auditPage(deps, ask);
    // The plan of a CSV part only when the Admin page asks for one (D4): no read of the cap's rows on a viewer's page.
    const part = url.searchParams.get("csv_part") === "1" ? { csv_part: await auditPartOf(deps, ask) } : {};
    // The detail as the JSON text it is stored as: the page reads it as text, never as markup.
    return json(200, { rows: page.rows.map((r) => ({ ...r, detail: r.detail === null ? null : JSON.stringify(r.detail) })), next: page.next, keep: await auditKeepOf(deps), ...part });
  });

  /** GET /api/v1/admin/audit.csv: the same rows as a CSV file, at most AUDIT_CSV_ROWS (or one part's, from= through=), newest first; x-next-cursor names the rest. It only reads. */
  app.get("/api/v1/admin/audit.csv", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const ask = askOf(new URL(c.req.url), AUDIT_CSV_ROWS, ["from", "through"]);
    if (ask === null) return notFound();
    const page = await auditPage(deps, ask);
    // A part ends where its plan said (through); older rows left: the last line names the last entry of this file.
    const older = ask.through === undefined ? page.after : page.after ?? ((await auditPage(deps, { ...ask, from: undefined, through: undefined, before: ask.through, limit: 1 })).rows.length > 0 ? ask.through : null);
    const last = older === null ? null : page.rows.length > 0 ? older : null;
    const body = [CSV_HEADER, ...page.rows.map(csvLine), ...(last !== null ? [csvMoreLine(last.at, last.id)] : [])].join("\r\n") + "\r\n";
    const headers: Record<string, string> = {
      "content-type": "text/csv; charset=utf-8",
      "content-disposition": `attachment; filename="audit-${ask.workspace ?? "site"}-${ask.kind}.csv"`,
      "cache-control": "no-store",
      "x-content-type-options": "nosniff",
    };
    if (last !== null) headers["x-next-cursor"] = encodeAuditCursor(last.at, last.id);
    return new Response(body, { status: 200, headers });
  });
}
