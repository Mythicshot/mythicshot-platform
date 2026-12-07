// One workspace's edits on the Admin page (src/admin-edit.ts), on both targets: who may call them
// (the admin's session alone; everything else the one 404, as every admin route), that each change
// writes exactly one audit row in its own batch, with the admin's username and the value before and
// after, and none when it fails or changes nothing; the rules of each field; the two mails; that a
// renamed workspace or username breaks nothing a connected computer reads and is never on a public
// page or a public answer; and that a name can never break the record's format. The server command is
// test/node-plan-command.test.ts.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { auditStatement } from "../src/audit.ts";
import { DAY, TRIAL_MS } from "../src/billing-rules.ts";
import type { Deps } from "../src/ports.ts";
import { ORIGIN, send, uploadTour, fixtures, type Call, type Json } from "./bundle.ts";
import { sessionOf, withBilling } from "./fake-stripe.ts";
import { world, type World } from "./isolation-world.ts";

afterEach(() => vi.restoreAllMocks());

const SLOW = { timeout: 300_000 };
const T0 = Date.UTC(2027, 0, 10, 12);
const REFUSED = '{"error":"not_found"}';

type Site = Awaited<ReturnType<typeof site>>;

/** A site with billing (or without), an admin `mara` and two accounts, `rook` and `wren`, made at T0, and a clock that moves when told. */
async function site(opts: { billing?: boolean; mail?: boolean } = {}) {
  const ctx = await makeDeps({}, { mail: opts.mail ?? true });
  let now = T0;
  ctx.deps.now = () => now;
  if (opts.billing !== false) withBilling(ctx.deps);
  else ctx.deps.config = { ...ctx.deps.config, siteHost: "tours.example.com" };
  const admin = await seedAccount(ctx.deps, { admin: true, username: "mara" });
  const a = await seedAccount(ctx.deps, { username: "rook" });
  const b = await seedAccount(ctx.deps, { username: "wren" });
  const sa = await sessionOf(ctx.deps, admin.userId);
  return { ...ctx, admin, a, b, sa, now: () => now, at: (ms: number) => (now = ms) };
}

const put = async (s: Site, path: string, body: unknown) => send(s.deps, "PUT", path, { headers: { ...(await sessionOf(s.deps, s.admin.userId)).headers, "content-type": "application/json" }, body: typeof body === "string" ? body : JSON.stringify(body) });
const ws = (id: string, rest: string) => `/api/v1/admin/workspaces/${id}${rest}`;
const user = (id: string) => `/api/v1/admin/accounts/${id}/username`;
const rowsOf = (deps: Deps, event: string) => deps.db.all<Json>("SELECT event, user_id, workspace_id, subject, detail FROM audit WHERE event = ? ORDER BY at, id", [event]);
const detailOf = (r: Json) => JSON.parse(r.detail as string) as Json;

describe("who may edit a workspace", () => {
  it("every route answers anyone but the admin's session, and an unknown or malformed id, the one 404, and changes nothing", SLOW, async () => {
    const s = await site();
    const member = await sessionOf(s.deps, s.a.userId);
    const requests: [string, string, unknown][] = [
      ["GET", ws(s.b.workspaceId, ""), undefined],
      ["PUT", ws(s.b.workspaceId, "/name"), { name: "Taken over" }],
      ["PUT", user(s.b.userId), { username: "taken-over", allow_reserved: false }],
      ["PUT", ws(s.b.workspaceId, "/plan"), { plan: "essentials", until: null }],
      ["PUT", ws(s.b.workspaceId, "/trial-end"), { ends: "2027-03-01" }],
    ];
    const before = await s.deps.db.all("SELECT * FROM workspace ORDER BY id");
    for (const [method, path, body] of requests) {
      const json = body === undefined ? undefined : JSON.stringify(body);
      const asked: Call[] = [
        await send(s.deps, method, path, { headers: member.headers, body: json }),
        await send(s.deps, method, path, { token: s.admin.token, body: json, headers: { "content-type": "application/json" } }),
        await send(s.deps, method, path, { body: json }),
        await send(s.deps, method, path, { headers: { ...s.sa.headers, "x-csrf-token": "x" }, body: json }),
        await send(s.deps, method, path, { headers: { ...s.sa.headers, origin: "https://evil.example.com" }, body: json }),
        await send(s.deps, method, path.replace(s.b.workspaceId, "ws_" + "0".repeat(24)).replace(s.b.userId, "usr_" + "0".repeat(24)), { headers: s.sa.headers, body: json }),
        await send(s.deps, method, path.replace(s.b.workspaceId, "ws_nope").replace(s.b.userId, "usr_nope"), { headers: s.sa.headers, body: json }),
      ];
      for (const c of asked.slice(0, method === "GET" ? 3 : 7)) expect([c.status, c.text, c.headers.get("cache-control")], `${method} ${path}`).toEqual([404, REFUSED, "no-store"]);
    }
    expect(await s.deps.db.all("SELECT * FROM workspace ORDER BY id")).toEqual(before);
    for (const e of ["plan_granted", "trial_end_set", "workspace_renamed", "username_changed"]) expect(await rowsOf(s.deps, e), e).toEqual([]);
  });

  it("on a site without billing the plan and the trial end do not exist, and the name and username do", SLOW, async () => {
    const s = await site({ billing: false });
    expect((await put(s, ws(s.a.workspaceId, "/plan"), { plan: "essentials", until: null })).status).toBe(404);
    expect((await put(s, ws(s.a.workspaceId, "/trial-end"), { ends: "2027-03-01" })).status).toBe(404);
    expect((await put(s, ws(s.a.workspaceId, "/name"), { name: "Harbor" })).status).toBe(200);
    expect((await put(s, user(s.a.userId), { username: "rook-two", allow_reserved: false })).status).toBe(200);
    const view = await send(s.deps, "GET", ws(s.a.workspaceId, ""), { headers: s.sa.headers });
    expect("plan" in view.json).toBe(false);
    const list = await send(s.deps, "GET", "/api/v1/admin/accounts", { headers: s.sa.headers });
    expect(list.json.accounts.every((a: Json) => !("plan" in a))).toBe(true);
  });
});

