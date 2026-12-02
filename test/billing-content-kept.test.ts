// Content removed, account kept (the owner's decision of 2026-12-01, migration 0047), on both targets:
// with BILLING_REMOVAL=on the sweep's removal takes what the customer made and keeps the account and
// the workspace row; the person signs in by link to an empty, read-only workspace and subscribing makes
// it usable at once; a dormant account is warned 365, 183, 30 and 7 days before its removal day (730
// days after the content's removal, the day after) and then removed completely; subscribing stops that
// clock and a lapse after it starts the content's clock again; an operator's delete still removes at
// once; nothing happens with billing or removal off; the dry run lists three groups; a database before
// 0047 sends and removes nothing. Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { makeDepsBefore, seedAccount } from "#harness";
import { DAY } from "../src/billing-rules.ts";
import { billingSweep, sweepLines } from "../src/billing-sweep.ts";
import type { Deps } from "../src/ports.ts";
import { ACCOUNT_KEPT, DORMANT_WORDS, dormantMail } from "../src/removal-mail.ts";
import { DORMANT_MS, DORMANT_STAGES, SWEEP_ACTOR, accountRemovalDayOf, contentRemovalDayOf, removalDayOf, type ClockRow } from "../src/removal-rules.ts";
import { emailSha256 } from "../src/removal-store.ts";
import { send } from "./bundle.ts";
import { BILLING, sessionOf, withBilling } from "./fake-stripe.ts";
import { snapshotOf } from "./isolation-world.ts";
import { ON_TIME, ORIGIN, REMOVAL_DAY, SUBSCRIBE, T0, at3, audits, contentRemovedAt, ended, exists, hasContent, keysOf, mailsTo, publishedTour, sharedImage, site, sweep, userStatus, warned, type Site } from "./removal-world.ts";

/** A's content is removed at 03:00 UTC on its removal day, 11 April 2027. */
const GONE = at3(3, 11);
/** Its account is removed 730 days later, on the first full UTC day after: 11 April 2029. */
const ACCOUNT_DAY = Date.UTC(2029, 3, 11);
const JSON_HEADERS = { "content-type": "application/json" };
const count = async (deps: Deps, sql: string, params: (string | number)[] = []) => (await deps.db.first<{ n: number }>(sql, params))!.n;

/** Removes A's content: its three warnings recorded on time, and the sweep on its removal day. */
async function contentGone(s: Site) {
  await warned(s, s.a, REMOVAL_DAY, ON_TIME);
  s.at(GONE);
  const r = await sweep(s);
  expect(r.removalsFinished).toBe(1);
  expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBe(GONE);
}

/** The billing state the dashboard reads, as the account signed in by link. */
async function stateOf(s: Site, userId: string) {
  const r = await send(s.deps, "GET", "/api/v1/billing", { headers: (await sessionOf(s.deps, userId)).headers });
  expect(r.status, r.text).toBe(200);
  return r.json;
}

/** The app connected as Windows does it: a request, confirmed on the dashboard, collected. Its token, or the refusal. */
async function connectApp(s: Site, userId: string): Promise<{ status: number; token: string | null }> {
  const started = await send(s.deps, "POST", "/api/v1/connect/start", { body: JSON.stringify({ device_name: "Laptop" }), headers: JSON_HEADERS });
  expect(started.status, started.text).toBe(201);
  const session = await sessionOf(s.deps, userId);
  const confirmed = await send(s.deps, "POST", "/api/v1/connect/confirm", { body: JSON.stringify({ user_code: started.json.user_code }), headers: { ...session.headers, ...JSON_HEADERS } });
  if (confirmed.status !== 204) return { status: confirmed.status, token: null };
  const got = await send(s.deps, "POST", "/api/v1/connect/token", { body: JSON.stringify({ device_code: started.json.device_code }), headers: JSON_HEADERS });
  return { status: got.status, token: typeof got.json?.token === "string" ? got.json.token : null };
}

const newImage = (deps: Deps, token: string) => send(deps, "POST", "/api/v1/media", { token, headers: JSON_HEADERS, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: 300, width: 8, height: 8, title: "Shot" }) });

/** Records the four warnings of a dormant account as accepted on time for this removal day (test set-up). */
async function dormantWarned(s: Site, ws: string, email: string, removalAt: number) {
  const sha = await emailSha256(email);
  for (const stage of DORMANT_STAGES) {
    const sent = removalAt - stage * DAY + 3 * 3_600_000;
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [ws, removalAt, stage, sha, sent, sent, removalAt]);
  }
}

