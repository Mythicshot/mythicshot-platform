// The admin's edits reset a content removal explicitly, never by inference (rework round 3, E1 to E4),
// on both targets: a trial end set by the admin clears the content-removed mark, its dormant warnings and
// the workspace's warnings in its own write, and records that it did; nothing later reads a trial end as
// a reset. An allowance set by hand clears them only when it really takes the workspace out of
// read-only (no subscription on record). Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { makeDepsBefore, seedAccount } from "#harness";
import { DAY } from "../src/billing-rules.ts";
import { setGrant, setTrialEnd, trialEndFrom, type Actor } from "../src/admin-edit.ts";
import type { Deps } from "../src/ports.ts";
import { DORMANT_MS, DORMANT_STAGES, removalDayOf } from "../src/removal-rules.ts";
import { send } from "./bundle.ts";
import { sessionOf, withBilling } from "./fake-stripe.ts";
import { ON_TIME, REMOVAL_DAY, T0, at3, contentRemovedAt, daily, ended, exists, hasContent, mailsTo, publishedTour, site, sweep, userStatus, warned, type Site } from "./removal-world.ts";

const SLOW = { timeout: 900_000 };
const actorOf = (s: Site): Actor => ({ id: s.admin.userId, username: "siteadmin" });
const count = async (deps: Deps, sql: string, params: (string | number)[] = []) => (await deps.db.first<{ n: number }>(sql, params))!.n;
const auditDetails = async (deps: Deps, ws: string, event: string) => (await deps.db.all<{ detail: string | null }>("SELECT detail FROM audit WHERE workspace_id = ? AND event = ? ORDER BY at, id", [ws, event])).map((r) => (r.detail === null ? null : JSON.parse(r.detail)));
const HEX = "a".repeat(64);
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);

async function patchAllowance(s: Site, ws: string, bytes: number | null) {
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  return send(s.deps, "PATCH", `/api/v1/admin/workspaces/${ws}`, { headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ storage_allowance_bytes: bytes }) });
}

/** B out of the way (it has everything), so only A's clocks run. */
async function onlyA(s: Site) {
  await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
}

