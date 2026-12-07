// The audit record as proof (src/audit-view.ts; Part 2c of docs/design/admin-edits-design.md), on both
// targets: the fences (no route changes or deletes an audit row; every admin route writes its row or
// is a read on a short list with its reason, and the rows are proved by driving each route), the viewer's
// read (the admin's session alone, its filters and pages, who acted also after a delete, ids of what is
// inside a workspace never shown), the CSV file (formula-safe, its cap), what a delete keeps, and the
// retention of admin rows (AUDIT_ADMIN_KEEP_DAYS). The server command's rows and the source fences are
// test/node-audit-commands.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { ADMIN_EVENTS, ACTOR_EVENTS, auditStatement } from "../src/audit.ts";
import { AUDIT_CSV_ROWS, AUDIT_PAGE, CSV_HEADER, csvCell, decodeAuditCursor, encodeAuditCursor, forTerminalLine, shownId } from "../src/audit-view.ts";
import { DEFAULT_ADMIN_KEEP_DAYS, adminKeepDaysSetting, auditTrim, auditTrimLines } from "../src/audit-trim.ts";
import { auditTrimCounts } from "../src/job-counts.ts";
import { HOST_RULES } from "../src/host-gate.ts";
import { DAY_MS } from "../src/lifetimes.ts";
import type { Deps } from "../src/ports.ts";
import { send, type Json } from "./bundle.ts";
import { sessionOf, withBilling } from "./fake-stripe.ts";

afterEach(() => vi.restoreAllMocks());

const SLOW = { timeout: 300_000 };
const T0 = Date.UTC(2027, 0, 10, 12);
const REFUSED = '{"error":"not_found"}';

/**
 * Every admin route that only reads, and why it writes no audit row: reads are not recorded anywhere
 * in the product (the design's research, Part 2c, item 4). Every other admin route is in AUDITED.
 */
const READ_ONLY: Readonly<Record<string, string>> = {
  "GET /api/v1/admin/summary": "a read: the site's totals",
  "GET /api/v1/admin/accounts": "a read: the list of accounts and their numbers",
  "GET /api/v1/admin/workspaces/:id": "a read: one workspace's page",
  "GET /api/v1/admin/invites": "a read: the open invites",
  "GET /api/v1/admin/jobs": "a read: the scheduled jobs",
  "GET /api/v1/admin/jobs/:job/runs": "a read: one job's runs",
  "GET /api/v1/admin/accounts/:id/removal": "a read: what a delete would remove, in numbers",
  "GET /api/v1/admin/audit": "a read: the audit record itself",
  "GET /api/v1/admin/audit.csv": "a read: the audit record as a file",
};

/** Every admin route that changes something, and the audit event each writes in the batch of its change. */
const AUDITED: Readonly<Record<string, string>> = {
  "PATCH /api/v1/admin/workspaces/:id": "allowance_set",
  "PUT /api/v1/admin/workspaces/:id/name": "workspace_renamed",
  "PUT /api/v1/admin/accounts/:id/username": "username_changed",
  "PUT /api/v1/admin/workspaces/:id/plan": "plan_granted",
  "PUT /api/v1/admin/workspaces/:id/trial-end": "trial_end_set",
  "POST /api/v1/admin/invites": "invite_sent",
  "POST /api/v1/admin/invites/:id/resend": "invite_resent",
  "DELETE /api/v1/admin/invites/:id": "invite_cancelled",
  "POST /api/v1/admin/jobs/start": "jobs_started",
  "PATCH /api/v1/admin/jobs/:job": "job_schedule_changed",
  "POST /api/v1/admin/jobs/:job/run": "job_trial_queued",
  "POST /api/v1/admin/accounts/:id/disable": "account_disabled",
  "POST /api/v1/admin/accounts/:id/enable": "account_enabled",
  "POST /api/v1/admin/accounts/:id/undo-removal": "account_removal_undone",
  "DELETE /api/v1/admin/accounts/:id": "account_delete_started",
};