describe("the plan", () => {
  it("given, changed and taken back: one plan_granted row each, in the batch of the change, with the admin, both values and the moment; nothing for no change", SLOW, async () => {
    const s = await site();
    const path = ws(s.a.workspaceId, "/plan");
    expect((await put(s, path, { plan: "essentials", until: null })).json.plan).toMatchObject({ state: "granted", granted: { plan: "essentials", until: null, at: T0, active: true } });
    expect((await put(s, path, { plan: "essentials", until: null })).json.changed).toBe(false);
    s.at(T0 + DAY);
    expect((await put(s, path, { plan: "personal", until: "2027-06-30" })).json.plan.granted).toMatchObject({ plan: "personal", until: Date.UTC(2027, 6, 1), at: T0 });
    s.at(T0 + 2 * DAY);
    expect((await put(s, path, { plan: null, until: null })).json.plan).toMatchObject({ state: "trial", granted: { until: T0 + 2 * DAY, active: false } });
    expect((await put(s, path, { plan: null, until: null })).json.changed).toBe(false);
    const rows = await rowsOf(s.deps, "plan_granted");
    expect(rows.map((r) => [r.user_id, r.workspace_id, r.subject])).toEqual(Array(3).fill([s.admin.userId, s.a.workspaceId, s.a.workspaceId]));
    expect(rows.map(detailOf)).toEqual([
      { plan: "essentials", plan_was: "none", until: null, until_was: null, actor: "mara" },
      { plan: "personal", plan_was: "essentials", until: Date.UTC(2027, 6, 1), until_was: null, actor: "mara" },
      { plan: "none", plan_was: "personal", until: T0 + 2 * DAY, until_was: Date.UTC(2027, 6, 1), actor: "mara" },
    ]);
    // It wrote the three granted_* columns only: no Stripe, price or allowance column.
    const row = await s.deps.db.first<Json>("SELECT stripe_customer_id, stripe_subscription_id, subscription_status, storage_allowance_bytes, subscription_price_id FROM workspace WHERE id = ?", [s.a.workspaceId]);
    expect(Object.values(row!).every((v) => v === null)).toBe(true);
  });

  it("refuses the admin's own workspace, a removal under way and a payment being confirmed, with nothing written; a live subscription is never touched", SLOW, async () => {
    const s = await site();
    expect((await put(s, ws(s.admin.workspaceId, "/plan"), { plan: "essentials", until: null })).json.error).toBe("has_everything");
    await s.deps.db.run("UPDATE workspace SET checkout_session_id = 'cs_test_open', checkout_created_at = ? WHERE id = ?", [T0, s.a.workspaceId]);
    await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, plan) VALUES ('cs_test_open', ?, ?, ?, 'monthly')", [s.a.workspaceId, T0, T0 + DAY]);
    const pending = await put(s, ws(s.a.workspaceId, "/plan"), { plan: "essentials", until: null });
    expect([pending.status, pending.json]).toEqual([409, { error: "payment_pending", detail: "A payment is being confirmed for this workspace. Try again in a few minutes." }]);
    await s.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [s.b.userId]);
    await s.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, ?)", [s.b.userId, s.b.workspaceId, s.admin.userId, T0]);
    const removing = await put(s, ws(s.b.workspaceId, "/plan"), { plan: "essentials", until: null });
    expect([removing.status, removing.json]).toEqual([409, { error: "removal_in_progress", detail: "Finish or undo the removal first." }]);
    expect(await rowsOf(s.deps, "plan_granted")).toEqual([]);
    // A live subscription: the grant is taken and waits; the subscription's columns are as they were.
    const c = await seedAccount(s.deps, { username: "lark" });
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_L', stripe_subscription_id = 'sub_L', subscription_status = 'active', subscription_period_end = ?, subscription_plan = 'monthly' WHERE id = ?", [T0 + 30 * DAY, c.workspaceId]);
    const paying = await put(s, ws(c.workspaceId, "/plan"), { plan: "essentials", until: "2027-12-31" });
    expect(paying.json.plan).toMatchObject({ state: "subscribed", granted: { active: true } });
    expect(await s.deps.db.first("SELECT stripe_subscription_id, subscription_status FROM workspace WHERE id = ?", [c.workspaceId])).toEqual({ stripe_subscription_id: "sub_L", subscription_status: "active" });
  });

  it("the end date: from tomorrow up to 5 years ahead, a real day, and nothing else", SLOW, async () => {
    const s = await site();
    const path = ws(s.a.workspaceId, "/plan");
    for (const until of ["2027-01-10", "2032-01-11", "2027-02-30", "27-01-12", "tomorrow"]) expect((await put(s, path, { plan: "essentials", until })).json.error, until).toBe("bad_until");
    for (const body of [{ plan: "essentials" }, { plan: null, until: "2027-03-01" }, { plan: "teams", until: null }, { plan: "essentials", until: null, note: "x" }]) expect((await put(s, path, body)).json.error, JSON.stringify(body)).toBe("bad_request");
    expect((await put(s, path, { plan: "essentials", until: "2027-01-11" })).status).toBe(200);
    expect((await put(s, path, { plan: "essentials", until: "2032-01-10" })).status).toBe(200);
  });
});