describe("E1: a trial end set by the admin is an explicit reset, never read again as one", () => {
  it("set a trial end, then subscribe and lapse: exactly one content removal with three warnings, then the dormant clock with its four warnings on time", SLOW, async () => {
    const s = await site();
    await onlyA(s);
    await publishedTour(s, s.a);
    // The admin moves A's trial end almost a year ahead.
    const set = await setTrialEnd(s.deps, s.a.workspaceId, trialEndFrom(isoDay(T0 + 360 * DAY), s.now())!, actorOf(s));
    expect(set).toMatchObject({ ok: true, changed: true });
    // A subscribes a month later and cancels; it ends two months after that.
    s.at(T0 + 30 * DAY);
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active', subscription_period_end = ? WHERE id = ?", [T0 + 60 * DAY, s.a.workspaceId]);
    const endedAt = T0 + 90 * DAY;
    s.at(endedAt);
    await ended(s, s.a, endedAt, "A");
    // Daily sweeps for long enough to see the dormant clock's first warning.
    const start = at3(new Date(endedAt).getUTCMonth(), new Date(endedAt).getUTCDate() + 1, new Date(endedAt).getUTCFullYear());
    await daily(s, start, start + 500 * DAY);
    const removed = await auditDetails(s.deps, s.a.workspaceId, "billing_content_removed");
    expect(removed).toHaveLength(1);
    const contentWarnings = (await auditDetails(s.deps, s.a.workspaceId, "billing_warning_sent")).filter((d) => d.kind !== "dormant");
    expect(contentWarnings.map((d) => d.stage)).toEqual([30, 7, 1]);
    const mark = await contentRemovedAt(s.deps, s.a.workspaceId);
    expect(mark).not.toBeNull();
    // The dormant clock runs from that one mark: its first warning, 365 days before the account's removal day, went on its day.
    const accountDay = removalDayOf(mark! + DORMANT_MS);
    const dormant = await s.deps.db.all<{ stage: number; sent_at: number }>("SELECT stage, sent_at FROM dormant_warning WHERE workspace_id = ? ORDER BY claimed_at", [s.a.workspaceId]);
    expect(dormant.map((d) => d.stage)).toEqual([365]);
    expect(dormant[0]!.sent_at).toBeGreaterThanOrEqual(accountDay - 365 * DAY);
    expect(dormant[0]!.sent_at).toBeLessThan(accountDay - 364 * DAY);
    expect(DORMANT_STAGES[0]).toBe(365);
  });

  it("the edit clears the mark, its dormant warnings and the content's warnings in its own write, and its row says so", async () => {
    const s = await site();
    await onlyA(s);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    expect((await sweep(s)).removalsFinished).toBe(1);
    const mark = (await contentRemovedAt(s.deps, s.a.workspaceId))!;
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, 365, '" + "a".repeat(64) + "', 1, 1, ?)", [s.a.workspaceId, removalDayOf(mark + DORMANT_MS), removalDayOf(mark + DORMANT_MS)]);
    await s.deps.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, 30, ?, 1, 1, ?)", [s.a.workspaceId, REMOVAL_DAY + DAY, HEX, REMOVAL_DAY + DAY]);
    s.at(at3(4, 1));
    const r = await setTrialEnd(s.deps, s.a.workspaceId, trialEndFrom("2027-06-30", s.now())!, actorOf(s));
    expect(r).toMatchObject({ ok: true, changed: true });
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBeNull();
    expect(await count(s.deps, "SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    expect(await count(s.deps, "SELECT count(*) AS n FROM billing_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    expect((await auditDetails(s.deps, s.a.workspaceId, "trial_end_set")).at(-1)).toMatchObject({ mark_cleared: mark });
    // No mark: the row says nothing of one (a minute later, so the two rows come in order).
    s.at(s.now() + 60_000);
    const again = await setTrialEnd(s.deps, s.a.workspaceId, trialEndFrom("2027-07-31", s.now())!, actorOf(s));
    expect(again).toMatchObject({ ok: true, changed: true });
    expect((await auditDetails(s.deps, s.a.workspaceId, "trial_end_set")).at(-1)).not.toHaveProperty("mark_cleared");
  });
});

describe("E2: no trial end while a subscription that counts is on record", () => {
  for (const status of ["active", "canceled", "incomplete", "unpaid"]) {
    it(`refused with ${status}, and nothing is written`, async () => {
      const s = await site();
      await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = ?, subscription_period_end = ?, subscription_ended_at = ? WHERE id = ?", [status, T0 + 10 * DAY, status === "canceled" || status === "incomplete_expired" ? T0 + 5 * DAY : null, s.a.workspaceId]);
      s.at(T0 + 20 * DAY);
      const r = await setTrialEnd(s.deps, s.a.workspaceId, trialEndFrom(isoDay(T0 + 60 * DAY), s.now())!, actorOf(s));
      expect(r).toEqual({ ok: false, refusal: "not_on_trial" });
      expect(await count(s.deps, "SELECT count(*) AS n FROM audit WHERE event = 'trial_end_set'")).toBe(0);
      expect(await count(s.deps, "SELECT count(*) AS n FROM workspace WHERE id = ? AND trial_ends_at IS NULL", [s.a.workspaceId])).toBe(1);
    });
  }
});

describe("G4: a first payment that never went through (incomplete_expired) is the trial, coherently", () => {
  it("its trial end can be set, with the same resets; an allowance makes it exempt and writable, never read-only with no clock", async () => {
    const s = await site();
    await onlyA(s);
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'incomplete_expired' WHERE id = ?", [s.a.workspaceId]);
    s.at(T0 + 100 * DAY);
    const r = await setTrialEnd(s.deps, s.a.workspaceId, trialEndFrom(isoDay(T0 + 150 * DAY), s.now())!, actorOf(s));
    expect(r).toMatchObject({ ok: true, changed: true });
    // Its trial over again, then an allowance: exempt (writable), as a trial workspace with one is.
    s.at(T0 + 160 * DAY);
    expect((await patchAllowance(s, s.a.workspaceId, 50_000_000)).status).toBe(200);
    const state = (await send(s.deps, "GET", "/api/v1/billing", { headers: (await sessionOf(s.deps, s.a.userId)).headers })).json;
    expect(state.state).toBe("exempt");
  });
});

