// A plan the admin gives for free (migration 0050, docs/design/admin-edits-design.md, Part 2), on
// both targets: while it lasts it is exactly a subscription of that plan in every rule (storage,
// connected computers, the web editors, the trial stamp and stamp_uploads, the credit line and its
// switch, the own logo and stamp, the links, the removal clocks); every rule written twice (SQL folded
// into the public lookups, TypeScript over a billing row) agrees on every row and time; the text
// without a time is the text of before; a live subscription wins and the grant waits; and when it
// ends it is the trial while the trial has days, else exactly a cancelled subscription: links up 30
// days, content removed only after the three warnings. Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { billingSweep, candidatesSql } from "../src/billing-sweep.ts";
import {
  BILLING_COLUMNS_SQL,
  DAY,
  PERSONAL_BYTES,
  PLAN_BYTES,
  TRIAL_BYTES,
  TRIAL_MS,
  allowanceOf,
  allowanceSqlOf,
  billingColumnsSql,
  standingOf,
  stripGrant,
  type BillingRow,
} from "../src/billing-rules.ts";
import { connectionLimitOf, editorStanding } from "../src/billing.ts";
import { creditOf, creditRuleOf, creditSql } from "../src/credit.ts";
import { CONTENT_REMOVED_SQL, anyClockOf, clockOf, contentRemovedOf, linksUpSql } from "../src/removal-rules.ts";
import { brandAllowedSql, brandRuleOf } from "../src/workspace-brand.ts";
import { usageOf } from "../src/usage.ts";
import { digestLines, planName } from "../src/monitor-digest.ts";
import { send } from "./bundle.ts";
import type { Deps } from "../src/ports.ts";
import { BILLING_ALL, sessionOf, withBilling } from "./fake-stripe.ts";
import { AFTER_0043 } from "./migration-names.ts";
import { T0, at3, audits, contentGone, daily, hasContent, mailsTo, publishedTour, site, visit, warnings } from "./removal-world.ts";

const SLOW = { timeout: 600_000 };

/**
 * The sweep's candidates at `now` (candidatesSql, paged by its own cursor) are exactly the rows among
 * `ids` that anyClockOf puts on a clock (none of them the site's or shared), each with the end clockOf
 * or dormantClockOf gives (endSql through clockEndSql).
 */
async function candidatesAgree(deps: Deps, ids: readonly string[], now: number) {
  const got = new Map<string, number>();
  let afterEnd = Number.MIN_SAFE_INTEGER;
  let afterId = "";
  for (;;) {
    const page = await deps.db.all<{ id: string; ends: number }>(candidatesSql(true, now), [Number.MAX_SAFE_INTEGER, Number.MAX_SAFE_INTEGER, afterEnd, afterEnd, afterId]);
    for (const r of page) got.set(r.id, r.ends);
    if (page.length === 0) break;
    afterEnd = page[page.length - 1]!.ends;
    afterId = page[page.length - 1]!.id;
  }
  const want = new Map<string, number>();
  for (let i = 0; i < ids.length; i += 50) {
    const some = ids.slice(i, i + 50);
    const marks = some.map(() => "?").join(", ");
    const rows = await deps.db.all<BillingRow & { content_removed_at: number | null }>(`SELECT ${billingColumnsSql(deps.config, true)}, workspace.content_removed_at AS content_removed_at FROM workspace WHERE workspace.id IN (${marks})`, some);
    for (const row of rows) {
      const clock = anyClockOf(row, false, now, false);
      if (clock !== null) want.set(row.id, clock.end);
    }
  }
  expect(new Map([...got].sort()), `candidates at ${now}`).toEqual(new Map([...want].sort()));
}

/** A workspace's grant, written as the admin's route writes it. */
async function grant(deps: Deps, ws: string, plan: "essentials" | "personal" | null, until: number | null, at: number | null = T0) {
  await deps.db.run("UPDATE workspace SET granted_plan = ?, granted_until = ?, granted_at = ? WHERE id = ?", [plan, until, plan === null ? null : at, ws]);
}