describe("the trial's end", () => {
  it("only on the trial clock, from 7 days to a year ahead; a trial that was over runs again; a returning address is said; old warnings name another day", SLOW, async () => {
    const s = await site();
    const path = ws(s.a.workspaceId, "/trial-end");
    for (const ends of ["2027-01-16", "2028-01-11"]) expect((await put(s, path, { ends })).json.error, ends).toBe("bad_ends");
    s.at(T0 + TRIAL_MS + 5 * DAY);
    const over = await put(s, path, { ends: "2027-05-31" });
    expect(over.json).toEqual({ workspace_id: s.a.workspaceId, trial_ends_at: Date.UTC(2027, 5, 1) - 1, returning: false, changed: true });
    const state = await send(s.deps, "GET", "/api/v1/billing", { headers: (await sessionOf(s.deps, s.a.userId)).headers });
    expect(state.json).toMatchObject({ state: "trial", trial_ends_at: Date.UTC(2027, 5, 1) - 1, removed_at: Date.UTC(2027, 5, 1) });
    expect((await rowsOf(s.deps, "trial_end_set")).map(detailOf)).toEqual([{ ends: Date.UTC(2027, 5, 1) - 1, ends_was: T0 + TRIAL_MS, returning: 0, actor: "mara" }]);
    // A workspace that had a trial before (its end the moment it was made).
    await s.deps.db.run("UPDATE workspace SET trial_ends_at = created_at WHERE id = ?", [s.b.workspaceId]);
    expect((await put(s, ws(s.b.workspaceId, "/trial-end"), { ends: "2027-05-31" })).json.returning).toBe(true);
    expect(detailOf((await rowsOf(s.deps, "trial_end_set")).find((r) => r.workspace_id === s.b.workspaceId)!).returning).toBe(1);
    // Not on the trial: a free plan, a subscription, the admin's.
    await put(s, ws(s.a.workspaceId, "/plan"), { plan: "essentials", until: null });
    expect((await put(s, path, { ends: "2027-06-30" })).json.error).toBe("not_on_trial");
    expect((await put(s, ws(s.admin.workspaceId, "/trial-end"), { ends: "2027-06-30" })).json.error).toBe("not_on_trial");
  });
});

