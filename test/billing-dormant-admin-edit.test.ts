// An admin edit that takes a content-removed workspace out of read-only (rework round 2, C1): a trial end
// set after the content's removal stops the dormant account's clock exactly as a plan given for free
// does. The old mark stops counting at once (contentRemovedOf, CONTENT_REMOVED_SQL) and the next sweep
// clears it with its dormant warnings (the sweep's clearStaleMarks); nothing is removed during the new trial,
// no dormant mail goes, and after the trial the trial's own clock runs with three fresh warnings. The
// mirror cases: a free plan given then taken back, a trial end then a free plan, an allowance set by
// hand. Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { DAY } from "../src/billing-rules.ts";
import { setTrialEnd } from "../src/admin-edit.ts";
import type { Deps } from "../src/ports.ts";
import { DORMANT_STAGES, removalDayOf } from "../src/removal-rules.ts";
import { emailSha256 } from "../src/removal-store.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { ON_TIME, REMOVAL_DAY, at3, contentRemovedAt, daily, exists, mailsTo, site, sweep, userStatus, warned, type Site } from "./removal-world.ts";

const GONE = at3(3, 11);
const ACCOUNT_DAY = Date.UTC(2029, 3, 11);
/** 729 days after the content's removal: the day before the account's removal day, every dormant warning sent. */
const LATE = GONE + 729 * DAY;
const JSON_HEADERS = { "content-type": "application/json" };
const count = async (deps: Deps, sql: string, params: (string | number)[] = []) => (await deps.db.first<{ n: number }>(sql, params))!.n;
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const dormantMails = (s: Site) => mailsTo(s, s.a.email).filter((m) => m.subject.includes("account is removed") || m.subject.includes("keep your Mythicshot account"));

async function removeContent(s: Site) {
  await warned(s, s.a, REMOVAL_DAY, ON_TIME);
  s.at(GONE);
  expect((await sweep(s)).removalsFinished).toBe(1);
  expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBe(GONE);
}

async function dormantWarned(s: Site) {
  const sha = await emailSha256(s.a.email);
  for (const stage of DORMANT_STAGES) {
    const sent = ACCOUNT_DAY - stage * DAY + 3 * 3_600_000;
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [s.a.workspaceId, ACCOUNT_DAY, stage, sha, sent, sent, ACCOUNT_DAY]);
  }
}

async function asAdmin(s: Site, method: string, path: string, body: unknown) {
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  return send(s.deps, method, path, { headers: { ...h, ...JSON_HEADERS }, body: JSON.stringify(body) });
}

async function connectApp(s: Site): Promise<{ status: number; token: string | null }> {
  const started = await send(s.deps, "POST", "/api/v1/connect/start", { body: JSON.stringify({ device_name: "Laptop" }), headers: JSON_HEADERS });
  expect(started.status, started.text).toBe(201);
  const session = await sessionOf(s.deps, s.a.userId);
  const confirmed = await send(s.deps, "POST", "/api/v1/connect/confirm", { body: JSON.stringify({ user_code: started.json.user_code }), headers: { ...session.headers, ...JSON_HEADERS } });
  if (confirmed.status !== 204) return { status: confirmed.status, token: null };
  const got = await send(s.deps, "POST", "/api/v1/connect/token", { body: JSON.stringify({ device_code: started.json.device_code }), headers: JSON_HEADERS });
  return { status: got.status, token: typeof got.json?.token === "string" ? got.json.token : null };
}

const newImage = (deps: Deps, token: string) => send(deps, "POST", "/api/v1/media", { token, headers: JSON_HEADERS, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: 300, width: 8, height: 8, title: "Shot" }) });

/** A content-removed workspace with every dormant warning sent, on the day before its account's removal day. */
async function dormantAtTheEnd() {
  const s = await site();
  await removeContent(s);
  await dormantWarned(s);
  s.at(LATE);
  return s;
}