describe("the rules written twice agree with a granted plan", () => {
  it("allowance, credit, brand and links: the SQL and the TypeScript rule agree on every billing row, at every time, and without a time the SQL is the text of before", SLOW, async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_ALL);
    const ids: string[] = [];
    const stmts: { sql: string; params: (string | number | null)[] }[] = [];
    let n = 0;
    const NOW = T0 + 200 * DAY;
    const grants: [string | null, number | null][] = [
      [null, null],
      ["essentials", null],
      ["personal", null],
      ["essentials", NOW + 10 * DAY],
      ["personal", NOW + 400 * DAY],
      ["essentials", NOW - 5 * DAY],
      ["personal", NOW - 200 * DAY],
      ["essentials", T0 + 30 * DAY],
      // A grant whose end is exactly the first time read (A6): ended at that moment, as grantActive says.
      ["personal", NOW],
    ];
    // The trial's own end (C4): none (the 90 days from creation), its own end ahead, behind, exactly the
    // first time read, and one an admin set far ahead (after every content mark below).
    const trialEnds: (number | null)[] = [null, NOW + 30 * DAY, NOW - 30 * DAY, NOW, T0 + 400 * DAY];
    // unpaid ended by its period end with no ended_at, and paused (rework round 7, P3).
    for (const status of [null, "active", "past_due", "canceled", "unpaid", "paused", "incomplete", "incomplete_expired"])
      for (const plan of [null, "yearly", "personal"])
        for (const trial of [0, 1])
          for (const isAdmin of [false, true])
            for (const allowance of [null, 5000])
              for (const [gp, gu] of grants)
                for (const created of [NOW - 10 * DAY, T0])
                  for (const ends of trialEnds) {
                    if (isAdmin && (allowance !== null || trial === 0)) continue;
                    // Every trial end on the plain rows; on the rest, none and the admin's only.
                    if (ends !== null && ends !== T0 + 400 * DAY && (plan !== null || allowance !== null || isAdmin)) continue;
                    const id = "ws_" + (++n).toString(16).padStart(24, "0");
                    ids.push(id);
                    stmts.push({
                      sql: "INSERT INTO workspace (id, name, created_at, billing_trial, storage_allowance_bytes, stripe_subscription_id, subscription_status, subscription_period_end, subscription_ended_at, subscription_plan, subscription_plan_personal, granted_plan, granted_until, granted_at, trial_ends_at) VALUES (?, 'W', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
                      params: [id, created, trial, allowance, status === null ? null : `sub_${n}`, status, status === "unpaid" ? NOW - 40 * DAY : NOW + DAY, status === "canceled" ? NOW - 40 * DAY : null, plan === "personal" ? null : plan, plan === "personal" ? 1 : null, gp, gu, gp === null ? null : T0, ends],
                    });
                    if (isAdmin) {
                      const user = "usr_" + n.toString(16).padStart(24, "0");
                      stmts.push({ sql: "INSERT INTO user (id, workspace_id, email, created_at, is_admin) VALUES (?, ?, ?, 1, 1)", params: [user, id, `admin-${n}@example.com`] });
                      stmts.push({ sql: "INSERT INTO membership (workspace_id, user_id, role, created_at) VALUES (?, ?, 'owner', 1)", params: [user, id].reverse() as [string, string] });
                    }
                  }
    for (let i = 0; i < stmts.length; i += 100) await deps.db.batch(stmts.slice(i, i + 100));
    const site = 2_000_000_000;
    const kinds = new Set<string>();
    for (const now of [NOW, NOW + 20 * DAY, NOW + 500 * DAY]) {
      const at = { now, withEnd: true as const };
      const allowance = allowanceSqlOf(deps.config, at);
      const credit = creditSql(deps.config, "m.workspace_id", true, at);
      const brand = brandAllowedSql(deps.config, at);
      for (let i = 0; i < ids.length; i += 50) {
        const some = ids.slice(i, i + 50);
        const marks = some.map(() => "?").join(", ");
        // The site's default allowance both ways (C4): a number, and none (no limit).
        const rows = await deps.db.all<BillingRow & { sql_allowance: number | null; sql_unlimited: number | null; sql_brand: number }>(
          `SELECT ${billingColumnsSql(deps.config, true)}, ${allowance} AS sql_allowance, ${allowance} AS sql_unlimited, ${brand} AS sql_brand FROM workspace WHERE workspace.id IN (${marks})`,
          [site, null, ...some],
        );
        const credits = new Map((await deps.db.all<{ id: string; credit: number }>(`SELECT m.workspace_id AS id, ${credit} AS credit FROM (SELECT id AS workspace_id FROM workspace WHERE id IN (${marks})) m`, some)).map((r) => [r.id, r.credit]));
        const ups = new Set((await deps.db.all<{ id: string }>(`SELECT t.id FROM workspace t WHERE t.id IN (${marks})${linksUpSql(deps.config, "t.id", now, true)}`, some)).map((r) => r.id));
        expect(rows.length).toBe(some.length);
        for (const row of rows) {
          const what = `${JSON.stringify(row)} at ${now}`;
          kinds.add(standingOf(row, now).kind);
          expect(row.sql_allowance, `allowance: ${what}`).toBe(allowanceOf(row, site, now));
          expect(row.sql_unlimited, `allowance, no site default: ${what}`).toBe(allowanceOf(row, null, now));
          const rule = creditRuleOf(deps.config, row, now);
          const shown = creditOf(deps.config, credits.get(row.id));
          expect(shown.stamp, `stamp: ${what}`).toBe(rule.stamp);
          expect(row.sql_brand === 1, `brand: ${what}`).toBe(brandRuleOf(deps.config, row, now).allowed);
          const clock = clockOf(row, false, now, false);
          expect(ups.has(row.id), `links: ${what}`).toBe(clock === null || clock.linksDownAt > now);
        }
      }
      // The sweep's candidates and their ends (A6): exactly the workspaces clockOf puts on a clock, each ending where clockOf says.
      await candidatesAgree(deps, ids, now);
      // Without a time, the text of before; with one, that text and the marked clauses only.
      expect(stripGrant(allowance)).toBe(allowanceSqlOf(deps.config, null));
      expect(stripGrant(credit)).toBe(creditSql(deps.config, "m.workspace_id", true, null));
      expect(stripGrant(brand)).toBe(brandAllowedSql(deps.config, null));
    }
    // Every standing came out of the rows above.
    expect([...kinds].sort()).toEqual(["ended", "exempt", "granted", "subscribed", "trial", "trial_over"]);
    // The content's mark (A6): CONTENT_REMOVED_SQL against contentRemovedOf, and the dormant clock's candidates, on marks before, between and after the grants' ends.
    await deps.db.run(`UPDATE workspace SET content_removed_at = CASE CAST(substr(id, -1) AS INTEGER) % 3 WHEN 0 THEN ${NOW - 100 * DAY} WHEN 1 THEN ${T0 + 20 * DAY} ELSE NULL END`);
    let marked = 0;
    for (const now of [NOW, NOW + 20 * DAY, NOW + 500 * DAY]) {
      for (let i = 0; i < ids.length; i += 50) {
        const some = ids.slice(i, i + 50);
        const marks = some.map(() => "?").join(", ");
        const rows = await deps.db.all<BillingRow & { content_removed_at: number | null; sql_marked: number }>(
          `SELECT ${billingColumnsSql(deps.config, true)}, workspace.content_removed_at AS content_removed_at, ${CONTENT_REMOVED_SQL("workspace", true)} AS sql_marked FROM workspace WHERE workspace.id IN (${marks})`,
          some,
        );
        for (const row of rows) {
          expect(row.sql_marked === 1, `mark: ${JSON.stringify(row)}`).toBe(contentRemovedOf(row) !== null);
          if (row.sql_marked === 1) marked += 1;
        }
      }
      await candidatesAgree(deps, ids, now);
    }
    expect(marked).toBeGreaterThan(0);
    // A trial end after the mark is no reset by itself (rework round 3, E1: only the admin's edit clears a mark, explicitly):
    // the rows with one and no other reason stay marked, on both sides alike.
    const late = await deps.db.all<BillingRow & { content_removed_at: number | null; sql_marked: number }>(
      `SELECT ${billingColumnsSql(deps.config, true)}, workspace.content_removed_at AS content_removed_at, ${CONTENT_REMOVED_SQL("workspace", true)} AS sql_marked FROM workspace WHERE workspace.trial_ends_at > workspace.content_removed_at AND workspace.granted_plan IS NULL AND workspace.subscription_status IS NULL`,
    );
    expect(late.length).toBeGreaterThan(0);
    for (const row of late) expect([row.sql_marked, contentRemovedOf(row)], JSON.stringify(row)).toEqual([1, row.content_removed_at]);
  });

  it("standingOf: a live subscription wins and the grant waits; every exemption wins over a grant; an ended one is the trial while it runs, else ended from the later end", () => {
    const base: BillingRow = { id: "ws_x", created_at: T0, trial: 1, admin: 0, own_allowance: null, customer: null, subscription: null, status: null, period_end: null, cancel_at: null, cancel_at_period_end: 0, ended_at: null, checkout_session: null, checkout_created_at: null, checkout_expires_at: null, checked_at: null, check_ok: null, confirmed_until: null, plan: null, checkout_plan: null, plan_column: null, plan_personal: null, trial_ends: null };
    const now = T0 + 10 * DAY;
    expect(standingOf({ ...base, granted_plan: "essentials", granted_until: null }, now)).toEqual({ kind: "granted", plan: "essentials", until: null });
    expect(standingOf({ ...base, granted_plan: "personal", granted_until: now + 1 }, now)).toEqual({ kind: "granted", plan: "personal", until: now + 1 });
    expect(standingOf({ ...base, status: "active", subscription: "sub_X", period_end: now + DAY, granted_plan: "essentials" }, now).kind).toBe("subscribed");
    // Exempt wins over a grant (rework A5): an allowance set by hand with no subscription, the admin's, made before billing.
    expect(standingOf({ ...base, own_allowance: 5, granted_plan: "personal" }, now).kind).toBe("exempt");
    expect(standingOf({ ...base, admin: 1, granted_plan: "personal" }, now).kind).toBe("exempt");
    expect(standingOf({ ...base, trial: 0, granted_plan: "essentials" }, now).kind).toBe("exempt");
    // An allowance set by hand after a subscription ended is an exemption too (rework round 6, M6), and wins over the grant.
    expect(standingOf({ ...base, own_allowance: 5, subscription: "sub_X", status: "canceled", ended_at: now - DAY, granted_plan: "personal" }, now).kind).toBe("exempt");
    // A grant's end exactly now: ended at that moment (A6).
    expect(standingOf({ ...base, granted_plan: "essentials", granted_until: now }, now).kind).toBe("trial");
    expect(standingOf({ ...base, granted_plan: "essentials", granted_until: now + 1 }, now).kind).toBe("granted");
    // Taken back (its end now) within the trial: the trial again, until its own end.
    expect(standingOf({ ...base, granted_plan: "essentials", granted_until: now }, now)).toEqual({ kind: "trial", endsAt: T0 + TRIAL_MS });
    // After the trial: ended from the later of the grant's end and the trial's.
    expect(standingOf({ ...base, granted_plan: "essentials", granted_until: now }, T0 + TRIAL_MS + 1)).toEqual({ kind: "ended", endedAt: T0 + TRIAL_MS });
    const late = T0 + 200 * DAY;
    expect(standingOf({ ...base, granted_plan: "essentials", granted_until: late }, late + 1)).toEqual({ kind: "ended", endedAt: late });
    // With a lapsed subscription too: the later of the two ends.
    expect(standingOf({ ...base, status: "canceled", subscription: "sub_X", ended_at: late - DAY, granted_plan: "essentials", granted_until: late }, late + 1)).toEqual({ kind: "ended", endedAt: late });
    expect(standingOf({ ...base, status: "canceled", subscription: "sub_X", ended_at: late + DAY, granted_plan: "essentials", granted_until: late }, late + 2 * DAY)).toEqual({ kind: "ended", endedAt: late + DAY });
    // A4, today's rule pinned (a decision for the owner): a grant that ended while the trial still runs
    // gives the trial's allowance back, so a workspace that grew under the grant is over until the trial
    // ends; once the trial ended, the plan's allowance as a lapsed subscription of it.
    const takenBack = { ...base, granted_plan: "essentials", granted_until: now };
    expect(allowanceOf(takenBack, null, now)).toBe(TRIAL_BYTES);
    expect(allowanceOf(takenBack, null, T0 + TRIAL_MS + 1)).toBe(PLAN_BYTES);
    expect(allowanceOf({ ...base, granted_plan: "personal", granted_until: now }, null, now)).toBe(TRIAL_BYTES);
    expect(allowanceOf({ ...base, granted_plan: "personal", granted_until: now }, null, T0 + TRIAL_MS + 1)).toBe(PERSONAL_BYTES);
    // A5: an exempt workspace's allowance is the site's, a grant or not.
    expect(allowanceOf({ ...base, admin: 1, granted_plan: "personal", granted_until: null }, 2_000_000_000, now)).toBe(2_000_000_000);
    expect(allowanceOf({ ...base, admin: 1, granted_plan: "personal", granted_until: null }, null, now)).toBeNull();
    // A row read without migration 0050's columns has no grant.
    expect(standingOf(base, now).kind).toBe("trial");
  });
});

