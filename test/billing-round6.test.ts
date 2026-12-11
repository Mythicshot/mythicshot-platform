// Rework round 6, on both targets: one workspace's race never stops the billing sweep for the others (M1).
// Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { auditTrim } from "../src/audit-trim.ts";
import { auditStatement } from "../src/audit.ts";
import type { Mail } from "../src/mail.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { prepareDeletion } from "../src/billing.ts";
import { SWEEP_ACTOR, removalDayOf } from "../src/removal-rules.ts";
import { emailSha256 } from "../src/removal-store.ts";
import { ON_TIME, REMOVAL_DAY, at3, contentGone, ended, hasContent, mailsTo, publishedTour, site, sweep, warned, type Site, type Side } from "./removal-world.ts";

const SLOW = { timeout: 900_000 };
const isoDay = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const details = async (s: Site, ws: string, event: string) => (await s.deps.db.all<{ detail: string | null }>("SELECT detail FROM audit WHERE workspace_id = ? AND event = ? ORDER BY at, id", [ws, event])).map((r) => (r.detail === null ? null : JSON.parse(r.detail)));

export async function admin(s: Site, method: string, path: string, body?: unknown) {
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  return send(s.deps, method, path, { headers: body === undefined ? h : { ...h, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

/** The admin edits that clear a workspace's warnings, each as the Admin page sends it. */
export const CLEARING_EDITS: Record<string, (s: Site, side: Side) => Promise<number>> = {
  allowance: async (s, side) => (await admin(s, "PATCH", `/api/v1/admin/workspaces/${side.workspaceId}`, { storage_allowance_bytes: 50_000_000 })).status,
  grant: async (s, side) => (await admin(s, "PUT", `/api/v1/admin/workspaces/${side.workspaceId}/plan`, { plan: "essentials", until: isoDay(s.now() + 20 * 86_400_000) })).status,
  trial_end: async (s, side) => (await admin(s, "PUT", `/api/v1/admin/workspaces/${side.workspaceId}/trial-end`, { ends: isoDay(s.now() + 60 * 86_400_000) })).status,
};

describe("M1: an edit that clears a warning while its mail is out never stops the sweep", () => {
  for (const [name, edit] of Object.entries(CLEARING_EDITS)) {
    it(`${name} lands while the first warning mail is being sent: the run goes on, the other workspace is warned, and the record says the mail went and its claim was cleared`, SLOW, async () => {
      const s = await site();
      s.at(at3(2, 12));
      const real = s.mail.send.bind(s.mail);
      let edited: Side | null = null;
      s.mail.send = async (m: Mail) => {
        if (edited === null) {
          edited = m.to === s.a.email ? s.a : m.to === s.b.email ? s.b : null;
          if (edited !== null) expect(await edit(s, edited)).toBe(200);
        }
        return real(m);
      };
      const summary = await sweep(s);
      expect(edited).not.toBeNull();
      const other = edited === s.a ? s.b : s.a;
      // The other workspace was swept in the same run: its mail went and is recorded as sent.
      expect(mailsTo(s, other.email)).toHaveLength(1);
      expect(await s.deps.db.all("SELECT stage FROM billing_warning WHERE workspace_id = ? AND sent_at IS NOT NULL", [other.workspaceId])).toEqual([{ stage: 30 }]);
      expect(summary.mailsSent).toBe(2);
      // The edited one: the mail went (the customer holds it), the claim is gone, and the record says both.
      expect(mailsTo(s, edited!.email)).toHaveLength(1);
      expect(await s.deps.db.all("SELECT stage FROM billing_warning WHERE workspace_id = ?", [edited!.workspaceId])).toEqual([]);
      expect(await details(s, edited!.workspaceId, "billing_warning_sent")).toEqual([{ stage: 30, kind: "trial", named: expect.any(Number), cleared_by_edit: 1 }]);
    });
  }
});

describe("M2: an edit that read no warning still notices one claimed before its write", () => {
  const EVENT: Record<string, string> = { allowance: "allowance_set", grant: "plan_granted", trial_end: "trial_end_set" };
  for (const [name, edit] of Object.entries(CLEARING_EDITS)) {
    it(`${name}: a claim committed between its read and its write is deleted with the rest, and counted`, SLOW, async () => {
      const s = await site();
      s.at(at3(2, 12) + 9 * 3_600_000);
      const db = s.deps.db;
      const realBatch = db.batch.bind(db);
      let injected = false;
      db.batch = async (stmts) => {
        if (!injected && stmts.some((x) => (x.params ?? []).includes(EVENT[name]!))) {
          injected = true;
          // The sweep's claim of the 30-day warning, committed after the edit counted none.
          await db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, 30, ?, ?, NULL, ?)", [s.a.workspaceId, Date.UTC(2027, 3, 11), "a".repeat(64), s.now(), Date.UTC(2027, 3, 11)]);
        }
        return realBatch(stmts);
      };
      expect(await edit(s, s.a)).toBe(200);
      db.batch = realBatch;
      expect(injected).toBe(true);
      expect(await db.all("SELECT stage FROM billing_warning WHERE workspace_id = ?", [s.a.workspaceId])).toEqual([]);
      expect((await details(s, s.a.workspaceId, EVENT[name]!)).at(-1)).toMatchObject({ warnings_cleared: 1 });
    });
  }
});

describe("M4: a removal goes on only while the warnings of its own day are all recorded", () => {
  it("an old full set for an earlier day, the current set gone: the pass stops with warnings_gone", SLOW, async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
    await publishedTour(s, s.a);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    // Started, then held on its next pass (an export).
    let passes = 0;
    await sweep(s, { exportInProgress: async () => ++passes > 1 });
    expect(await s.deps.db.first("SELECT count(*) AS n FROM account_removal WHERE workspace_id = ?", [s.a.workspaceId])).toEqual({ n: 1 });
    // The day's own warnings go; a complete older set, from a cycle before, is still there.
    const sha = await emailSha256(s.a.email);
    const OLD = REMOVAL_DAY - 200 * 86_400_000;
    await s.deps.db.run("DELETE FROM billing_warning WHERE workspace_id = ?", [s.a.workspaceId]);
    for (const stage of [30, 7, 1]) await s.deps.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [s.a.workspaceId, OLD, stage, sha, OLD - stage * 86_400_000, OLD - stage * 86_400_000, OLD]);
    s.at(at3(3, 12));
    const summary = await sweep(s);
    expect(summary.removalsStopped).toBe(1);
    expect((await details(s, s.a.workspaceId, "billing_removal_stopped")).map((d) => d.reason)).toEqual(["warnings_gone"]);
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(true);
  });

  it("an ended subscription whose end Stripe stored a little later: the warnings of the day it started on still count, and the removal finishes", SLOW, async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
    const endedAt = Date.UTC(2027, 0, 8, 10);
    await publishedTour(s, s.a);
    await ended(s, s.a, endedAt, "x");
    const day = removalDayOf(endedAt + 90 * 86_400_000);
    await warned(s, s.a, day, [day - 30 * 86_400_000 + 3 * 3_600_000, day - 7 * 86_400_000 + 3 * 3_600_000, day - 86_400_000 + 3 * 3_600_000]);
    s.at(day + 3 * 3_600_000);
    let passes = 0;
    await sweep(s, { exportInProgress: async () => ++passes > 1 });
    expect(await s.deps.db.first("SELECT removal_day FROM account_removal WHERE workspace_id = ?", [s.a.workspaceId])).toEqual({ removal_day: day });
    // A notice stores the end two days later: the clock's day moves, the warnings stay those of the day started on.
    await s.deps.db.run("UPDATE workspace SET subscription_ended_at = ?, subscription_period_end = ? WHERE id = ?", [endedAt + 2 * 86_400_000, endedAt + 2 * 86_400_000, s.a.workspaceId]);
    s.at(day + 86_400_000 + 3 * 3_600_000);
    await sweep(s);
    expect(await contentGone(s.deps, s.a.workspaceId)).toBe(true);
  });
});