describe("a trial end set after the content's removal stops the dormant clock (C1)", () => {
  it("nothing is removed and no dormant mail goes during the new trial; after it, the trial's clock with three fresh warnings", { timeout: 600_000 }, async () => {
    const s = await dormantAtTheEnd();
    const set = await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/trial-end`, { ends: isoDay(LATE + 45 * DAY) });
    expect(set.status, set.text).toBe(200);
    const ends = set.json.trial_ends_at as number;
    // Out of read-only at once: the app connects and adds.
    const app = await connectApp(s);
    expect(app.status).toBe(200);
    expect((await newImage(s.deps, app.token!)).status).toBe(201);
    const mailsBefore = mailsTo(s, s.a.email).length;
    // Two days on, past the old removal day: nothing removed, and the next sweep cleared the old mark and its warnings.
    s.at(LATE + 2 * DAY);
    const r = await sweep(s);
    expect(r.accountsRemoved).toBe(0);
    expect([await exists(s.deps, s.a.workspaceId), await userStatus(s.deps, s.a.userId)]).toEqual([true, "active"]);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBeNull();
    expect(await count(s.deps, "SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    // Through the trial: nothing removed, no dormant mail.
    await daily(s, LATE + 3 * DAY, ends);
    expect([await exists(s.deps, s.a.workspaceId), await userStatus(s.deps, s.a.userId), await count(s.deps, "SELECT count(*) AS n FROM media WHERE workspace_id = ?", [s.a.workspaceId])]).toEqual([true, "active", 1]);
    expect(dormantMails(s)).toEqual([]);
    // After it: the trial's own clock, its three warnings for the new removal day, then the content's removal, the account kept.
    const day = removalDayOf(ends);
    await daily(s, ends + 3 * 3_600_000, day + 40 * DAY);
    // The warnings' own rows are cleared by the removal they led to; the audit record keeps that they went.
    const fresh = await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE workspace_id = ? AND event = 'billing_warning_sent' AND at > ? ORDER BY at, id", [s.a.workspaceId, LATE]);
    // Each names the one removal day (rework round 5, J3c).
    expect(fresh.map((w) => JSON.parse(w.detail))).toEqual([{ stage: 30, kind: "trial", named: day }, { stage: 7, kind: "trial", named: day }, { stage: 1, kind: "trial", named: day }]);
    const mark = await contentRemovedAt(s.deps, s.a.workspaceId);
    expect(mark).not.toBeNull();
    expect(mark!).toBeGreaterThanOrEqual(day);
    expect([await exists(s.deps, s.a.workspaceId), await userStatus(s.deps, s.a.userId)]).toEqual([true, "active"]);
    expect(dormantMails(s)).toEqual([]);
    expect(mailsTo(s, s.a.email).length).toBeGreaterThan(mailsBefore);
  });

  it("the mark stops counting at once, before any sweep clears it: the billing state shows the trial and no account removal day", async () => {
    const s = await dormantAtTheEnd();
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/trial-end`, { ends: isoDay(LATE + 30 * DAY) })).status).toBe(200);
    const state = (await send(s.deps, "GET", "/api/v1/billing", { headers: (await sessionOf(s.deps, s.a.userId)).headers })).json;
    expect(state.state).toBe("trial");
    expect(state).not.toHaveProperty("content_removed_at");
    expect(state).not.toHaveProperty("account_removed_at");
  });
});

describe("the mirror cases (C1)", () => {
  it("a free plan given, then taken back: the mark stays cleared, and the ended plan's own clock runs from its end", { timeout: 600_000 }, async () => {
    const s = await dormantAtTheEnd();
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/plan`, { plan: "essentials", until: null })).status).toBe(200);
    s.at(LATE + DAY);
    await sweep(s);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBeNull();
    const back = await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/plan`, { plan: null, until: null });
    expect(back.status, back.text).toBe(200);
    s.at(LATE + 3 * DAY);
    expect((await sweep(s)).accountsRemoved).toBe(0);
    expect([await exists(s.deps, s.a.workspaceId), await userStatus(s.deps, s.a.userId)]).toEqual([true, "active"]);
    expect(dormantMails(s)).toEqual([]);
  });

  it("a trial end set, then a free plan: on no clock while the plan lasts", async () => {
    const s = await dormantAtTheEnd();
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/trial-end`, { ends: isoDay(LATE + 30 * DAY) })).status).toBe(200);
    expect((await asAdmin(s, "PUT", `/api/v1/admin/workspaces/${s.a.workspaceId}/plan`, { plan: "personal", until: null })).status).toBe(200);
    await daily(s, LATE + DAY, LATE + 5 * DAY);
    expect([await exists(s.deps, s.a.workspaceId), await contentRemovedAt(s.deps, s.a.workspaceId)]).toEqual([true, null]);
    expect(dormantMails(s)).toEqual([]);
  });

  it("an allowance set by hand clears the mark and its dormant warnings in the same write; taking it off later never brings the old clock back", async () => {
    const s = await dormantAtTheEnd();
    const set = await asAdmin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: 50_000_000 });
    expect(set.status, set.text).toBe(200);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBeNull();
    expect(await count(s.deps, "SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    s.at(LATE + 2 * DAY);
    expect((await asAdmin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: null })).status).toBe(200);
    expect((await sweep(s)).accountsRemoved).toBe(0);
    expect([await exists(s.deps, s.a.workspaceId), await userStatus(s.deps, s.a.userId)]).toEqual([true, "active"]);
    expect(dormantMails(s)).toEqual([]);
  });
});

describe("setTrialEnd keeps its own bound (C2)", () => {
  it("a direct call with an end in the past, under 7 days ahead or over a year ahead is refused and writes nothing", async () => {
    const s = await site();
    s.at(REMOVAL_DAY + 10 * DAY);
    const actor = { id: s.admin.userId, username: "siteadmin" };
    const before = await s.deps.db.first("SELECT trial_ends_at FROM workspace WHERE id = ?", [s.a.workspaceId]);
    const today = Date.UTC(2027, 3, 21);
    for (const ends of [GONE, s.now() - 1, s.now() + DAY, today + 7 * DAY - 1, today + 366 * DAY, today + 367 * DAY - 1, today + 30 * DAY]) {
      expect(await setTrialEnd(s.deps, s.a.workspaceId, ends, actor), new Date(ends).toISOString()).toEqual({ ok: false, refusal: "bad_ends" });
    }
    expect(await s.deps.db.first("SELECT trial_ends_at FROM workspace WHERE id = ?", [s.a.workspaceId])).toEqual(before);
    expect(await count(s.deps, "SELECT count(*) AS n FROM audit WHERE event = 'trial_end_set'")).toBe(0);
    // The first and last allowed ends: the end of the day 7 days ahead, and of the day a year ahead.
    expect((await setTrialEnd(s.deps, s.a.workspaceId, today + 8 * DAY - 1, actor)).ok).toBe(true);
    expect((await setTrialEnd(s.deps, s.a.workspaceId, today + 366 * DAY - 1, actor)).ok).toBe(true);
  });
});