describe("a granted plan is the plan, as a subscriber has it", () => {
  it("storage, connected computers, the web editors, the trial stamp and stamp_uploads, the line's switch and the brand: Essentials and Personal", SLOW, async () => {
    const s = await site();
    s.at(T0 + 120 * DAY); // the trial long over
    const a = s.a;
    const sa = await sessionOf(s.deps, a.userId);
    const me = async () => (await send(s.deps, "GET", "/api/v1/me", { token: a.token })).json;
    const lineLock = async () => (await send(s.deps, "GET", "/api/v1/workspace/credit-line", { headers: sa.headers })).json.locked;
    // The trial over: the trial's 100 MB, the stamp, no editor, read-only.
    expect((await usageOf(s.deps, a.workspaceId)).allowance).toBe(TRIAL_BYTES);
    expect((await me()).stamp_uploads).toBe(true);
    expect(await editorStanding(s.deps, a.workspaceId, true)).toBe("not_in_plan");
    await grant(s.deps, a.workspaceId, "essentials", null);
    expect((await usageOf(s.deps, a.workspaceId)).allowance).toBe(PLAN_BYTES);
    expect(await connectionLimitOf(s.deps, a.workspaceId)).toBe(3);
    expect(await editorStanding(s.deps, a.workspaceId, true)).toBe("allowed");
    expect((await me()).stamp_uploads).toBe(false);
    expect(await lineLock()).toBe(null);
    expect((await send(s.deps, "GET", "/api/v1/workspace/brand", { headers: sa.headers })).json.allowed).toBe(true);
    await grant(s.deps, a.workspaceId, "personal", s.now() + 30 * DAY);
    expect((await usageOf(s.deps, a.workspaceId)).allowance).toBe(PERSONAL_BYTES);
    expect(await connectionLimitOf(s.deps, a.workspaceId)).toBe(3);
    expect(await editorStanding(s.deps, a.workspaceId, true)).toBe("allowed");
    expect((await me()).stamp_uploads).toBe(false);
    expect(await lineLock()).toBe("personal");
    expect((await send(s.deps, "GET", "/api/v1/workspace/brand", { headers: sa.headers })).json.allowed).toBe(false);
    // A publish works while it lasts (read-only no more).
    const t = await publishedTour(s, a);
    expect((await visit(s.deps, `/t/${t.slug}`)).status).toBe(200);
  });

  it("the holder's billing answer for every granted state: never who gave it, nothing to pay, where it ends into", SLOW, async () => {
    const s = await site();
    // A session of the moment the clock says (sessions end: each read signs in afresh).
    const state = async () => (await send(s.deps, "GET", "/api/v1/billing", { headers: (await sessionOf(s.deps, s.a.userId)).headers })).json;
    s.at(T0 + 120 * DAY);
    await grant(s.deps, s.a.workspaceId, "essentials", null);
    const forever = await state();
    expect(forever).toMatchObject({ state: "granted", plan: "Mythicshot Essentials", granted_until: null, days_left: null, then: null, manage: false });
    expect(JSON.stringify(forever)).not.toMatch(/admin|usr_/);
    await grant(s.deps, s.a.workspaceId, "personal", s.now() + 9 * DAY);
    expect(await state()).toMatchObject({ state: "granted", plan: "Mythicshot Personal", days_left: 9, then: "read_only", trial_ends_at: null });
    // Within the trial: it ends into the trial, and says until when.
    s.at(T0 + 10 * DAY);
    await grant(s.deps, s.a.workspaceId, "essentials", T0 + 20 * DAY);
    expect(await state()).toMatchObject({ state: "granted", then: "trial", trial_ends_at: T0 + TRIAL_MS });
    // Ended long after the trial: ended, its links and removal dates, and the free plan's end.
    s.at(T0 + 120 * DAY);
    await grant(s.deps, s.a.workspaceId, "essentials", T0 + 110 * DAY);
    const ended = await state();
    expect(ended).toMatchObject({ state: "ended", ended_at: T0 + 110 * DAY, free_plan_ended_at: T0 + 110 * DAY, links_until: T0 + 140 * DAY });
    // A cancelled subscription with a free plan waiting: what follows it.
    await grant(s.deps, s.a.workspaceId, "essentials", s.now() + 300 * DAY);
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_W', stripe_subscription_id = 'sub_W', subscription_status = 'active', subscription_period_end = ?, subscription_cancel_at_period_end = 1, subscription_plan = 'monthly' WHERE id = ?", [s.now() + 10 * DAY, s.a.workspaceId]);
    expect(await state()).toMatchObject({ state: "ending", granted_after: { plan: "Mythicshot Essentials", until: s.now() + 300 * DAY } });
  });
});