/** Disables and deletes the account as the Admin page does, asking again while it answers 202. */
async function deleteAccount(s: Site, side: Side, username: string) {
  expect((await admin(s, "POST", `/api/v1/admin/accounts/${side.userId}/disable`)).status).toBe(204);
  let r = await admin(s, "DELETE", `/api/v1/admin/accounts/${side.userId}`, { username });
  for (let i = 0; i < 20 && r.status === 202; i++) r = await admin(s, "DELETE", `/api/v1/admin/accounts/${side.userId}`, { username });
  return r;
}
const rowsOf = async (s: Site, ws: string, events: string[]) =>
  (await s.deps.db.all<{ event: string; detail: string | null }>(`SELECT event, detail FROM audit WHERE workspace_id = ? AND event IN (${events.map(() => "?").join(", ")}) ORDER BY seq`, [ws, ...events])).map((r) => [r.event, r.detail === null ? null : JSON.parse(r.detail)]);

describe("N1 and N4: what a delete did at Stripe is in the record, and only what it did", () => {
  it("a paid checkout whose subscription Stripe no longer has: recorded as missing, never as a cancel, once", SLOW, async () => {
    const s = await site();
    const cs = "cs_test_round6paid";
    s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "complete", customer: "cus_A", subscription: "sub_GONE" });
    await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
    const r = await deleteAccount(s, s.a, "alpha");
    expect(r.status, r.text).toBe(200);
    expect(await rowsOf(s, s.a.workspaceId, ["billing_cancelled_for_deletion", "billing_checkout_expired"])).toEqual([["billing_cancelled_for_deletion", { checkout: 1, missing: 1, actor: "siteadmin" }]]);
  });

  it("an open checkout expired and open invoices voided by the delete: one row each, with who did it", SLOW, async () => {
    const s = await site();
    s.stripe.subscription("sub_A", "cus_A", "unpaid");
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'unpaid' WHERE id = ?", [s.a.workspaceId]);
    s.stripe.invoice("in_1Round6aaaaaaaaaaaaaa", "sub_A", "open");
    s.stripe.invoice("in_1Round6bbbbbbbbbbbbbb", "sub_A", "open");
    const cs = "cs_test_round6open";
    s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "open" });
    await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
    const r = await deleteAccount(s, s.a, "alpha");
    expect(r.status, r.text).toBe(200);
    expect(await rowsOf(s, s.a.workspaceId, ["billing_invoices_voided", "billing_checkout_expired"])).toEqual([
      ["billing_invoices_voided", { count: 2, actor: "siteadmin" }],
      ["billing_checkout_expired", { actor: "siteadmin" }],
    ]);
  });
});