describe("G3: a database at migrations 0044 to 0046 (a trial end, no content-removed mark)", () => {
  it("setTrialEnd works there: no 500, nothing of a mark read or cleared", async () => {
    const made = await makeDepsBefore((n) => n < "0047", { siteHost: "tours.example.com" }, { mail: true });
    const deps = made.deps;
    deps.now = () => T0 + 10 * DAY;
    withBilling(deps);
    const admin = await seedAccount(deps, { username: "boss", admin: true });
    const a = await seedAccount(deps, { username: "alpha" });
    const r = await setTrialEnd(deps, a.workspaceId, trialEndFrom(isoDay(T0 + 60 * DAY), deps.now())!, { id: admin.userId, username: "boss" });
    // Before 0050 there are no grant columns either: done all the same, and recorded.
    expect(r).toMatchObject({ ok: true, changed: true });
    expect(await count(deps, "SELECT count(*) AS n FROM audit WHERE event = 'trial_end_set'")).toBe(1);
  });

  it("on a database at 0047 to 0049 (a mark, no grant columns) it is done too", async () => {
    const made = await makeDepsBefore((n) => n < "0050", { siteHost: "tours.example.com" }, { mail: true });
    const deps = made.deps;
    deps.now = () => T0 + 10 * DAY;
    withBilling(deps);
    const admin = await seedAccount(deps, { username: "boss", admin: true });
    const a = await seedAccount(deps, { username: "alpha" });
    const r = await setTrialEnd(deps, a.workspaceId, trialEndFrom(isoDay(T0 + 60 * DAY), deps.now())!, { id: admin.userId, username: "boss" });
    expect(r).toMatchObject({ ok: true, changed: true });
  });
});

