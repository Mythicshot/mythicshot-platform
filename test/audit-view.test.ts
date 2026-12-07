// The audit record as proof (src/audit-view.ts; Part 2c of docs/design/admin-edits-design.md), on both
// targets: the fences (no route changes or deletes an audit row; every admin route writes its row or
// is a read on a short list with its reason, and the rows are proved by driving each route), the viewer's
// read (the admin's session alone, its filters and pages, who acted also after a delete, ids of what is
// inside a workspace never shown), the CSV file (formula-safe, its cap), what a delete keeps, and the
// retention of admin rows (AUDIT_ADMIN_KEEP_DAYS). The server command's rows and the source fences are
// test/node-audit-commands.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { ADMIN_EVENTS, ACTOR_EVENTS, AUDIT_EVENTS, auditStatement } from "../src/audit.ts";
import { AUDIT_CSV_ROWS, AUDIT_PAGE, AUDIT_PART_MAX, CSV_HEADER, auditPage, auditPageSql, terminalLine, csvCell, decodeAuditCursor, encodeAuditCursor, forTerminalLine, shownId } from "../src/audit-view.ts";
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

  it("who acted is the row's own account first: a detail's by never turns a recorded admin into the server, in the viewer and the CSV file", SLOW, async () => {
    const s = await site();
    const SERVER = "usr_000000000000000000000000";
    const rowsOf = [
      // The admin's undo of the sweep's removal: by billing_sweep, recorded under the admin.
      { event: "account_removal_undone", userId: s.admin.userId, detail: { by: "billing_sweep", actor: "mara", username: "wren" }, want: { kind: "account", username: "mara", admin: true } },
      // The sweep's own disable (no account) and its enable at the end of a content removal (the server's id).
      { event: "account_disabled", userId: null, detail: { by: "billing_sweep" }, want: { kind: "server", username: null, admin: false } },
      { event: "account_enabled", userId: SERVER, detail: { by: "billing_sweep" }, want: { kind: "server", username: null, admin: false } },
      // The server operator's edit through the command: by cli, under the operator's id.
      { event: "plan_granted", userId: SERVER, detail: { by: "cli", actor: null, plan: "essentials" }, want: { kind: "server", username: null, admin: false } },
      // An admin's disable from the page: no by at all.
      { event: "account_disabled", userId: s.admin.userId, detail: { actor: "mara", username: "wren" }, want: { kind: "account", username: "mara", admin: true } },
      // A row a member wrote, with a by of its own, stays the member's.
      { event: "signin", userId: s.b.userId, detail: { by: "cli" }, want: { kind: "account", username: "wren", admin: false } },
    ];
    for (const [i, r] of rowsOf.entries()) {
      s.at(T0 + 10 + i);
      await s.deps.db.batch([auditStatement(s.deps, { event: r.event as Parameters<typeof auditStatement>[1]["event"], userId: r.userId ?? undefined, workspaceId: s.b.workspaceId, subject: s.b.userId, detail: r.detail as unknown as Record<string, string | number | null> })]);
    }
    const got = (await read(s, `?kind=all&workspace=${s.b.workspaceId}`)).rows.filter((x) => (x.at as number) >= T0 + 10).reverse();
    expect(got.map((x) => [x.event, x.who])).toEqual(rowsOf.map((r) => [r.event, r.want]));
    // The CSV file's who and who_is_admin columns say the same.
    const csv = (await asAdmin(s, "GET", `/api/v1/admin/audit.csv?kind=all&workspace=${s.b.workspaceId}`)).text.split("\r\n").filter((l) => l.includes("account_removal_undone"));
    expect(csv).toHaveLength(1);
    expect(csv[0]).toContain(`"account","mara","yes"`);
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

  it("a CSV part is planned and downloaded from the same two rows: rows written before the export are all in one part, none twice; later parts are stable; the filter carries over; the last part has no final line (D1, D4, D13)", SLOW, async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    let made = 0;
    const add = async (count: number, workspace: string, at: (k: number) => number) => {
      for (let i = 0; i < count; i += 500) {
        await s.deps.db.batch(
          Array.from({ length: Math.min(500, count - i) }, (_, k) => {
            const n = made++;
            return { sql: "INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, 'signin', NULL, ?, NULL, ?)", params: [`aud_${n.toString(16).padStart(24, "0")}`, at(i + k), workspace, JSON.stringify({ n })] };
          }),
        );
      }
    };
    const n = AUDIT_CSV_ROWS + 5;
    await add(n, ws, (k) => T0 - n + k);
    // Another workspace's rows, interleaved in time: never in this workspace's parts.
    await add(40, s.b.workspaceId, (k) => T0 - n + k * 100);
    // The viewer's own page reads no part (D4).
    expect(Object.keys((await read(s, `?kind=all&workspace=${ws}`)) as unknown as Json).sort()).toEqual(["keep", "next", "rows"]);
    // Rows written after the card loaded, before the export: in part 1.
    await add(7, ws, (k) => T0 + 10 + k);
    const plan = async (before: string | null) => ((await read(s, `?kind=all&workspace=${ws}&csv_part=1${before === null ? "" : `&before=${before}`}`)) as unknown as Json).csv_part as Json;
    const fileOf = async (part: Json) => {
      const r = await asAdmin(s, "GET", `/api/v1/admin/audit.csv?kind=all&workspace=${ws}&from=${part.from}&through=${part.through}`);
      expect(r.status).toBe(200);
      return { text: r.text, lines: r.text.split("\r\n").filter((l) => l !== ""), next: r.headers.get("x-next-cursor") };
    };
    const ns = (lines: string[]) => lines.slice(1).filter((l) => l.includes("signin")).map((l) => Number(/""n"":(\d+)/.exec(l)![1]));
    const p1 = await plan(null);
    expect(p1.more).toBe(true);
    // A row written between the plan and the download is newer than the part: not in it, so the part is the plan's.
    await add(3, ws, (k) => T0 + 100 + k);
    const f1 = await fileOf(p1);
    expect(f1.lines.length).toBe(1 + AUDIT_CSV_ROWS + 1);
    // The last line: one row of the header's ten columns, the words in the first cell naming the last entry's time and id.
    const through = decodeAuditCursor(p1.through as string)!;
    expect(f1.lines.at(-1)).toBe(`"This part ends with the entry of ${new Date(through.at).toISOString()} (${through.id}). The record has older entries: download the next part from the Admin page.",${Array(9).fill('""').join(",")}`);
    expect(f1.lines.at(-1)!.split('","').length).toBe(10);
    expect(f1.next).toBe(p1.through);
    const p2 = await plan(p1.through as string);
    expect([p2.more, p2.first_at]).toEqual([false, through.at - 1]);
    const f2 = await fileOf(p2);
    // The last part: no final line, no cursor.
    expect([f2.lines.at(-1)!.includes("This part ends"), f2.next]).toEqual([false, null]);
    // Every row of this workspace written before the export, once: none missing, none twice, none of the other workspace's.
    const got = [...ns(f1.lines), ...ns(f2.lines)];
    expect(new Set(got).size).toBe(got.length);
    expect(got.sort((a, b) => a - b)).toEqual([...Array.from({ length: n }, (_, k) => k), ...Array.from({ length: 7 }, (_, k) => n + 40 + k)]);
    // Part 2 is stable: downloaded again after more rows, the same file; a trim of its oldest rows only takes those away.
    await add(5, ws, (k) => T0 + 200 + k);
    expect((await fileOf(p2)).text).toBe(f2.text);
    await s.deps.db.run("DELETE FROM audit WHERE id IN (?, ?)", ["aud_" + "0".repeat(24), "aud_" + "1".padStart(24, "0")]);
    expect(ns((await fileOf(p2)).lines)).toEqual(ns(f2.lines).filter((k) => k > 1));
    // The admin actions filter: its own part, none of the sign-ins.
    const admin = ((await read(s, `?kind=admin&workspace=${ws}&csv_part=1`)) as unknown as Json).csv_part;
    expect(admin).toBeNull();
    // A part's two ends go together, without before, the newest first; anything else is refused as an unknown query.
    for (const q of [`from=${p1.from}`, `through=${p1.through}`, `from=${p1.through}&through=${p1.from}`, `from=${p1.from}&through=${p1.through}&before=${p1.through}`, "csv_part=1"]) {
      expect((await asAdmin(s, "GET", `/api/v1/admin/audit.csv?kind=all&workspace=${ws}&${q}`)).status, q).toBe(404);
    }
    expect((await asAdmin(s, "GET", `/api/v1/admin/audit?kind=all&csv_part=2`)).status).toBe(404);
    // The plain file (no part) still ends with the same kind of line when the cap cuts it short.
    const plain = await asAdmin(s, "GET", `/api/v1/admin/audit.csv?kind=all&workspace=${ws}`);
    expect(plain.text.split("\r\n").filter((l) => l !== "").at(-1)).toMatch(/^"This part ends with the entry of \d{4}-\d{2}-\d{2}T[0-9:.]+Z \(aud_[0-9a-f]{24}\)\. The record has older entries: download the next part from the Admin page\.",(?:"",){8}""$/);
  });

  it("F1: a planned part holds every row of its range, late rows too, never cut; its last line names its own last row; a trimmed end or range changes nothing else; past the bound, no file at all", SLOW, async () => {
    const s = await site();
    const ws = s.a.workspaceId;
    let made = 0;
    const add = async (count: number, workspace: string, at: (k: number) => number, salt = "") => {
      for (let i = 0; i < count; i += 500) {
        await s.deps.db.batch(
          Array.from({ length: Math.min(500, count - i) }, (_, k) => {
            const n = made++;
            // Ids not in time order, as real ones are random.
            const id = `aud_${salt}${((n * 2654435761) % 4294967296).toString(16).padStart(8, "0")}${n.toString(16).padStart(16 - salt.length, "0")}`;
            return { sql: "INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, 'signin', NULL, ?, NULL, ?)", params: [id, at(i + k), workspace, JSON.stringify({ n })] };
          }),
        );
      }
    };
    const n = AUDIT_CSV_ROWS + 20;
    await add(n, ws, (k) => T0 - 3 * n + 3 * k);
    const plan = async (workspace: string, before: string | null) => ((await read(s, `?kind=all&workspace=${workspace}&csv_part=1${before === null ? "" : `&before=${before}`}`)) as unknown as Json).csv_part as Json;
    const fileOf = async (workspace: string, part: Json) => {
      const r = await asAdmin(s, "GET", `/api/v1/admin/audit.csv?kind=all&workspace=${workspace}&from=${part.from}&through=${part.through}`);
      return { status: r.status, json: r.json, name: r.headers.get("content-disposition"), lines: r.text.split("\r\n").filter((l) => l !== ""), next: r.headers.get("x-next-cursor") };
    };
    const ns = (lines: string[]) => lines.filter((l) => l.includes("signin")).map((l) => Number(/""n"":(\d+)/.exec(l)![1]));
    const p1 = await plan(ws, null);
    const from = decodeAuditCursor(p1.from as string)!;
    const through = decodeAuditCursor(p1.through as string)!;
    expect(p1.more).toBe(true);
    // Late rows inside the planned range, with ids before and after their neighbours': all of them in the file, past the cap.
    await add(15, ws, (k) => through.at + 1 + 3 * k, "f");
    const f1 = await fileOf(ws, p1);
    expect(f1.status).toBe(200);
    expect(ns(f1.lines).length).toBe(AUDIT_CSV_ROWS + 15);
    // Its last line names its own last row, here the plan's oldest end.
    expect(f1.lines.at(-1)).toContain(`the entry of ${new Date(through.at).toISOString()} (${through.id})`);
    expect(f1.next).toBe(p1.through);
    const p2 = await plan(ws, p1.through as string);
    const f2 = await fileOf(ws, p2);
    const all = [...ns(f1.lines), ...ns(f2.lines)];
    expect(new Set(all).size).toBe(all.length);
    expect(all.length).toBe(n + 15);
    // Each part its own file name, from its newest end's time.
    expect(f1.name).toBe(`attachment; filename="audit-${ws}-all-${new Date(from.at).toISOString().replace(/[-:]/g, "").replace(/\.\d{3}Z$/, "Z")}.csv"`);
    expect(f2.name).not.toBe(f1.name);
    // The plan's oldest end trimmed meanwhile: the file names its real last row, and the next part still starts strictly older than that end.
    await s.deps.db.run("DELETE FROM audit WHERE id = ?", [through.id]);
    const trimmedEnd = await fileOf(ws, p1);
    expect(trimmedEnd.lines.at(-1)).not.toContain(through.id);
    expect(trimmedEnd.lines.at(-1)).toMatch(/^"This part ends with the entry of /);
    expect(trimmedEnd.next).toBe(p1.through);
    expect(ns(trimmedEnd.lines).length).toBe(AUDIT_CSV_ROWS + 14);
    expect((await plan(ws, p1.through as string)).from).toBe(p2.from);
    // A plan with nothing older, pushed over the cap by late rows: every row, and no last line.
    const other = s.b.workspaceId;
    await add(AUDIT_CSV_ROWS - 5, other, (k) => T0 - 3 * n + 3 * k);
    const q = await plan(other, null);
    expect(q.more).toBe(false);
    const qFrom = decodeAuditCursor(q.from as string)!;
    await add(30, other, (k) => qFrom.at - 1 - 2 * k, "e");
    const fq = await fileOf(other, q);
    expect([fq.status, ns(fq.lines).length, fq.lines.at(-1)!.includes("This part ends"), fq.next]).toEqual([200, AUDIT_CSV_ROWS + 25, false, null]);
    // Its whole range trimmed: the header alone, no last line.
    await s.deps.db.run("DELETE FROM audit WHERE workspace_id = ? AND event = 'signin'", [other]);
    const gone = await fileOf(other, q);
    expect([gone.status, gone.lines.length, gone.next]).toEqual([200, 1, null]);
    // Past the bound: an answer that says so, and no file.
    await add(AUDIT_PART_MAX - AUDIT_CSV_ROWS - 13, ws, (k) => through.at + 2 + (k % 3), "d");
    const big = await fileOf(ws, p1);
    expect([big.status, big.json.error]).toEqual([409, "audit_part_too_large"]);
    expect(big.name).toBeNull();
  });

  it("the filters' reads use migration 0050's indexes: one workspace's rows and the admin actions", SLOW, async () => {
    const s = await site();
    const planOf = async (ask: Parameters<typeof auditPageSql>[0]) => {
      const q = auditPageSql(ask);
      return (await s.deps.db.all<{ detail: string }>(`EXPLAIN QUERY PLAN ${q.sql}`, q.params)).map((r) => r.detail).join(" | ");
    };
    const ws = await planOf({ workspace: s.a.workspaceId, kind: "all", before: null, limit: 50 });
    expect(ws).toContain("audit_workspace_at");
    expect(ws).toContain("audit_subject_at");
    expect(ws).not.toMatch(/SCAN a\b(?! USING)/);
    const admin = await planOf({ workspace: null, kind: "admin", before: null, limit: 50 });
    expect(admin).toContain("audit_event_at");
    expect(admin).not.toMatch(/SCAN a\b(?! USING)/);
    console.log(`query plans (${typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers" ? "D1" : "SQLite"}):\n  workspace: ${ws}\n  admin: ${admin}`);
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

  it("the record's read says how long rows are kept as the trim's last run says: null only while no row was ever deleted and the trim said it was off; nothing promised before any run; its periods when it could delete; both null once rows were deleted and it is off; a trial or dry run says nothing", SLOW, async () => {
    const s = await site();
    // No run yet: with AUDIT_TRIM on the first run may delete, so nothing is promised (rework round 2, D3).
    expect(((await read(s, "")) as unknown as Json).keep).toEqual({ keep_days: null, admin_keep_days: null });
    let n = 0;
    const ran = async (summary: Json, outcome = "ok", by = "timer") => {
      n += 1;
      await s.deps.db.run("INSERT INTO job_history (job, started_at, ended_at, outcome, started_by, summary) VALUES ('audit-trim', ?, ?, ?, ?, ?)", [T0 + n, T0 + n, outcome, by, JSON.stringify(summary)]);
    };
    const keep = async () => ((await read(s, "?kind=all")) as unknown as Json).keep;
    // Off: both null, the first sentence only; the record never says none are deleted (rework round 3, F4).
    await ran({ off: 1, would_remove: 3 });
    expect(await keep()).toEqual({ keep_days: null, admin_keep_days: null });
    await ran({ removed: 2, would_remove: 0, off: 0, refused: 0, more: 0, keep_days: 365, admin_keep_days: 2555 });
    expect(await keep()).toEqual({ keep_days: 365, admin_keep_days: 2555 });
    // A trial run, and a dry run (counted, not off, no days), change nothing of what it says.
    await ran({ would_remove: 9 }, "trial", "trial");
    await ran({ removed: 0, would_remove: 9, off: 0, refused: 0, more: 0 }, "ok", "manual");
    expect(await keep()).toEqual({ keep_days: 365, admin_keep_days: 2555 });
    // Off or unusable after a run that deleted rows: never "none are deleted" (B1), only the first sentence.
    await ran({ bad_admin_setting: 1 });
    expect(await keep()).toEqual({ keep_days: null, admin_keep_days: null });
    await ran({ off: 1, would_remove: 3 });
    expect(await keep()).toEqual({ keep_days: null, admin_keep_days: null });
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

describe("rework round 1: the edits' rows and refusals", () => {
  it("B5: PATCH with the allowance the workspace has already writes nothing and no row, and answers changed false", SLOW, async () => {
    const s = await site();
    const path = `/api/v1/admin/workspaces/${s.b.workspaceId}`;
    const first = await asAdmin(s, "PATCH", path, { storage_allowance_bytes: 1_000_000 });
    expect([first.status, first.json.changed]).toEqual([200, true]);
    expect(await countOf(s.deps, "allowance_set")).toBe(1);
    const again = await asAdmin(s, "PATCH", path, { storage_allowance_bytes: 1_000_000 });
    expect([again.status, again.json.changed, again.json.storage_allowance_bytes]).toEqual([200, false, 1_000_000]);
    expect(await countOf(s.deps, "allowance_set")).toBe(1);
    // Null on a workspace with none set is unchanged too.
    expect((await asAdmin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: null })).json.changed).toBe(false);
    expect(await countOf(s.deps, "allowance_set")).toBe(1);
  });

  it("B9: an old name the rule refuses never blocks a rename; it is recorded with its hidden characters taken out, and before_cleaned says so", SLOW, async () => {
    const s = await site();
    const rows = async () => (await read(s, `?workspace=${s.a.workspaceId}`)).rows.filter((x) => x.event === "workspace_renamed").map((x) => JSON.parse(x.detail as string) as Json);
    // Stored by an older build: a bidi override inside, and a soft hyphen (hidden since this round).
    await s.deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["Har\u202ebor\u00ad Studio", s.a.workspaceId]);
    const r = await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "Harbor" });
    expect([r.status, r.json.workspace_name]).toEqual([200, "Harbor"]);
    expect(await rows()).toEqual([{ before: "Harbor Studio", before_cleaned: 1, after: "Harbor", actor: "mara" }]);
    // Nothing left once the hidden characters are out: recorded as null.
    await s.deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["\u200b\u200b", s.a.workspaceId]);
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "Quay" })).status).toBe(200);
    expect((await rows()).find((x) => x.after === "Quay")).toEqual({ before: null, before_cleaned: 1, after: "Quay", actor: "mara" });
    // A stored name that reads as part of a secret: withheld, and the detail says it was withheld, not cleaned (rework round 2, D6).
    await s.deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["Studio dps_0123abcd", s.a.workspaceId]);
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "Wharf" })).status).toBe(200);
    expect((await rows()).find((x) => x.after === "Wharf")).toEqual({ before: null, before_withheld: 1, after: "Wharf", actor: "mara" });
    // Both: hidden characters taken out, and what is left reads as part of a secret.
    await s.deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["dps_\u200b0123abcd", s.a.workspaceId]);
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "Dock" })).status).toBe(200);
    expect((await rows()).find((x) => x.after === "Dock")).toEqual({ before: null, before_cleaned: 1, before_withheld: 1, after: "Dock", actor: "mara" });
    // Only trimmed of spaces: no cleaning, shortened says so (rework round 3, F7).
    await s.deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["  Harbour  ", s.a.workspaceId]);
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "Moor" })).status).toBe(200);
    expect((await rows()).find((x) => x.after === "Moor")).toEqual({ before: "Harbour", before_shortened: 1, after: "Moor", actor: "mara" });
    // Longer than a name can be: cut, shortened, not cleaned.
    await s.deps.db.run("UPDATE workspace SET name = ? WHERE id = ?", ["y".repeat(90), s.a.workspaceId]);
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "Berth" })).status).toBe(200);
    expect((await rows()).find((x) => x.after === "Berth")).toEqual({ before: "y".repeat(80), before_shortened: 1, after: "Berth", actor: "mara" });
    await s.deps.db.run("UPDATE workspace SET name = 'Quay' WHERE id = ?", [s.a.workspaceId]);
    // A name the rule takes is recorded as it is, with no mark.
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "Pier" })).status).toBe(200);
    expect((await rows()).find((x) => x.after === "Pier")).toEqual({ before: "Quay", after: "Pier", actor: "mara" });
  });

  it("B10: the name rule refuses the Arabic letter mark, the word joiner and invisible operators, the soft hyphen and a lone surrogate, and takes the variation selectors of ordinary emoji (D5); the audit's after is what is stored", SLOW, async () => {
    const s = await site();
    const path = `/api/v1/admin/workspaces/${s.a.workspaceId}/name`;
    for (const c of ["\u061c", "\u2060", "\u2061", "\u2062", "\u2063", "\u2064", "\u00ad", "\ud800", "\udc00", "\u034f", "\u115f", "\u1160", "\u3164", "\uffa0", "\u180e", "\udb40\udc00", "\udb40\udc41", "\udb40\udc7f"]) {
      const r = await asAdmin(s, "PUT", path, { name: `Har${c}bor` });
      expect([r.status, r.json.error], c.codePointAt(0)!.toString(16)).toEqual([400, "bad_workspace_name"]);
    }
    // A body with the escape for a lone surrogate, as a client would send it: refused, nothing stored, no row.
    const h = (await sessionOf(s.deps, s.admin.userId)).headers;
    const raw = await send(s.deps, "PUT", path, { headers: { ...h, "content-type": "application/json" }, body: '{"name": "Har\\ud800bor"}' });
    expect([raw.status, raw.json.error]).toEqual([400, "bad_workspace_name"]);
    expect(await countOf(s.deps, "workspace_renamed")).toBe(0);
    // The variation selectors are text again (rework round 2, D5): names with ordinary emoji, as before this branch.
    for (const name of ["Caf\u00e9 \u2764\ufe0f", "Sun \u2600\ufe0f", "Brand\u2122\ufe0f", "Ideograph \u845b\udb40\udd00"]) {
      const r = await asAdmin(s, "PUT", path, { name });
      expect([r.status, r.json.workspace_name], name).toEqual([200, name]);
    }
    // A real character outside the first plane (a pair of surrogates) is text, and recorded as stored.
    const ok = await asAdmin(s, "PUT", path, { name: "Harbor \ud83d\udea2" });
    expect(ok.status).toBe(200);
    const stored = (await s.deps.db.first<{ name: string }>("SELECT name FROM workspace WHERE id = ?", [s.a.workspaceId]))!.name;
    // Every rename's row holds what was stored, character for character (rows of one millisecond come in the order of their ids).
    const afters = (await read(s, `?workspace=${s.a.workspaceId}`)).rows.filter((x) => x.event === "workspace_renamed").map((x) => JSON.parse(x.detail as string).after);
    expect(stored).toBe("Harbor \ud83d\udea2");
    expect(afters.sort()).toEqual(["Brand\u2122\ufe0f", "Caf\u00e9 \u2764\ufe0f", stored, "Ideograph \u845b\udb40\udd00", "Sun \u2600\ufe0f"].sort());
  });

  it("D8: the sweeps' rows about an account, written under no account, are the server's in the viewer, the CSV file and the command's lines", SLOW, async () => {
    const s = await site();
    const events = ["billing_warning_sent", "billing_removal_step", "billing_removal_finished", "billing_removal_stopped", "storage_mail_sent"] as const;
    const details: Record<(typeof events)[number], Record<string, string | number>> = {
      billing_warning_sent: { stage: 30, kind: "trial" },
      billing_removal_step: { left: 3 },
      billing_removal_finished: { files: 2, kept: "account" },
      billing_removal_stopped: { reason: "not_due" },
      storage_mail_sent: { stage: 90 },
    };
    for (const event of events) await s.deps.db.batch([auditStatement(s.deps, { event, workspaceId: s.b.workspaceId, subject: s.b.userId, detail: details[event] })]);
    const page = (await read(s, `?kind=all&workspace=${s.b.workspaceId}`)).rows.filter((r) => (events as readonly string[]).includes(r.event as string));
    expect(page).toHaveLength(events.length);
    for (const r of page) expect(r.who, r.event as string).toEqual({ kind: "server", username: null, admin: false });
    const csv = (await asAdmin(s, "GET", `/api/v1/admin/audit.csv?kind=all&workspace=${s.b.workspaceId}`)).text.split("\r\n");
    for (const event of events) expect(csv.find((l) => l.includes(`"${event}"`)), event).toMatch(new RegExp(`^"[^"]+","${event}","no","server","","no",`));
    const views = (await auditPage(s.deps, { workspace: s.b.workspaceId, kind: "all", before: null, limit: 50 })).rows.filter((r) => (events as readonly string[]).includes(r.event));
    for (const v of views) expect(terminalLine(v), v.event).toContain("  by=server");
  });

  it("F2: no row is ever shown as done by nobody: every event the source writes, recorded under no account and no admin, is the server's; a mail the server could not send names its account as the subject", SLOW, async () => {
    const s = await site();
    // Every event name a call of auditStatement in src/ writes, read from the source itself.
    const files = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const events = new Set<string>();
    for (const text of Object.values(files)) {
      if (!text.includes("auditStatement(")) continue;
      for (const m of text.matchAll(/\bevent: "([a-z_]+)"/g)) if ((ADMIN_EVENTS as readonly string[]).includes(m[1]!) || AUDIT_EVENTS.includes(m[1]! as never)) events.add(m[1]!);
    }
    expect(events.size).toBeGreaterThan(40);
    let i = 0;
    for (const event of events) {
      i += 1;
      await s.deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, ?, NULL, ?, NULL, NULL)", [`aud_${i.toString(16).padStart(24, "0")}`, T0 + i, event, s.b.workspaceId]);
    }
    const rows = (await auditPage(s.deps, { workspace: s.b.workspaceId, kind: "all", before: null, limit: 1000 })).rows;
    const nobody = rows.filter((r) => r.who.kind !== "server").map((r) => `${r.event}: ${r.who.kind}`);
    expect(nobody).toEqual([]);
    for (const r of rows) expect(terminalLine(r), r.event).toContain("  by=server");
    const csv = (await asAdmin(s, "GET", `/api/v1/admin/audit.csv?kind=all&workspace=${s.b.workspaceId}`)).text.split("\r\n").slice(1).filter((l) => l !== "");
    for (const line of csv) expect(line.split('","')[3], line).toBe("server");
    // The two mail rows under the account the mail was for: the server acted, the account is what they are about.
    await s.deps.db.run("DELETE FROM audit WHERE workspace_id = ?", [s.b.workspaceId]);
    for (const [k, event] of ["mail_not_sent", "deletion_notice_not_sent"].entries()) {
      await s.deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, ?, ?, ?, NULL, NULL)", [`aud_${(9000 + k).toString(16).padStart(24, "0")}`, T0 + 9000 + k, event, s.b.userId, s.b.workspaceId]);
    }
    for (const r of (await auditPage(s.deps, { workspace: s.b.workspaceId, kind: "all", before: null, limit: 10 })).rows) {
      expect([r.event, r.who.kind, r.subject], r.event).toEqual([r.event, "server", s.b.userId]);
    }
  });

  it("B8: the codes say what is true: the rename's own code, the plan's until of another type is the body's shape", SLOW, async () => {
    const s = await site();
    const long = await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/name`, { name: "x".repeat(81) });
    expect([long.status, long.json.error]).toEqual([400, "bad_workspace_name"]);
    for (const until of [5, true, {}, []]) {
      const r = await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.b.workspaceId}/plan`, { plan: "essentials", until });
      expect([r.status, r.json.error], JSON.stringify(until)).toEqual([400, "bad_request"]);
    }
    const day = await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.b.workspaceId}/plan`, { plan: "essentials", until: "2020-01-01" });
    expect([day.status, day.json.error]).toEqual([400, "bad_until"]);
    // A token's name keeps its own code and meaning.
    expect((await send(s.deps, "POST", "/api/v1/tokens", { token: s.a.token, headers: { "content-type": "application/json" }, body: JSON.stringify({ name: "" }) })).json.error).not.toBe("bad_workspace_name");
  });
});