/** A site with billing, an admin `mara` and two accounts, `rook` and `wren`, made at T0, and a clock that moves when told. */
async function site() {
  const ctx = await makeDeps({}, { mail: true });
  let now = T0;
  ctx.deps.now = () => now;
  withBilling(ctx.deps);
  const admin = await seedAccount(ctx.deps, { admin: true, username: "mara" });
  const a = await seedAccount(ctx.deps, { username: "rook" });
  const b = await seedAccount(ctx.deps, { username: "wren" });
  return { ...ctx, admin, a, b, now: () => now, at: (ms: number) => (now = ms) };
}
type Site = Awaited<ReturnType<typeof site>>;

/** One request with the admin's session (a fresh one each time, so a moved clock never ends it). */
async function asAdmin(s: Site, method: string, path: string, body?: unknown) {
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  return send(s.deps, method, path, { headers: body === undefined ? h : { ...h, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}
const countOf = async (deps: Deps, event: string) => (await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM audit WHERE event = ?", [event]))!.n;
const read = async (s: Site, query: string) => (await asAdmin(s, "GET", `/api/v1/admin/audit${query}`)).json as { rows: Json[]; next: string | null };

describe("the fences", () => {
  it("no route changes or deletes an audit row: every route of the audit record only reads", () => {
    const audit = Object.keys(HOST_RULES).filter((k) => /\/audit\b/.test(k.split(" ")[1]!));
    expect(audit.sort()).toEqual(["GET /api/v1/admin/audit", "GET /api/v1/admin/audit.csv"]);
  });

  it("every admin route writes an audit row or is a read on the short list with its reason, and nothing else is listed", () => {
    const admin = Object.keys(HOST_RULES).filter((k) => k.includes(" /api/v1/admin/"));
    expect([...Object.keys(READ_ONLY), ...Object.keys(AUDITED)].sort()).toEqual(admin.sort());
    for (const key of Object.keys(READ_ONLY)) expect(key.startsWith("GET "), key).toBe(true);
    for (const key of Object.keys(AUDITED)) expect(key.startsWith("GET "), key).toBe(false);
    // Each audited route's event is an admin action, which the viewer's "Admin actions" shows and the trim keeps longest.
    for (const event of Object.values(AUDITED)) expect(ADMIN_EVENTS as readonly string[], event).toContain(event);
  });

  it("driving each audited admin route writes its row, with the admin as who acted", SLOW, async () => {
    const s = await site();
    const ws = (id: string, rest = "") => `/api/v1/admin/workspaces/${id}${rest}`;
    const acct = (id: string, rest = "") => `/api/v1/admin/accounts/${id}${rest}`;
    const seen: string[] = [];
    async function drive(key: string, call: () => Promise<{ status: number; text: string }>) {
      const event = AUDITED[key]!;
      const before = await countOf(s.deps, event);
      s.at(s.now() + 60_000);
      const r = await call();
      expect(r.status, `${key}: ${r.text}`).toBeLessThan(300);
      expect(await countOf(s.deps, event), key).toBe(before + 1);
      // Who acted, as the viewer reads it: the admin, by username.
      const rows = (await read(s, "?kind=admin")).rows;
      const row = rows.find((x) => x.event === event)!;
      expect(row.who, key).toEqual({ kind: "account", username: "mara", admin: true });
      seen.push(key);
    }
    await drive("PUT /api/v1/admin/workspaces/:id/name", () => asAdmin(s, "PUT", ws(s.a.workspaceId, "/name"), { name: "Harbor" }));
    await drive("PUT /api/v1/admin/accounts/:id/username", () => asAdmin(s, "PUT", acct(s.a.userId, "/username"), { username: "rook-two", allow_reserved: false }));
    await drive("PUT /api/v1/admin/workspaces/:id/trial-end", () => asAdmin(s, "PUT", ws(s.a.workspaceId, "/trial-end"), { ends: "2027-04-30" }));
    await drive("PUT /api/v1/admin/workspaces/:id/plan", () => asAdmin(s, "PUT", ws(s.a.workspaceId, "/plan"), { plan: "essentials", until: null }));
    await drive("PATCH /api/v1/admin/workspaces/:id", () => asAdmin(s, "PATCH", ws(s.a.workspaceId), { storage_allowance_bytes: 2_000_000_000 }));
    await drive("POST /api/v1/admin/invites", () => asAdmin(s, "POST", "/api/v1/admin/invites", { email: "newcomer@example.com" }));
    const invite = (await s.deps.db.first<{ id: string }>("SELECT id FROM invite WHERE email = 'newcomer@example.com'"))!.id;
    await drive("POST /api/v1/admin/invites/:id/resend", () => asAdmin(s, "POST", `/api/v1/admin/invites/${invite}/resend`));
    await drive("DELETE /api/v1/admin/invites/:id", () => asAdmin(s, "DELETE", `/api/v1/admin/invites/${invite}`));
    // The jobs: a timer that ticked twice, then Start, a change and a trial run.
    await s.deps.db.run("INSERT INTO job_tick (id, last_at, prev_at) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET last_at = excluded.last_at, prev_at = excluded.prev_at", [s.now() + 60_000, s.now() + 60_000 - 15 * 60_000]);
    await drive("POST /api/v1/admin/jobs/start", () => asAdmin(s, "POST", "/api/v1/admin/jobs/start"));
    await drive("PATCH /api/v1/admin/jobs/:job", () => asAdmin(s, "PATCH", "/api/v1/admin/jobs/billing-sweep", { enabled: true, every_minutes: 720, at_minute: 555 }));
    await drive("POST /api/v1/admin/jobs/:job/run", () => asAdmin(s, "POST", "/api/v1/admin/jobs/billing-sweep/run", { trial: true }));
    // An account: disabled, enabled, disabled again; a delete recorded that removed nothing, undone; then deleted.
    await drive("POST /api/v1/admin/accounts/:id/disable", () => asAdmin(s, "POST", acct(s.b.userId, "/disable")));
    await drive("POST /api/v1/admin/accounts/:id/enable", () => asAdmin(s, "POST", acct(s.b.userId, "/enable")));
    expect((await asAdmin(s, "POST", acct(s.b.userId, "/disable"))).status).toBe(204);
    await s.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, ?)", [s.b.userId, s.b.workspaceId, s.admin.userId, s.now()]);
    await drive("POST /api/v1/admin/accounts/:id/undo-removal", () => asAdmin(s, "POST", acct(s.b.userId, "/undo-removal")));
    await drive("DELETE /api/v1/admin/accounts/:id", async () => {
      let r = await asAdmin(s, "DELETE", acct(s.b.userId), { username: "wren" });
      for (let i = 0; r.status === 202 && i < 20; i++) r = await asAdmin(s, "DELETE", acct(s.b.userId), { username: "wren" });
      return r;
    });
    expect(seen.sort()).toEqual(Object.keys(AUDITED).sort());
  });
});

describe("what a delete keeps", () => {
  it("the admin rows about a deleted account stay, and name it by its username; the viewer says Deleted account for its own rows", SLOW, async () => {
    const s = await site();
    const acct = (rest = "") => `/api/v1/admin/accounts/${s.b.userId}${rest}`;
    // The account acts itself (a sign-in), and the admin acts on it.
    await asAdmin(s, "PATCH", `/api/v1/admin/workspaces/${s.b.workspaceId}`, { storage_allowance_bytes: 1_000_000_000 });
    await sessionOf(s.deps, s.b.userId);
    expect((await asAdmin(s, "POST", acct("/disable"))).status).toBe(204);
    let r = await asAdmin(s, "DELETE", acct(), { username: "wren" });
    for (let i = 0; r.status === 202 && i < 20; i++) r = await asAdmin(s, "DELETE", acct(), { username: "wren" });
    expect(r.status).toBe(200);
    const rows = (await read(s, `?kind=all&workspace=${s.b.workspaceId}`)).rows;
    const events = rows.map((x) => x.event);
    for (const e of ["allowance_set", "account_disabled", "account_delete_started", "account_deleted"]) expect(events, e).toContain(e);
    const detail = (e: string) => JSON.parse(rows.find((x) => x.event === e)!.detail as string) as Json;
    expect(detail("account_deleted")).toEqual({ actor: "mara", username: "wren" });
    expect(detail("account_delete_started")).toEqual({ actor: "mara", username: "wren" });
    expect(detail("account_disabled")).toEqual({ actor: "mara", username: "wren" });
    // The deleted account's own sign-in: who is a deleted account, with its id and no name the row did not record.
    const own = rows.find((x) => x.event === "signin" && x.user_id === s.b.userId)!;
    expect(own.who).toEqual({ kind: "deleted", username: null, admin: false });
  });
});

describe("the viewer's read", () => {
  it("the admin's session alone; a query not as described is the one 404", SLOW, async () => {
    const s = await site();
    const member = await sessionOf(s.deps, s.a.userId);
    for (const path of ["/api/v1/admin/audit", "/api/v1/admin/audit.csv"]) {
      expect((await send(s.deps, "GET", path, { headers: member.headers })).text).toBe(REFUSED);
      expect((await send(s.deps, "GET", path, { token: s.a.token })).text).toBe(REFUSED);
      expect((await send(s.deps, "GET", path, { token: s.admin.token })).text).toBe(REFUSED);
      expect((await send(s.deps, "GET", path)).text).toBe(REFUSED);
      for (const q of ["?kind=x", "?workspace=ws_0", "?before=%%", "?before=abc", "?kind=all&kind=all", "?limit=5"]) expect((await asAdmin(s, "GET", `${path}${q}`)).text, `${path}${q}`).toBe(REFUSED);
    }
    // No other method answers on its path: there is nothing to change or delete.
    for (const method of ["POST", "PUT", "PATCH", "DELETE"]) expect((await asAdmin(s, method, "/api/v1/admin/audit", {})).status, method).toBe(404);
  });

  it("Admin actions by default, Everything on request, one workspace's rows, newest first, in pages", SLOW, async () => {
    const s = await site();
    await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "Harbor" });
    s.at(T0 + 1000);
    await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.b.workspaceId}/name`, { name: "Quay" });
    const admin = await read(s, "");
    expect(admin.rows.every((x) => x.admin_action === true)).toBe(true);
    expect(admin.rows.slice(0, 2).map((x) => JSON.parse(x.detail as string).after)).toEqual(["Quay", "Harbor"]);
    const all = await read(s, "?kind=all");
    expect(all.rows.some((x) => x.event === "signin")).toBe(true);
    const mine = await read(s, `?workspace=${s.a.workspaceId}`);
    expect(mine.rows.map((x) => x.event)).toEqual(["workspace_renamed"]);
    // Pages: AUDIT_PAGE rows, then the rest from the cursor, nothing twice and nothing left out.
    for (let i = 0; i < AUDIT_PAGE + 3; i++) {
      s.at(T0 + 2000 + i);
      await s.deps.db.batch([auditStatement(s.deps, { event: "allowance_set", userId: s.admin.userId, workspaceId: s.a.workspaceId, subject: s.a.workspaceId, detail: { old_bytes: i, new_bytes: i + 1, actor: "mara" } })]);
    }
    const first = await read(s, `?workspace=${s.a.workspaceId}`);
    expect(first.rows.length).toBe(AUDIT_PAGE);
    const second = await read(s, `?workspace=${s.a.workspaceId}&before=${first.next}`);
    expect(second.next).toBeNull();
    expect(first.rows.length + second.rows.length).toBe(AUDIT_PAGE + 4);
    const ats = [...first.rows, ...second.rows].map((x) => x.at as number);
    expect(ats).toEqual([...ats].sort((x, y) => y - x));
  });

  it("an id of something inside a workspace is shown as its kind alone; accounts and workspaces whole", () => {
    expect(shownId("tour_0123456789abcdef01234567")).toBe("tour_");
    expect(shownId("ses_0123456789abcdef01234567")).toBe("ses_");
    expect(shownId("tok_0123456789abcdef01234567")).toBe("tok_");
    expect(shownId("med_0123456789abcdef01234567")).toBe("med_");
    expect(shownId("usr_0123456789abcdef01234567")).toBe("usr_0123456789abcdef01234567");
    expect(shownId("ws_0123456789abcdef01234567")).toBe("ws_0123456789abcdef01234567");
    expect(shownId("billing_sweep")).toBe("billing_sweep");
    expect(shownId(5)).toBe(5);
  });

  it("a cursor is only what a page gave", () => {
    const c = encodeAuditCursor(1234, "aud_0123456789abcdef01234567");
    expect(decodeAuditCursor(c)).toEqual({ at: 1234, id: "aud_0123456789abcdef01234567" });
    for (const bad of ["", "x".repeat(101), "!!", btoa("1234.tour_0123456789abcdef01234567"), btoa("-1.aud_0123456789abcdef01234567"), btoa("12 34.aud_0123456789abcdef01234567")]) expect(decodeAuditCursor(bad), bad).toBeNull();
  });
});

describe("the CSV file and the terminal", () => {
  it("every cell quoted, a formula's start made inert, and a file of at most AUDIT_CSV_ROWS rows with the cursor of the rest", SLOW, async () => {
    expect(csvCell("=1+1")).toBe(`"'=1+1"`);
    expect(csvCell("+1")).toBe(`"'+1"`);
    expect(csvCell("-1")).toBe(`"'-1"`);
    expect(csvCell("@sum")).toBe(`"'@sum"`);
    expect(csvCell("\tx")).toBe(`"'\tx"`);
    expect(csvCell("\rx")).toBe(`"'\rx"`);
    expect(csvCell('say "hi"')).toBe(`"say ""hi"""`);
    expect(csvCell(null)).toBe(`""`);
    expect(csvCell(12)).toBe(`"12"`);
    const s = await site();
    await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "=HYPERLINK(\"x\")" });
    const file = await asAdmin(s, "GET", `/api/v1/admin/audit.csv?workspace=${s.a.workspaceId}`);
    expect(file.headers.get("content-disposition")).toBe(`attachment; filename="audit-${s.a.workspaceId}-admin.csv"`);
    expect(file.headers.get("cache-control")).toBe("no-store");
    const lines = file.text.split("\r\n");
    expect(lines[0]).toBe(CSV_HEADER);
    expect(lines.length).toBe(3);
    // The detail cell starts with a brace, so it is no formula; the name inside it stays text in a quoted cell.
    expect(lines[1]).toContain(`"{""before"":""Account"",""after"":""=HYPERLINK(\\""x\\"")"",""actor"":""mara""}"`);
    expect(file.headers.get("x-next-cursor")).toBeNull();
    expect(AUDIT_CSV_ROWS).toBe(10_000);
  });

  it("a line for a terminal holds no control, line separator or direction character", () => {
    const bad = [0x1b, 0x07, 0x2028, 0x2029, 0x202e, 0x2066, 0x200f, 0x061c, 0xfeff, 0x9b].map((n) => String.fromCharCode(n));
    for (const c of bad) expect(forTerminalLine(`a${c}b`), c.charCodeAt(0).toString(16)).toBe(`a${String.fromCharCode(0xfffd)}b`);
    expect(forTerminalLine("Harbor \"Studio\" <b>")).toBe("Harbor \"Studio\" <b>");
  });
});

describe("the retention of admin rows", () => {
  it("with the trim on: admin rows kept AUDIT_ADMIN_KEEP_DAYS (7 years by default), the rest AUDIT_KEEP_DAYS; the trim records both; off deletes nothing", SLOW, async () => {
    const { deps } = await makeDeps();
    deps.now = () => T0;
    const owner = await seedAccount(deps, { admin: true, username: "mara" });
    const put = (id: string, at: number, event: "allowance_set" | "signin") =>
      deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, ?, ?, NULL, NULL, NULL)", [id, at, event, owner.userId]);
    await deps.db.run("DELETE FROM audit");
    // Recent rows enough that the trim's sanity bound does not refuse.
    for (let i = 0; i < 10; i++) await put(`aud_${(100 + i).toString(16).padStart(24, "0")}`, T0 - DAY_MS, "signin");
    await put("aud_000000000000000000000001", T0 - 400 * DAY_MS, "allowance_set");
    await put("aud_000000000000000000000002", T0 - 400 * DAY_MS, "signin");
    await put("aud_000000000000000000000003", T0 - 2600 * DAY_MS, "allowance_set");
    const left = async () => (await deps.db.all<{ id: string }>("SELECT id FROM audit WHERE id < 'aud_000000000000000000000010' ORDER BY id")).map((r) => r.id);
    // Off: nothing is deleted, the admin rows included.
    const off = await auditTrim(deps, { keepDays: 365, remove: false, why: "off" });
    expect([off.mode, off.wouldDelete]).toEqual(["counted", 2]);
    expect(await left()).toEqual(["aud_000000000000000000000001", "aud_000000000000000000000002", "aud_000000000000000000000003"]);
    // On: the year-old admin row stays, the year-old other row and the 7-year-old admin row go.
    const on = await auditTrim(deps, { keepDays: 365, adminKeepDays: adminKeepDaysSetting(undefined), remove: true });
    expect(on.deleted).toBe(2);
    expect(await left()).toEqual(["aud_000000000000000000000001"]);
    expect(auditTrimLines(on)).toContain(`Rows of the admin's and the server operator's actions are kept for ${DEFAULT_ADMIN_KEEP_DAYS} days: those from before ${new Date(T0 - DEFAULT_ADMIN_KEEP_DAYS * DAY_MS).toISOString()} are due.`);
    // The trim records itself, with both periods.
    const rec = await deps.db.first<{ detail: string }>("SELECT detail FROM audit WHERE event = 'audit_trimmed'");
    expect(JSON.parse(rec!.detail)).toEqual({ rows: 2, keep_days: 365, admin_keep_days: DEFAULT_ADMIN_KEEP_DAYS });
    // An admin row is never kept shorter than any other row; a value it cannot use deletes nothing.
    expect((await auditTrim(deps, { keepDays: 400, adminKeepDays: 30, remove: false, why: "dry_run" })).adminKeepDays).toBe(400);
    const bad = await auditTrim(deps, { keepDays: 365, adminKeepDays: adminKeepDaysSetting("forever"), remove: true });
    expect([bad.mode, bad.deleted]).toEqual(["refused", 0]);
    expect(auditTrimLines(bad)).toEqual(["audit trim: AUDIT_ADMIN_KEEP_DAYS is not a whole number of days from 30 to 3650, so nothing was deleted. Correct or remove the line."]);
    // The scheduled jobs card is told which setting it could not use.
    expect(auditTrimCounts(bad)).toEqual({ bad_admin_setting: 1 });
    expect(auditTrimCounts(await auditTrim(deps, { keepDays: null, remove: true }))).toEqual({ bad_setting: 1 });
    expect([adminKeepDaysSetting(""), adminKeepDaysSetting("  "), adminKeepDaysSetting("3650"), adminKeepDaysSetting("29"), adminKeepDaysSetting(1000)]).toEqual([DEFAULT_ADMIN_KEEP_DAYS, DEFAULT_ADMIN_KEEP_DAYS, 3650, null, 1000]);
  });

  it("the record's read says how long rows are kept as the trim's last run says: null when it never ran, was off or could not use a setting; its periods when it could delete; a trial or dry run says nothing", SLOW, async () => {
    const s = await site();
    expect(((await read(s, "")) as unknown as Json).keep).toBeNull();
    let n = 0;
    const ran = async (summary: Json, outcome = "ok", by = "timer") => {
      n += 1;
      await s.deps.db.run("INSERT INTO job_history (job, started_at, ended_at, outcome, started_by, summary) VALUES ('audit-trim', ?, ?, ?, ?, ?)", [T0 + n, T0 + n, outcome, by, JSON.stringify(summary)]);
    };
    const keep = async () => ((await read(s, "?kind=all")) as unknown as Json).keep;
    await ran({ off: 1, would_remove: 3 });
    expect(await keep()).toBeNull();
    await ran({ removed: 2, would_remove: 0, off: 0, refused: 0, more: 0, keep_days: 365, admin_keep_days: 2555 });
    expect(await keep()).toEqual({ keep_days: 365, admin_keep_days: 2555 });
    // A trial run, and a dry run (counted, not off, no days), change nothing of what it says.
    await ran({ would_remove: 9 }, "trial", "trial");
    await ran({ removed: 0, would_remove: 9, off: 0, refused: 0, more: 0 }, "ok", "manual");
    expect(await keep()).toEqual({ keep_days: 365, admin_keep_days: 2555 });
    await ran({ bad_admin_setting: 1 });
    expect(await keep()).toBeNull();
    // A run recorded before the trim counted its days, which deleted: on, the periods not known.
    await ran({ removed: 4, would_remove: 0, off: 0, refused: 0, more: 0 });
    expect(await keep()).toEqual({ keep_days: null, admin_keep_days: null });
    // The counts a run records: the days only when it could delete.
    const on = await auditTrim(s.deps, { keepDays: 365, remove: false, why: "dry_run" });
    expect(auditTrimCounts(on)).not.toHaveProperty("keep_days");
  });

  it("the admin actions are the events the admin and the server operator write: each actor event is one", () => {
    for (const e of ACTOR_EVENTS) expect(ADMIN_EVENTS as readonly string[], e).toContain(e);
  });
});