describe("H3 and H4: what an edit clears is recorded, exactly as deleted", () => {
  it("an allowance that takes a workspace out of read-only records the mark and the warnings it cleared; one on a writable trial records the warnings", async () => {
    const s = await site();
    await onlyA(s);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    expect((await sweep(s)).removalsFinished).toBe(1);
    const mark = (await contentRemovedAt(s.deps, s.a.workspaceId))!;
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, 1, 365, ?, 1, 1, 1), (?, 1, 183, ?, 1, 1, 1)", [s.a.workspaceId, HEX, s.a.workspaceId, HEX]);
    s.at(at3(3, 12));
    expect((await patchAllowance(s, s.a.workspaceId, 50_000_000)).status).toBe(200);
    expect((await auditDetails(s.deps, s.a.workspaceId, "allowance_set")).at(-1)).toMatchObject({ mark_cleared: mark, dormant_cleared: 2 });
    // On a trial still running: its warnings go, and the row says how many.
    const t = await site();
    await onlyA(t);
    await warned(t, t.a, REMOVAL_DAY, ON_TIME);
    t.at(at3(2, 13));
    expect((await patchAllowance(t, t.a.workspaceId, 50_000_000)).status).toBe(200);
    expect((await auditDetails(t.deps, t.a.workspaceId, "allowance_set")).at(-1)).toMatchObject({ warnings_cleared: 3 });
    expect(await count(t.deps, "SELECT count(*) AS n FROM billing_warning WHERE workspace_id = ?", [t.a.workspaceId])).toBe(0);
  });

  it("a trial end records the warnings it cleared; enabling an account clears and records its workspace's warnings", async () => {
    const s = await site();
    await onlyA(s);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 1));
    expect(await setTrialEnd(s.deps, s.a.workspaceId, trialEndFrom("2027-05-31", s.now())!, actorOf(s))).toMatchObject({ ok: true, changed: true });
    expect((await auditDetails(s.deps, s.a.workspaceId, "trial_end_set")).at(-1)).toMatchObject({ warnings_cleared: 3 });
    const t = await site();
    await onlyA(t);
    await warned(t, t.a, REMOVAL_DAY, ON_TIME);
    const h = (await sessionOf(t.deps, t.admin.userId)).headers;
    expect((await send(t.deps, "POST", `/api/v1/admin/accounts/${t.a.userId}/disable`, { headers: h })).status).toBe(204);
    expect((await send(t.deps, "POST", `/api/v1/admin/accounts/${t.a.userId}/enable`, { headers: h })).status).toBe(204);
    expect((await auditDetails(t.deps, t.a.workspaceId, "account_enabled")).at(-1)).toMatchObject({ warnings_cleared: 3 });
    expect(await count(t.deps, "SELECT count(*) AS n FROM billing_warning WHERE workspace_id = ?", [t.a.workspaceId])).toBe(0);
  });

  it("the sweep records each mark it forgets, with the counts it deleted and why", async () => {
    const s = await site();
    await onlyA(s);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    expect((await sweep(s)).removalsFinished).toBe(1);
    const mark = (await contentRemovedAt(s.deps, s.a.workspaceId))!;
    await s.deps.db.run("UPDATE workspace SET storage_allowance_bytes = 5000 WHERE id = ?", [s.a.workspaceId]);
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, 1, 365, ?, 1, 1, 1)", [s.a.workspaceId, HEX]);
    s.at(at3(3, 12));
    await sweep(s);
    expect(await auditDetails(s.deps, s.a.workspaceId, "content_mark_cleared")).toEqual([{ mark, dormant_cleared: 1, warnings_cleared: 0, reason: "allowance" }]);
    // A grant since the mark: reason plan.
    const t = await site();
    await onlyA(t);
    await warned(t, t.a, REMOVAL_DAY, ON_TIME);
    t.at(at3(3, 11));
    expect((await sweep(t)).removalsFinished).toBe(1);
    t.at(at3(3, 12));
    expect(await setGrant(t.deps, t.a.workspaceId, { plan: "essentials", until: null }, actorOf(t))).toMatchObject({ ok: true });
    await sweep(t);
    expect((await auditDetails(t.deps, t.a.workspaceId, "content_mark_cleared")).map((d) => d.reason)).toEqual(["plan"]);
  });
});