/** A billing row on its trial with nothing else, for standingOf. */
const STANDING_BASE: BillingRow = { id: "ws_x", created_at: T0, trial: 1, admin: 0, own_allowance: null, customer: null, subscription: null, status: null, period_end: null, cancel_at: null, cancel_at_period_end: 0, ended_at: null, checkout_session: null, checkout_created_at: null, checkout_expires_at: null, checked_at: null, check_ok: null, confirmed_until: null, plan: null, checkout_plan: null, plan_column: null, plan_personal: null, trial_ends: null };

describe("the monitor's digest", () => {
  it("names a plan given for free while it lasts, and what the workspace is once it ended", () => {
    const row = { status: null, trial: 1, admin: 0, own_allowance: null, subscription: null, sub_plan: null };
    expect(planName({ ...row, granted_plan: "essentials", granted_until: null }, T0)).toBe("granted essentials");
    expect(planName({ ...row, granted_plan: "personal", granted_until: T0 + DAY }, T0)).toBe("granted personal");
    expect(planName({ ...row, granted_plan: "personal", granted_until: T0 }, T0)).toBe("trial");
    // A live subscription is named first, the grant waiting under it.
    expect(planName({ ...row, status: "active", sub_plan: "yearly", granted_plan: "essentials", granted_until: null }, T0)).toBe("yearly");
    // A free plan that ended once the trial was over: ended, as standingOf says (rework round 4, G5); during the trial: the trial.
    expect(planName({ ...row, granted_plan: "essentials", granted_until: T0 - DAY, trial_end: T0 - 2 * DAY }, T0)).toBe("ended");
    expect(standingOf({ ...STANDING_BASE, granted_plan: "essentials", granted_until: T0 - DAY, trial_ends: T0 - 2 * DAY }, T0).kind).toBe("ended");
    expect(planName({ ...row, granted_plan: "essentials", granted_until: T0 - DAY, trial_end: T0 + 2 * DAY }, T0)).toBe("trial");
    // A first payment that never went through (incomplete_expired) leaves it on its trial, as standingOf says (rework round 3, E6).
    expect(planName({ ...row, status: "incomplete_expired", subscription: "sub_x" }, T0)).toBe("trial");
    // An allowance with a subscription that never began counts as no subscription, the shared rule (round 5, J5), as standingOf says.
    expect(planName({ ...row, own_allowance: 5_000_000, status: "incomplete_expired", subscription: "sub_x" }, T0)).toBe("no plan");
    expect(standingOf({ ...STANDING_BASE, own_allowance: 5_000_000, status: "incomplete_expired", subscription: "sub_x" }, T0).kind).not.toBe("trial");
    // And with one that was canceled (rework round 6, M6): an allowance set by hand is no plan whatever the subscription's state.
    expect(planName({ ...row, own_allowance: 5_000_000, status: "canceled", subscription: "sub_x" }, T0)).toBe("no plan");
    expect(standingOf({ ...STANDING_BASE, status: "incomplete_expired", subscription: "sub_x" }, T0).kind).toBe("trial");
    expect(planName({ ...row, status: "canceled", subscription: "sub_x" }, T0)).toBe("ended");
    // A workspace that has everything is never named granted, as standingOf treats it (rework round 2, D12).
    for (const exempt of [{ trial: 0 }, { admin: 1 }, { own_allowance: 5000 }]) {
      expect(planName({ ...row, ...exempt, granted_plan: "essentials", granted_until: null }, T0), JSON.stringify(exempt)).toBe("no plan");
      expect(standingOf({ ...STANDING_BASE, ...(exempt.trial === 0 ? { trial: 0 } : {}), ...(exempt.admin === 1 ? { admin: 1 } : {}), ...(exempt.own_allowance !== undefined ? { own_allowance: 5000 } : {}), granted_plan: "essentials", granted_until: null }, T0).kind).toBe("exempt");
    }
  });

  it("names the plan of a new account as of the day the digest covers: a free plan that ended since is still that day's", SLOW, async () => {
    const { deps } = await makeDeps();
    withBilling(deps, BILLING_ALL);
    const day = Math.floor(T0 / DAY) * DAY;
    deps.now = () => day + DAY / 2;
    const a = await seedAccount(deps, { username: "dayone" });
    // Its free plan lasted through that day, and ended the day after; the digest is made two days later.
    await grant(deps, a.workspaceId, "personal", day + DAY + 3_600_000);
    deps.now = () => day + 3 * DAY;
    expect((await digestLines(deps, day)).newAccounts.map((n) => n.plan)).toEqual(["granted personal"]);
    // Its plan of the next day: none given any more, back on its trial.
    await grant(deps, a.workspaceId, "personal", day + 3_600_000);
    expect((await digestLines(deps, day)).newAccounts.map((n) => n.plan)).toEqual(["trial"]);
  });
});