describe("N1: the billing sweep takes no 404 for a paid checkout's subscription as proof", () => {
  it("prepareDeletion for the sweep fails, writes no row and leaves the checkout open, as for the workspace's own subscription", SLOW, async () => {
    const s = await site();
    const cs = "cs_test_round6sweep";
    s.stripe.sessions.set(cs, { id: cs, object: "checkout.session", status: "complete", customer: "cus_A", subscription: "sub_GONE" });
    await s.deps.db.run("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?)", [cs, s.a.workspaceId, s.now(), s.now() + 86_400_000]);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, SWEEP_ACTOR, () => true, false)).toBe("failed");
    expect(await rowsOf(s, s.a.workspaceId, ["billing_cancelled_for_deletion", "billing_checkout_expired"])).toEqual([]);
    expect(await s.deps.db.first("SELECT expires_at > ? AS open FROM stripe_checkout WHERE id = ?", [s.now(), cs])).toEqual({ open: 1 });
  });
});

describe("N2: the trim keeps what the page calls an admin action for the admin period, and nothing else", () => {
  it("a sweep's account_disabled (no account) goes with the other rows; an admin's stays; the same rows the page counts", SLOW, async () => {
    const { deps } = await makeDeps();
    const adminSide = await seedAccount(deps, { admin: true, username: "keeper" });
    const ws = adminSide.workspaceId;
    const now = Date.UTC(2030, 0, 1);
    deps.now = () => now;
    const old = now - 400 * 86_400_000;
    const put = async (id: string, event: string, userId: string | null, detail: unknown) =>
      deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, ?, ?, ?, NULL, ?)", [id, old, event, userId, ws, JSON.stringify(detail)]);
    await put("aud_" + "1".repeat(24), "account_disabled", null, { by: "billing_sweep" });
    await put("aud_" + "2".repeat(24), "account_disabled", SWEEP_ACTOR, { by: "billing_sweep" });
    await put("aud_" + "3".repeat(24), "account_disabled", adminSide.userId, { actor: "keeper" });
    await put("aud_" + "4".repeat(24), "billing_invoices_voided", SWEEP_ACTOR, { count: 1, by: "billing_sweep" });
    await auditTrim(deps, { keepDays: 365, adminKeepDays: 3650, remove: true, allowLarge: true });
    const left = (await deps.db.all<{ id: string }>("SELECT id FROM audit WHERE at = ? ORDER BY id", [old])).map((r) => r.id);
    expect(left).toEqual(["aud_" + "3".repeat(24)]);
  });
});

describe("N6: a row of the audit record never changes once written", () => {
  it("any update of a row is refused, its number included; a new row still gets its number; the trim's delete still works", SLOW, async () => {
    const { deps } = await makeDeps();
    const a = await seedAccount(deps, { username: "keeper" });
    await deps.db.batch([auditStatement(deps, { event: "signout", userId: a.userId, workspaceId: a.workspaceId })]);
    const row = (await deps.db.first<{ id: string; seq: number }>("SELECT id, seq FROM audit WHERE event = 'signout'"))!;
    expect(row.seq).toBeGreaterThan(0);
    for (const sql of ["UPDATE audit SET detail = '{}' WHERE id = ?", "UPDATE audit SET at = at + 1 WHERE id = ?", "UPDATE audit SET event = 'signin' WHERE id = ?", "UPDATE audit SET user_id = NULL WHERE id = ?", "UPDATE audit SET seq = seq + 1000 WHERE id = ?", "UPDATE audit SET workspace_id = NULL WHERE id = ?", "UPDATE audit SET subject = 'x' WHERE id = ?"]) {
      await expect(deps.db.run(sql, [row.id]), sql).rejects.toThrow();
    }
    expect(await deps.db.first("SELECT event, detail, seq FROM audit WHERE id = ?", [row.id])).toEqual({ event: "signout", detail: null, seq: row.seq });
    await deps.db.batch([auditStatement(deps, { event: "signout", userId: a.userId, workspaceId: a.workspaceId })]);
    expect((await deps.db.first<{ n: number }>("SELECT max(seq) AS n FROM audit"))!.n).toBe(row.seq + 1);
    expect((await deps.db.run("DELETE FROM audit WHERE id = ?", [row.id])).changes).toBe(1);
  });
});