describe("E3: an allowance set by hand", () => {
  // Since rework round 6, M6 (the owner's decision): the allowance makes the workspace usable whatever its subscription's
  // state, so on an ended one it takes it out of read-only and its mark goes; taken off, the workspace is ended again and
  // back on its clock with a full fresh cycle of three warnings before anything is removed.
  it("b: on a workspace whose subscription ended and whose content was removed, it makes it usable and its mark goes; taken off, three fresh warnings come before a second removal", SLOW, async () => {
    const s = await site();
    await onlyA(s);
    await publishedTour(s, s.a);
    const endedAt = Date.UTC(2027, 0, 20, 9);
    await ended(s, s.a, endedAt, "A");
    // Its content is removed on its day, after its three warnings.
    const contentDay = removalDayOf(endedAt + 90 * DAY);
    await daily(s, at3(0, 21), contentDay + 3 * 3_600_000);
    const mark = (await contentRemovedAt(s.deps, s.a.workspaceId))!;
    expect(mark).not.toBeNull();
    // Day 120: an allowance by hand: usable again, its mark gone in the same write, recorded.
    s.at(endedAt + 120 * DAY);
    expect((await patchAllowance(s, s.a.workspaceId, 50_000_000)).status).toBe(200);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBeNull();
    expect((await auditDetails(s.deps, s.a.workspaceId, "allowance_set")).at(-1)).toMatchObject({ mark_cleared: mark });
    // Day 150: taken off. Ended again, on its clock: three fresh warnings, the first at least 29 days before a removal.
    s.at(endedAt + 150 * DAY);
    const since = s.now();
    expect((await patchAllowance(s, s.a.workspaceId, null)).status).toBe(200);
    await daily(s, endedAt + 150 * DAY + 3 * 3_600_000, endedAt + 270 * DAY);
    const fresh = (await s.deps.db.all<{ detail: string; at: number }>("SELECT detail, at FROM audit WHERE workspace_id = ? AND event = 'billing_warning_sent' AND at >= ? ORDER BY at", [s.a.workspaceId, since])).map((r) => ({ stage: JSON.parse(r.detail).stage, at: r.at }));
    expect(fresh.map((w) => w.stage)).toEqual([30, 7, 1]);
    const removals = await s.deps.db.all<{ at: number }>("SELECT at FROM audit WHERE workspace_id = ? AND event = 'billing_content_removed' ORDER BY at", [s.a.workspaceId]);
    expect(removals).toHaveLength(2);
    expect(removals[1]!.at - fresh[0]!.at).toBeGreaterThanOrEqual(29 * DAY);
  });

  it("c: three warnings sent and the removal held; an allowance the day after its removal day, an upload, the allowance taken off: a fresh cycle of three warnings before anything is removed", SLOW, async () => {
    const s = await site();
    await onlyA(s);
    await publishedTour(s, s.a);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    // The removal is held (an export in progress) on its day.
    s.at(at3(3, 11));
    expect((await sweep(s, { exportInProgress: async () => true })).removalsStarted).toBe(0);
    s.at(at3(3, 12));
    expect((await patchAllowance(s, s.a.workspaceId, 50_000_000)).status).toBe(200);
    // The customer uploads: a second tour.
    await publishedTour(s, s.a, "New");
    s.at(at3(3, 19));
    const mails = mailsTo(s, s.a.email).length;
    expect((await patchAllowance(s, s.a.workspaceId, null)).status).toBe(200);
    // The next sweep removes nothing; the three warnings come again, the first at least 30 days before the removal.
    expect((await sweep(s)).removalsStarted).toBe(0);
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(true);
    await daily(s, at3(3, 20), at3(5, 30));
    const fresh = mailsTo(s, s.a.email).slice(mails);
    expect(fresh.length).toBeGreaterThanOrEqual(3);
    const warnedRows = (await s.deps.db.all<{ detail: string; at: number }>("SELECT detail, at FROM audit WHERE workspace_id = ? AND event = 'billing_warning_sent' AND at >= ? ORDER BY at", [s.a.workspaceId, at3(3, 19)])).map((r) => ({ stage: JSON.parse(r.detail).stage, at: r.at }));
    expect(warnedRows.map((w) => w.stage)).toEqual([30, 7, 1]);
    const removedAt = (await s.deps.db.first<{ at: number }>("SELECT at FROM audit WHERE workspace_id = ? AND event = 'billing_content_removed'", [s.a.workspaceId]))?.at ?? null;
    expect(removedAt).not.toBeNull();
    expect(removedAt! - warnedRows[0]!.at).toBeGreaterThanOrEqual(29 * DAY);
  });

  it("a: refused with removal_in_progress while a removal is recorded, even when it lands between the re-check and the removal's last write", async () => {
    const s = await site();
    await onlyA(s);
    await publishedTour(s, s.a);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    let answered: number | null = null;
    await sweep(s, {
      exportInProgress: async (_deps, ws) => {
        if (ws === s.a.workspaceId && answered === null && (await count(s.deps, "SELECT count(*) AS n FROM account_removal WHERE workspace_id = ?", [ws])) === 1) {
          const r = await patchAllowance(s, ws, 50_000_000);
          answered = r.status;
          expect(r.json.error).toBe("removal_in_progress");
        }
        return false;
      },
    });
    expect(answered).toBe(409);
    expect(await count(s.deps, "SELECT count(*) AS n FROM workspace WHERE id = ? AND storage_allowance_bytes IS NULL", [s.a.workspaceId])).toBe(1);
    expect(await count(s.deps, "SELECT count(*) AS n FROM audit WHERE event = 'allowance_set'")).toBe(0);
  });

  it("f: the same number again clears nothing; taking an allowance off never clears a mark", async () => {
    const s = await site();
    await onlyA(s);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    expect((await sweep(s)).removalsFinished).toBe(1);
    const mark = (await contentRemovedAt(s.deps, s.a.workspaceId))!;
    // A mark under an allowance, as a database from before this change can have it.
    await s.deps.db.run("UPDATE workspace SET storage_allowance_bytes = 5000 WHERE id = ?", [s.a.workspaceId]);
    expect((await patchAllowance(s, s.a.workspaceId, 5000)).json.changed).toBe(false);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBe(mark);
    expect((await patchAllowance(s, s.a.workspaceId, null)).json.changed).toBe(true);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBe(mark);
  });

  it("d: a mark left under an allowance set by hand is cleared by the next sweep, with its warnings, whatever the subscription's state", async () => {
    const s = await site();
    await onlyA(s);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    expect((await sweep(s)).removalsFinished).toBe(1);
    await s.deps.db.run("UPDATE workspace SET storage_allowance_bytes = 5000 WHERE id = ?", [s.a.workspaceId]);
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, 1, 365, ?, 1, 1, 1)", [s.a.workspaceId, HEX]);
    s.at(at3(3, 12));
    await sweep(s);
    expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBeNull();
    expect(await count(s.deps, "SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    // With an ended subscription on record it goes too (rework round 6, M6: the allowance makes it usable whatever the state).
    const t = await site();
    await onlyA(t);
    await ended(t, t.a, T0 + 5 * DAY, "A");
    await t.deps.db.run("UPDATE workspace SET content_removed_at = ?, storage_allowance_bytes = 5000 WHERE id = ?", [T0 + 100 * DAY, t.a.workspaceId]);
    t.at(T0 + 101 * DAY);
    await sweep(t);
    expect(await contentRemovedAt(t.deps, t.a.workspaceId)).toBeNull();
  });
});

describe("E3e: a database before migration 0047", () => {
  it("the allowance is set and recorded, never a 500: the plain write, clearing nothing", async () => {
    const made = await makeDepsBefore((n) => n < "0047", { siteHost: "tours.example.com" }, { mail: true });
    const deps = made.deps;
    deps.now = () => Date.UTC(2028, 3, 11, 3);
    withBilling(deps);
    const admin = await seedAccount(deps, { username: "boss", admin: true });
    const a = await seedAccount(deps, { username: "alpha" });
    const h = (await sessionOf(deps, admin.userId)).headers;
    // Its trial long over: read-only, so the write would clear the mark if the database had one.
    const r = await send(deps, "PATCH", `/api/v1/admin/workspaces/${a.workspaceId}`, { headers: { ...h, "content-type": "application/json" }, body: JSON.stringify({ storage_allowance_bytes: 70_000 }) });
    expect(r.status, r.text).toBe(200);
    expect(await count(deps, "SELECT count(*) AS n FROM workspace WHERE id = ? AND storage_allowance_bytes = 70000", [a.workspaceId])).toBe(1);
    expect(await count(deps, "SELECT count(*) AS n FROM audit WHERE event = 'allowance_set'")).toBe(1);
  });
});

describe("E4: a plan given for free", () => {
  it("clears the workspace's warnings when given, so warnings sent before it never count for content made during it", async () => {
    const s = await site();
    await onlyA(s);
    await publishedTour(s, s.a);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 10, 2027));
    expect(await setGrant(s.deps, s.a.workspaceId, { plan: "essentials", until: null }, actorOf(s))).toMatchObject({ ok: true, changed: true });
    expect(await count(s.deps, "SELECT count(*) AS n FROM billing_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    expect((await auditDetails(s.deps, s.a.workspaceId, "plan_granted")).at(-1)).toMatchObject({ warnings_cleared: 3 });
    // Taken back at once: nothing is removed on the day the old warnings named.
    expect(await setGrant(s.deps, s.a.workspaceId, { plan: null, until: null }, actorOf(s))).toMatchObject({ ok: true, changed: true });
    s.at(at3(3, 11));
    expect((await sweep(s)).removalsStarted).toBe(0);
    expect([await exists(s.deps, s.a.workspaceId), await userStatus(s.deps, s.a.userId), await hasContent(s.deps, s.a.workspaceId)]).toEqual([true, "active", true]);
  });
});