describe("the removal clock with a granted plan", () => {
  it("a workspace whose plan lasts is never warned, taken down or removed, whatever its trial says, with BILLING_REMOVAL on", SLOW, async () => {
    const s = await site();
    const t = await publishedTour(s, s.a);
    await grant(s.deps, s.a.workspaceId, "essentials", null);
    await daily(s, at3(2, 1), at3(6, 30));
    expect(await warnings(s.deps, s.a.workspaceId)).toEqual([]);
    expect(mailsTo(s, s.a.email)).toEqual([]);
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(true);
    expect((await visit(s.deps, `/t/${t.slug}`)).status).toBe(200);
    expect(await audits(s.deps, s.a.workspaceId, "billing_removal_started")).toEqual([]);
  });

  it("taken back long after the trial: read-only at once, links up 30 days, the three warnings with the free plan's words, and the content removed only after them", SLOW, async () => {
    const s = await site();
    const t = await publishedTour(s, s.a);
    const back = at3(5, 1) + 3_600_000; // 1 June 2027, 04:00 UTC: the trial ended in April
    await grant(s.deps, s.a.workspaceId, "essentials", null, T0 + DAY);
    s.at(back);
    await grant(s.deps, s.a.workspaceId, "essentials", back, T0 + DAY);
    // Links up for 30 days from the end, then down.
    s.at(back + 29 * DAY);
    expect((await visit(s.deps, `/t/${t.slug}`)).status).toBe(200);
    s.at(back + 30 * DAY + 1);
    expect((await visit(s.deps, `/t/${t.slug}`)).status).toBe(404);
    // Nothing is removed before the 90 days and the three warnings: the sweep runs daily until the day before.
    const removal = Date.UTC(2027, 7, 31); // the first full UTC day after 90 days from 1 June
    await daily(s, at3(5, 2), removal - DAY + 3 * 3_600_000);
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(true);
    const sent = mailsTo(s, s.a.email);
    expect(sent.map((m) => m.subject)).toEqual(["Your Mythicshot content is removed in 30 days", "7 days left to keep your Mythicshot content", "Tomorrow your Mythicshot content is removed"]);
    expect(sent[0]!.text).toContain("Your free plan ended on 1 June 2027.");
    expect(sent[0]!.text).not.toContain("subscription");
    // On the removal day, with all three accepted for it: removed, the account kept.
    await daily(s, removal + 3 * 3_600_000, removal + 3 * 3_600_000);
    expect(await contentGone(s.deps, s.a.workspaceId)).toBe(true);
  });

  it("no warning, no removal: without the three warnings for this removal day nothing goes, and warnings sent for the trial's old day do not count", SLOW, async () => {
    const s = await site({ mail: false });
    await publishedTour(s, s.a);
    // The trial's three warnings went out on time (for the trial's removal day), then a grant came and was taken back.
    const sha = (await import("../src/removal-store.ts")).emailSha256;
    const email = await sha(s.a.email);
    for (const [stage, at] of [[30, at3(2, 12)], [7, at3(3, 4)], [1, at3(3, 10)]] as const) {
      await s.deps.db.run("INSERT INTO billing_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [s.a.workspaceId, Date.UTC(2027, 3, 11), stage, email, at, at, Date.UTC(2027, 3, 11)]);
    }
    await grant(s.deps, s.a.workspaceId, "essentials", at3(3, 9));
    // Mail off: no new warning can go, so nothing is ever removed, months later.
    await daily(s, at3(3, 11), at3(10, 30));
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(true);
    expect(await audits(s.deps, s.a.workspaceId, "billing_removal_started")).toEqual([]);
  });

  it("the billing-prices check and the price comparison never see a granted workspace", SLOW, async () => {
    const s = await site();
    await grant(s.deps, s.a.workspaceId, "essentials", null);
    const summary = await billingSweep(s.deps, { removal: true });
    expect(summary.pricesChecked).toBe(0);
    expect(await s.deps.db.all("SELECT 1 FROM audit WHERE event = 'billing_price_mismatch'")).toEqual([]);
    // The grant writes no price, Stripe or allowance column.
    const row = await s.deps.db.first<Record<string, unknown>>("SELECT stripe_customer_id, stripe_subscription_id, subscription_status, subscription_price_id, subscription_amount, storage_allowance_bytes FROM workspace WHERE id = ?", [s.a.workspaceId]);
    expect(Object.values(row!).every((v) => v === null)).toBe(true);
  });
});

describe("a database migration 0050 has not reached yet", () => {
  it("serves pages, the billing answer, /me and uploads as before, with no error; the migration then finds every row as it was", SLOW, async () => {
    const before = await makeDepsBefore((n) => n < "0050");
    const { deps } = before;
    deps.now = () => T0;
    withBilling(deps);
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    const sa = await sessionOf(deps, a.userId);
    expect((await send(deps, "GET", "/api/v1/billing", { headers: sa.headers })).json.state).toBe("trial");
    expect((await send(deps, "GET", "/api/v1/me", { token: a.token })).json.stamp_uploads).toBe(true);
    expect((await usageOf(deps, a.workspaceId)).allowance).toBe(TRIAL_BYTES);
    const s = { deps, now: () => T0, at: () => T0 } as unknown as Parameters<typeof publishedTour>[0];
    const t = await publishedTour(s, a);
    expect((await visit(deps, `/t/${t.slug}`)).status).toBe(200);
    const rows = await deps.db.all(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace ORDER BY workspace.id`);
    expect(await before.migrate()).toEqual(AFTER_0043.filter((n) => n >= "0050"));
    expect(await deps.db.all(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace ORDER BY workspace.id`)).toEqual(rows);
  });
});