describe("the workspace's name", () => {
  it("1 to 80 characters, trimmed, nothing hidden; one row with both names; a mail to the holder; never with mail off or to a disabled account", SLOW, async () => {
    const s = await site();
    const path = ws(s.a.workspaceId, "/name");
    for (const name of ["", "   ", "x".repeat(81), "Tab\there", "Hidden​space", "Line break"]) expect((await put(s, path, { name })).json.error, JSON.stringify(name)).toBe("bad_workspace_name");
    expect((await put(s, path, { name: "  Harbor \"Studio\" <b>=1+1</b>  " })).json).toEqual({ workspace_id: s.a.workspaceId, workspace_name: 'Harbor "Studio" <b>=1+1</b>', changed: true });
    await s.settle();
    expect(s.mail.sent.map((m) => [m.to, m.subject, m.text])).toEqual([[s.a.email, "Your Mythicshot workspace was renamed", "Your workspace was renamed from \"Account\" to \"Harbor 'Studio' <b>=1+1</b>\" by the site's admin. Your links did not change.\n"]]);
    const rows = await rowsOf(s.deps, "workspace_renamed");
    expect(rows.map(detailOf)).toEqual([{ before: "Account", after: 'Harbor "Studio" <b>=1+1</b>', actor: "mara" }]);
    // The record stays one JSON object per row, however the name is written.
    expect(() => JSON.parse(rows[0]!.detail as string)).not.toThrow();
    // A disabled account gets no mail; nor does anyone with mail off.
    await s.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [s.b.userId]);
    expect((await put(s, ws(s.b.workspaceId, "/name"), { name: "Quiet" })).status).toBe(200);
    await s.settle();
    expect(s.mail.sent.length).toBe(1);
    // The same name changes nothing and writes nothing.
    expect((await put(s, path, { name: 'Harbor "Studio" <b>=1+1</b>' })).json.changed).toBe(false);
    expect((await rowsOf(s.deps, "workspace_renamed")).length).toBe(2);
  });

  it("sends no mail on a site with mail off, and still renames and records it", SLOW, async () => {
    // One site per test: on the Workers runtime a test's database is its own.
    const off = await site({ mail: false });
    expect((await put(off, ws(off.a.workspaceId, "/name"), { name: "Quiet too" })).status).toBe(200);
    await off.settle();
    expect(off.mail.sent).toEqual([]);
    expect((await rowsOf(off.deps, "workspace_renamed")).length).toBe(1);
  });

  it("a failed change writes no row and a row never exists without its change", SLOW, async () => {
    const s = await site();
    const real = s.deps.db.batch.bind(s.deps.db);
    // The write fails inside its batch: neither the name nor the row is kept.
    vi.spyOn(s.deps.db, "batch").mockImplementationOnce(async (stmts) => real([...stmts, { sql: "SELECT no_such_column FROM workspace", params: [] }]));
    // The request fails (the harness lets the error through, as the server answers 500).
    await expect(put(s, ws(s.a.workspaceId, "/name"), { name: "Never" })).rejects.toThrow(/no such column/);
    expect((await s.deps.db.first<{ name: string }>("SELECT name FROM workspace WHERE id = ?", [s.a.workspaceId]))!.name).toBe("Account");
    expect(await rowsOf(s.deps, "workspace_renamed")).toEqual([]);
  });
});