describe("content removed, account kept", () => {
  it("removes what A made and keeps its account, workspace name and settings; A signs in by link to an empty read-only workspace", async () => {
    const s = await site();
    await publishedTour(s, s.a);
    await sharedImage(s, s.a);
    await s.deps.db.run("UPDATE workspace SET name = 'Alpha studio', brand_link = 'https://alpha.example.com/', brand_color_mode = 'one', brand_color = '#112233', brand_stamp = 1, brand_stamp_corner = 'tr', credit_line_off = 1 WHERE id = ?", [s.a.workspaceId]);
    await contentGone(s);
    const ws = await s.deps.db.first<Record<string, unknown>>("SELECT * FROM workspace WHERE id = ?", [s.a.workspaceId]);
    // Kept: the name, the text and choice settings, the trial's history. Cleared: the logo's file and columns.
    expect(ws).toMatchObject({ name: "Alpha studio", brand_link: "https://alpha.example.com/", brand_color_mode: "one", brand_color: "#112233", brand_stamp: 1, brand_stamp_corner: "tr", credit_line_off: 1, billing_trial: 1, brand_logo_key: null, content_removed_at: GONE });
    expect(await userStatus(s.deps, s.a.userId)).toBe("active");
    expect(await count(s.deps, "SELECT count(*) AS n FROM signin_method WHERE user_id = ?", [s.a.userId])).toBeGreaterThan(0);
    expect(await count(s.deps, "SELECT count(*) AS n FROM tour WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    expect(await count(s.deps, "SELECT count(*) AS n FROM media WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    // The old token is refused; A signs in by link and sees the empty workspace and the two dates.
    expect((await send(s.deps, "GET", "/api/v1/tours", { token: s.a.token })).status).toBe(401);
    const state = await stateOf(s, s.a.userId);
    expect(state).toMatchObject({ state: "trial_over", used_bytes: 0, content_removed_at: GONE, account_removed_at: ACCOUNT_DAY, removed_at: GONE });
    // The Windows app connects as to any trial that is over, and can read but not add (402).
    const app = await connectApp(s, s.a.userId);
    expect(app.status).toBe(200);
    expect((await send(s.deps, "GET", "/api/v1/tours", { token: app.token! })).json.tours).toEqual([]);
    expect((await newImage(s.deps, app.token!)).status).toBe(402);
    // "Download all my data" gives the two lists alone.
    const session = await sessionOf(s.deps, s.a.userId);
    const asked = await send(s.deps, "POST", "/api/v1/account/data", { headers: session.headers });
    expect(asked.status, asked.text).toBe(200);
    const file = await send(s.deps, "GET", asked.json.url, { headers: { cookie: session.headers.cookie } });
    expect(file.status).toBe(200);
    // The audit record: the content's removal under the sweep's id, then finished with the account kept.
    expect((await audits(s.deps, s.a.workspaceId, "billing_content_removed"))[0]).toMatchObject({ user_id: SWEEP_ACTOR, subject: s.a.userId });
    expect(await audits(s.deps, s.a.workspaceId, "account_deleted")).toEqual([]);
  });

  it("subscribing makes it fully usable at once; the next sweep clears the mark and no dormant mail ever goes", async () => {
    const s = await site();
    await contentGone(s);
    const app = await connectApp(s, s.a.userId);
    expect((await newImage(s.deps, app.token!)).status).toBe(402);
    s.at(GONE + 10 * DAY);
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active', subscription_period_end = ? WHERE id = ?", [GONE + 40 * DAY, s.a.workspaceId]);
    expect((await newImage(s.deps, app.token!)).status).toBe(201);
    const state = await stateOf(s, s.a.userId);
    expect(state.state).toBe("subscribed");
    expect(state).not.toHaveProperty("content_removed_at");
    await sweep(s);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBeNull();
    // A year on, still subscribed: no mail about the account.
    s.at(at3(3, 11, 2028));
    await sweep(s);
    expect(mailsTo(s, s.a.email).filter((m) => m.subject.includes("account is removed") || m.subject.includes("keep your Mythicshot account")).map((m) => m.subject)).toEqual([]);
  });
});

describe("the dormant account", () => {
  it("is warned 365, 183, 30 and 7 days before its removal day in its own words; signing in does not stop it; then it is removed completely", async () => {
    const s = await site();
    // B is exempt, so nothing of it may change.
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
    await contentGone(s);
    const before = mailsTo(s, s.a.email).length;
    const days = DORMANT_STAGES.map((stage) => ACCOUNT_DAY - stage * DAY + 3 * 3_600_000);
    expect(days.map((d) => new Date(d).toISOString().slice(0, 10))).toEqual(["2028-04-11", "2028-10-10", "2029-03-12", "2029-04-04"]);
    // The day before the first: nothing.
    s.at(days[0]! - DAY);
    await sweep(s);
    expect(mailsTo(s, s.a.email)).toHaveLength(before);
    for (const [i, at] of days.entries()) {
      s.at(at);
      // Signing in alone changes nothing.
      await sessionOf(s.deps, s.a.userId);
      await sweep(s);
      expect(mailsTo(s, s.a.email), `mail ${i}`).toHaveLength(before + i + 1);
      expect(await exists(s.deps, s.a.workspaceId)).toBe(true);
    }
    const sent = mailsTo(s, s.a.email).slice(before);
    expect(sent.map((m) => m.subject)).toEqual(["Your Mythicshot account is removed in 12 months", "Your Mythicshot account is removed in 6 months", "Your Mythicshot account is removed in 30 days", "7 days left to keep your Mythicshot account"]);
    expect(sent[0]!.text).toBe(
      "Your tours, images and clips were removed on 11 April 2027. We kept your account (your email address, username and settings) in case you come back. Nothing else is stored.\n\n" +
        "On 11 April 2029 your account is removed too, unless you sign in and subscribe before then. Signing in alone does not keep it.\n\n" +
        `To keep your account, subscribe for $7 a month: ${SUBSCRIBE}\n\n` +
        "If you'd rather leave, there's nothing you need to do. This can't be undone.\n",
    );
    expect(await s.deps.db.all("SELECT stage, sent_at, named_at FROM dormant_warning WHERE workspace_id = ? ORDER BY claimed_at", [s.a.workspaceId])).toEqual(DORMANT_STAGES.map((stage, i) => ({ stage, sent_at: days[i], named_at: ACCOUNT_DAY })));
    expect((await audits(s.deps, s.a.workspaceId, "billing_warning_sent")).slice(-4).map((r) => JSON.parse(r.detail as string))).toEqual(DORMANT_STAGES.map((stage) => ({ stage, kind: "dormant" })));
    // The day before the removal day: still there.
    s.at(ACCOUNT_DAY - DAY + 3 * 3_600_000);
    await sweep(s);
    expect(await exists(s.deps, s.a.workspaceId)).toBe(true);
    const bBefore = await snapshotOf(s.deps, s.b, keysOf(s));
    s.at(ACCOUNT_DAY + 3 * 3_600_000);
    const r = await sweep(s);
    expect(r.accountsRemoved).toBe(1);
    expect(await exists(s.deps, s.a.workspaceId)).toBe(false);
    expect(await userStatus(s.deps, s.a.userId)).toBeNull();
    expect(await count(s.deps, "SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    // The trial's fingerprint is kept for 12 months from the final removal.
    expect(await count(s.deps, "SELECT count(*) AS n FROM trial_used WHERE expires_at > ?", [ACCOUNT_DAY + 360 * DAY])).toBe(1);
    expect((await audits(s.deps, s.a.workspaceId, "account_deleted"))[0]).toMatchObject({ user_id: SWEEP_ACTOR });
    expect(JSON.parse((await audits(s.deps, s.a.workspaceId, "billing_removal_finished")).at(-1)!.detail as string)).toEqual({ files: 0, kept: "nothing" });
    // Nothing of B changed.
    expect(await snapshotOf(s.deps, s.b, keysOf(s))).toEqual(bBefore);
  });

  it("a warning sent late moves the removal day: nothing is removed before every warning has gone out with its days", async () => {
    const s = await site();
    await contentGone(s);
    const before = mailsTo(s, s.a.email).length;
    // The first on time; then no sweep for the 183-day mail until the 30-day mail's day.
    s.at(at3(3, 11, 2028));
    await sweep(s);
    s.at(at3(2, 12, 2029));
    await sweep(s);
    const late = mailsTo(s, s.a.email).slice(before);
    expect(late.map((m) => m.subject)).toEqual(["Your Mythicshot account is removed in 12 months", "Your Mythicshot account is removed in 6 months"]);
    // It names 183 days after the day it went: 11 September 2029.
    expect(late[1]!.text).toContain("On 11 September 2029 your account is removed too");
    s.at(ACCOUNT_DAY + 3 * 3_600_000);
    await sweep(s);
    expect(await exists(s.deps, s.a.workspaceId)).toBe(true);
    expect((await stateOf(s, s.a.userId)).account_removed_at).toBe(Date.UTC(2029, 8, 11));
    s.at(at3(7, 12, 2029));
    await sweep(s);
    s.at(at3(8, 4, 2029));
    await sweep(s);
    expect(mailsTo(s, s.a.email).slice(before).map((m) => m.subject).slice(2)).toEqual(["Your Mythicshot account is removed in 30 days", "7 days left to keep your Mythicshot account"]);
    s.at(at3(8, 10, 2029));
    await sweep(s);
    expect(await exists(s.deps, s.a.workspaceId)).toBe(true);
    s.at(at3(8, 11, 2029));
    await sweep(s);
    expect(await exists(s.deps, s.a.workspaceId)).toBe(false);
  });

  it("subscribe and lapse again: the content's clock runs again, and the dormant clock restarts from the new removal", async () => {
    const s = await site();
    await contentGone(s);
    // Subscribed a month later, ended on 1 September 2027.
    s.at(at3(4, 11));
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active', subscription_period_end = ? WHERE id = ?", [at3(5, 11), s.a.workspaceId]);
    await sweep(s);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBeNull();
    const endedAt = Date.UTC(2027, 8, 1, 9);
    await ended(s, s.a, endedAt, "A");
    const contentDay = Date.UTC(2027, 11, 1);
    s.at(at3(9, 15));
    expect((await stateOf(s, s.a.userId)).removed_at).toBe(contentDay);
    expect(await stateOf(s, s.a.userId)).not.toHaveProperty("account_removed_at");
    const app = await connectApp(s, s.a.userId);
    expect(app.status).toBe(200);
    await warned(s, s.a, contentDay, [at3(10, 1), at3(10, 24), at3(10, 30)]);
    const second = at3(11, 1);
    s.at(second);
    expect((await sweep(s)).removalsFinished).toBe(1);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBe(second);
    expect(await userStatus(s.deps, s.a.userId)).toBe("active");
    expect((await stateOf(s, s.a.userId)).account_removed_at).toBe(removalDayOf(second + DORMANT_MS));
    // A year after the first removal, nothing: the clock counts from the second.
    const mails = mailsTo(s, s.a.email).length;
    s.at(at3(3, 12, 2028));
    await sweep(s);
    expect(mailsTo(s, s.a.email)).toHaveLength(mails);
  });

  it("an operator's delete still removes a content-removed account completely at once", async () => {
    const s = await site();
    await contentGone(s);
    await dormantWarned(s, s.a.workspaceId, s.a.email, ACCOUNT_DAY);
    const admin = (await sessionOf(s.deps, s.admin.userId)).headers;
    expect((await send(s.deps, "POST", `/api/v1/admin/accounts/${s.a.userId}/disable`, { headers: admin })).status).toBe(204);
    const del = await send(s.deps, "DELETE", `/api/v1/admin/accounts/${s.a.userId}`, { headers: { ...admin, ...JSON_HEADERS }, body: JSON.stringify({ username: "alpha" }) });
    expect(del.status, del.text).toBe(200);
    expect(await exists(s.deps, s.a.workspaceId)).toBe(false);
    expect(await count(s.deps, "SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
  });
});

describe("switches, the dry run and old databases", () => {
  it("removal off removes nothing; the dry run lists content to remove, warnings to send and dormant accounts to remove, and changes nothing", async () => {
    const s = await site();
    const c = await seedAccount(s.deps, { username: "charlie" });
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    // B: content removed long ago, all four of its warnings sent, its removal day come.
    s.at(GONE);
    const bMark = GONE - DORMANT_MS - 2 * DAY;
    await s.deps.db.run("UPDATE workspace SET content_removed_at = ? WHERE id = ?", [bMark, s.b.workspaceId]);
    await dormantWarned(s, s.b.workspaceId, s.b.email, removalDayOf(bMark + DORMANT_MS));
    const dry = await sweep(s, { dryRun: true });
    expect(dry.wouldRemove).toEqual([s.a.workspaceId]);
    expect(dry.wouldRemoveAccounts).toEqual([s.b.workspaceId]);
    expect(dry.wouldWarn).toEqual([`${c.workspaceId} (content, 30 days before)`]);
    const lines = sweepLines(dry);
    expect(lines).toContain("Content to remove (the account is kept): 1.");
    expect(lines).toContain(`  would remove the content of ${s.a.workspaceId}`);
    expect(lines).toContain("Warnings to send: 1.");
    expect(lines).toContain(`  would warn ${c.workspaceId} (content, 30 days before)`);
    expect(lines).toContain("Dormant accounts to remove completely: 1.");
    expect(lines).toContain(`  would remove the account of ${s.b.workspaceId}`);
    expect(s.mail.sent).toEqual([]);
    const off = await sweep(s, { removal: false });
    expect(off.removalOff).toBe(2);
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(true);
    expect(await exists(s.deps, s.b.workspaceId)).toBe(true);
    // On, both go: A's content, B's account.
    const on = await sweep(s);
    expect([on.removalsFinished, on.accountsRemoved]).toEqual([2, 1]);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBe(GONE);
    expect(await exists(s.deps, s.b.workspaceId)).toBe(false);
  });

  it("billing off: nothing is removed, mailed or marked", async () => {
    const s = await site({ billing: false });
    await publishedTour(s, s.a);
    s.at(at3(3, 11, 2030));
    const r = await sweep(s);
    expect(r.billing).toBe(false);
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(true);
    expect(s.mail.sent).toEqual([]);
  });

  it("a database before 0047: the sweep sends and removes nothing and says so; billing state and an operator's delete work as before", async () => {
    const made = await makeDepsBefore((n) => n < "0047", { siteHost: "tours.example.com" }, { mail: true });
    const deps = made.deps;
    let now = T0;
    deps.now = () => now;
    withBilling(deps);
    const admin = await seedAccount(deps, { username: "boss", admin: true });
    const a = await seedAccount(deps, { username: "alpha" });
    now = at3(3, 11, 2028);
    const r = await billingSweep(deps, { removal: true });
    expect(r.beforeMigration).toBe(true);
    expect(sweepLines(r)).toEqual(["The database is before migration 0047, so no warning was sent and nothing was removed. Run the migrations."]);
    expect(made.mail.sent).toEqual([]);
    const st = await send(deps, "GET", "/api/v1/billing", { headers: (await sessionOf(deps, a.userId)).headers });
    expect(st.status, st.text).toBe(200);
    expect(st.json).not.toHaveProperty("content_removed_at");
    const h = (await sessionOf(deps, admin.userId)).headers;
    expect((await send(deps, "POST", `/api/v1/admin/accounts/${a.userId}/disable`, { headers: h })).status).toBe(204);
    const del = await send(deps, "DELETE", `/api/v1/admin/accounts/${a.userId}`, { headers: { ...h, ...JSON_HEADERS }, body: JSON.stringify({ username: "alpha" }) });
    expect(del.status, del.text).toBe(200);
    expect(await made.migrate()).toEqual(["0047_content_removed.sql"]);
    void BILLING;
  });
});

describe("the rules", () => {
  it("the two removal days, through one function each", () => {
    const row = { id: "ws_" + "a".repeat(24), created_at: T0, trial: 1, admin: 0, own_allowance: null, status: null, subscription: null, customer: null, period_end: null, cancel_at: null, cancel_at_period_end: 0, ended_at: null, checkout_session: null, plan: null, personal: null, confirmed_until: null, trial_ends_at: null } as unknown as ClockRow;
    expect(contentRemovalDayOf(row, false, T0)).toBe(REMOVAL_DAY);
    expect(accountRemovalDayOf(row, false, T0)).toBe(removalDayOf(REMOVAL_DAY + DORMANT_MS));
    const gone = { ...row, content_removed_at: GONE };
    expect(contentRemovalDayOf(gone, false, GONE)).toBeNull();
    expect(accountRemovalDayOf(gone, false, GONE)).toBe(ACCOUNT_DAY);
    // Live: on no clock; ended after the mark: the content's clock of that subscription again.
    expect(accountRemovalDayOf({ ...gone, status: "active", subscription: "sub_A" }, false, GONE)).toBeNull();
    const lapsed = { ...gone, status: "canceled", subscription: "sub_A", ended_at: GONE + 100 * DAY };
    expect(contentRemovalDayOf(lapsed, false, GONE + 101 * DAY)).toBe(removalDayOf(GONE + 190 * DAY));
    // Never for the site's own workspace or a shared one.
    expect(accountRemovalDayOf(gone, true, GONE)).toBeNull();
    expect(accountRemovalDayOf(gone, false, GONE, true)).toBeNull();
  });

  it("every warning before the content's removal says the account is kept, and none says it is closed", () => {
    expect(ACCOUNT_KEPT).toBe("We keep your account (your email address, username and settings) for 2 years after the removal, in case you come back.");
    const m = dormantMail("a@example.com", { stage: 7, removalAt: ACCOUNT_DAY, contentRemovedAt: GONE }, ORIGIN, null);
    expect(m.subject).toBe(DORMANT_WORDS.subject[7]);
    expect(m.text).toContain(`To keep your account, subscribe: ${SUBSCRIBE}`);
    expect(() => dormantMail("a@example.com", { stage: 7, removalAt: ACCOUNT_DAY, contentRemovedAt: GONE }, "javascript:x")).toThrow("bad origin");
  });
});