describe("the username", () => {
  it("the shape and the hyphen-blind uniqueness always; the reserved rule only unless allowed for this one change; one row; a mail", SLOW, async () => {
    const s = await site();
    const path = user(s.a.userId);
    for (const username of ["ab", "Rook Two", "rook--two", "-rook", "rook_two", "röok"]) expect((await put(s, path, { username, allow_reserved: true })).json.error, username).toBe("bad_username");
    for (const username of ["admin", "ad-min", "my-mythicshot", "mythicshotfan"]) expect((await put(s, path, { username, allow_reserved: false })).json.error, username).toBe("reserved_username");
    expect((await put(s, path, { username: "w-ren", allow_reserved: true })).json.error).toBe("username_taken");
    expect((await put(s, path, { username: "Rook-Two", allow_reserved: false })).json).toEqual({ account_id: s.a.userId, username: "rook-two", reserved: false, changed: true });
    s.at(T0 + 60_000);
    expect((await put(s, user(s.b.userId), { username: "support", allow_reserved: true })).json).toMatchObject({ username: "support", reserved: true });
    expect((await rowsOf(s.deps, "username_changed")).map(detailOf)).toEqual([
      { before: "rook", after: "rook-two", reserved_allowed: 0, actor: "mara" },
      { before: "wren", after: "support", reserved_allowed: 1, actor: "mara" },
    ]);
    await s.settle();
    expect(s.mail.sent.map((m) => [m.to, m.subject])).toEqual([[s.a.email, "Your Mythicshot username was changed"], [s.b.email, "Your Mythicshot username was changed"]]);
    expect(s.mail.sent[0]!.text).toBe('The username of your Mythicshot account was changed from "rook" to "rook-two" by the site\'s admin. You still sign in with this email address, and your links did not change.\n');
    // The database's own guards hold too: a name another account takes meanwhile is refused, not stored twice.
    await s.deps.db.run("UPDATE user SET username = 'lark' WHERE id = ?", [s.admin.userId]);
    expect((await put(s, path, { username: "la-rk", allow_reserved: false })).json.error).toBe("username_taken");
  });

  it("a connected computer keeps working after both changes, and /api/v1/me answers the new names", SLOW, async () => {
    const s = await site();
    await put(s, ws(s.a.workspaceId, "/name"), { name: "Harbor Studio" });
    await put(s, user(s.a.userId), { username: "rook-two", allow_reserved: false });
    const me = await send(s.deps, "GET", "/api/v1/me", { token: s.a.token });
    expect(me.status).toBe(200);
    expect(me.json).toMatchObject({ workspace: "Harbor Studio", workspace_id: s.a.workspaceId, account_id: s.a.userId });
    expect((await uploadTour(s.deps, s.a.token, fixtures.v2 as Json)).tour_id).toMatch(/^tour_/);
  });
});

describe("the name is never public", () => {
  it("a workspace's name is on no public page and in no public answer", SLOW, async () => {
    const ctx = await makeDeps();
    const w: World = await world(ctx.deps, { draftKeys: ctx.draftKeys, publicKeys: ctx.publicKeys });
    const NAME = "Quokka Harbour 1729";
    const renamed = await send(w.deps, "PUT", ws(w.b.workspaceId, "/name"), { headers: { cookie: w.a.session.cookie, "x-csrf-token": w.a.session.csrf, origin: ORIGIN, "sec-fetch-site": "same-origin", "content-type": "application/json" }, body: JSON.stringify({ name: NAME }) });
    expect(renamed.status).toBe(200);
    const ids = w.b.ids;
    const paths = [
      `/t/${ids.published.slug}`,
      `/t/${ids.restricted.slug}`,
      `/t/${ids.switching.slug}`,
      `/p/${ids.published.publicName}`,
      `/i/${ids.media.imageLink}`,
      `/i/${ids.media.clipLink}`,
      `/i/${ids.media.restrictedLink}`,
      `/brand/logo/${ids.brandLogo}`,
      `/s/logo/${ids.brandLogo}`,
      "/healthz",
      "/api/v1/openapi.json",
    ];
    for (const path of paths) {
      const r = await send(w.deps, "GET", path);
      expect(new TextDecoder().decode(r.bytes), path).not.toContain(NAME);
      expect(new TextDecoder().decode(r.bytes), path).not.toContain("Quokka");
    }
  });
});

describe("the record's format", () => {
  it("takes a name only for the two name events and only of its rule; refuses it anywhere else, and a secret's shape", () => {
    const deps = { now: () => T0 } as Deps;
    const ok = (event: string, detail: Json) => () => auditStatement(deps, { event: event as "workspace_renamed", detail });
    expect(ok("workspace_renamed", { before: "A", after: 'B "c" =1', actor: "mara" })).not.toThrow();
    expect(ok("username_changed", { before: null, after: "rook-two", reserved_allowed: 0, actor: null })).not.toThrow();
    for (const [event, detail] of [
      ["workspace_renamed", { before: "A", after: "x".repeat(81) }],
      ["workspace_renamed", { before: "A", after: "Line\nbreak" }],
      ["workspace_renamed", { before: "A", after: " padded " }],
      ["workspace_renamed", { before: "A", after: "dp_0123456789abcdef" }],
      ["workspace_renamed", { before: "A", after: "B", note: "free text" }],
      ["username_changed", { before: "rook", after: "Rook" }],
      ["allowance_set", { old_bytes: null, new_bytes: 1, actor: "Mara" }],
      ["signin", { actor: "ma-ra" }],
      ["account_deleted", { username: "Ro ok" }],
      ["account_deleted", { username: "dp_0123456789abcdef" }],
      ["signin", { username: "ro-ok" }],
      ["plan_granted", { plan: "Essentials, free" }],
    ] as [string, Json][]) expect(ok(event, detail), `${event} ${JSON.stringify(detail)}`).toThrow("audit: a value that must not be recorded");
  });
});
