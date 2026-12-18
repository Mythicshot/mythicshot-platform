// The database measurement (scripts/measure-db.ts): its seeded generator, the profiles and
// their checks, the plan that covers every table, the arithmetic of the projection and the
// command line. The fill itself is checked on a small database in a temp folder: every row
// it writes passes the schema's own checks and triggers, and two fills give the same rows.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { NodeDb } from "../src/node/db.ts";
import { migrate } from "../src/node/migrate.ts";
import {
  D1_LIMIT_BYTES,
  HEAVY_DEFAULT_SIZES,
  PROFILES,
  TABLE_PLAN,
  bytesAt,
  checkProfile,
  hash32,
  makeRng,
  marginal,
  mergeProfile,
  monthsHeld,
  parseArgs,
  perWorkspace,
  profileFromJson,
  project,
  rowsAt,
  shareOf,
  sizesFor,
  workspacesThatFit,
} from "../scripts/measure-db-model.ts";
import { analyse, fill, freshDb, makeManifest, measure, workspaceSeed } from "../scripts/measure-db.ts";

const MIGRATIONS = fileURLToPath(new URL("../migrations/", import.meta.url));
const made: string[] = [];
afterAll(() => {
  for (const d of made) rmSync(d, { recursive: true, force: true });
});

function tempDir(): string {
  const d = mkdtempSync(join(tmpdir(), "measure-db-test-"));
  made.push(d);
  return d;
}

describe("the seeded generator", () => {
  it("gives the same numbers for the same seed and different ones for another", () => {
    const a = makeRng(42);
    const b = makeRng(42);
    const c = makeRng(43);
    const xs = Array.from({ length: 20 }, () => a.next());
    expect(Array.from({ length: 20 }, () => b.next())).toEqual(xs);
    expect(Array.from({ length: 20 }, () => c.next())).not.toEqual(xs);
    for (const x of xs) expect(x >= 0 && x < 1).toBe(true);
  });

  it("makes ids of the alphabets and lengths asked for", () => {
    const r = makeRng(7);
    expect(r.hex(24)).toMatch(/^[0-9a-f]{24}$/);
    expect(r.b32(20)).toMatch(/^[a-z2-7]{20}$/);
    expect(r.alnum(14)).toMatch(/^[A-Za-z0-9]{14}$/);
    for (let i = 0; i < 200; i++) {
      const n = r.int(3, 9);
      expect(n >= 3 && n <= 9 && Number.isInteger(n)).toBe(true);
    }
  });

  it("draws counts whose average is the mean, for small and large means", () => {
    const r = makeRng(1);
    for (const mean of [0, 0.05, 0.6, 4, 14, 120]) {
      let sum = 0;
      const n = 20_000;
      for (let i = 0; i < n; i++) sum += r.count(mean);
      expect(Math.abs(sum / n - mean)).toBeLessThan(Math.max(0.02, mean * 0.03));
    }
  });

  it("spreads lengths around the mean and writes filler of about that length", () => {
    const r = makeRng(3);
    let sum = 0;
    for (let i = 0; i < 10_000; i++) {
      const l = r.around(100);
      expect(l >= 50 && l <= 150).toBe(true);
      sum += l;
    }
    expect(Math.abs(sum / 10_000 - 100)).toBeLessThan(2);
    const text = r.words(60);
    expect(text.length).toBeGreaterThan(50);
    expect(text.length).toBeLessThanOrEqual(60);
    expect(r.around(0.2, 1)).toBe(1);
  });

  it("hashes texts to seeds, the same text to the same seed", () => {
    expect(hash32("typical/12")).toBe(hash32("typical/12"));
    expect(hash32("typical/12")).not.toBe(hash32("typical/13"));
  });
});

describe("the profiles", () => {
  it("has three built-in profiles that pass their own checks, light below typical below heavy", () => {
    for (const p of Object.values(PROFILES)) expect(checkProfile({ ...p })).toEqual(p);
    expect(PROFILES.light.tours).toBeLessThan(PROFILES.typical.tours);
    expect(PROFILES.typical.tours).toBeLessThan(PROFILES.heavy.tours);
    expect(PROFILES.light.images).toBeLessThan(PROFILES.heavy.images);
  });

  it("merges an override over a base and names it", () => {
    const p = mergeProfile(PROFILES.typical, { tours: 9, payingShare: 0.5 });
    expect(p.tours).toBe(9);
    expect(p.payingShare).toBe(0.5);
    expect(p.images).toBe(PROFILES.typical.images);
    expect(p.name).toBe("typical+custom");
    expect(PROFILES.typical.tours).toBe(6);
  });

  it("refuses unknown fields, negative numbers, shares above 1, more than the app allows and a second account", () => {
    expect(() => mergeProfile(PROFILES.typical, { tourz: 3 })).toThrow("unknown field tourz");
    expect(() => mergeProfile(PROFILES.typical, { tours: -1 })).toThrow("tours must be a number from 0 up");
    expect(() => mergeProfile(PROFILES.typical, { tours: "3" })).toThrow("tours must be a number");
    expect(() => mergeProfile(PROFILES.typical, { payingShare: 1.5 })).toThrow("payingShare is a share");
    expect(() => mergeProfile(PROFILES.typical, { stepsPerChapter: 500 })).toThrow("more than the app allows");
    expect(() => mergeProfile(PROFILES.typical, { usersPerWorkspace: 3 })).toThrow("exactly one account");
  });

  it("reads a profile file that extends a built-in one", () => {
    const p = profileFromJson(JSON.stringify({ extends: "light", name: "tiny", tours: 1 }));
    expect(p.name).toBe("tiny");
    expect(p.tours).toBe(1);
    expect(p.images).toBe(PROFILES.light.images);
    expect(profileFromJson("{}").images).toBe(PROFILES.typical.images);
    expect(() => profileFromJson("[1]")).toThrow("one JSON object");
    expect(() => profileFromJson("nope")).toThrow("not JSON");
    expect(() => profileFromJson(JSON.stringify({ extends: "huge" }))).toThrow("extends must be");
    expect(() => profileFromJson(JSON.stringify({ name: "bad name!" }))).toThrow("name must be");
  });
});

describe("the plan of the tables", () => {
  it("names every table of the migrated schema exactly once, and no other", async () => {
    const dir = tempDir();
    const db = new NodeDb(join(dir, "plan.sqlite"));
    await migrate(db, MIGRATIONS);
    const tables = db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all().map((r) => String(r.name));
    db.close();
    expect(Object.keys(TABLE_PLAN).sort()).toEqual(tables);
    for (const plan of Object.values(TABLE_PLAN)) {
      expect(plan.why.length).toBeGreaterThan(10);
      if (plan.kind === "window") expect(plan.windowDays).toBeGreaterThan(0);
    }
  });

  it("holds all months for a table that grows, only its window for a swept one, none for the rest", () => {
    expect(monthsHeld(TABLE_PLAN.audit, 12)).toBe(12);
    expect(monthsHeld(TABLE_PLAN.session, 12)).toBe(3);
    expect(monthsHeld(TABLE_PLAN.session, 1)).toBe(1);
    expect(monthsHeld(TABLE_PLAN.rate_counter, 36)).toBeCloseTo(1 / 30);
    expect(monthsHeld(TABLE_PLAN.tour, 12)).toBe(0);
  });
});

describe("the arithmetic", () => {
  it("takes the fixed overhead off before dividing by the workspaces", () => {
    expect(perWorkspace(1_100_000, 100_000, 10)).toBe(100_000);
    expect(() => perWorkspace(1, 0, 0)).toThrow("no workspaces");
  });

  it("finds the cost of one more workspace from two sizes", () => {
    expect(marginal({ workspaces: 100, bytes: 2_000_000 }, { workspaces: 1_000, bytes: 11_000_000 })).toBe(10_000);
    expect(() => marginal({ workspaces: 5, bytes: 1 }, { workspaces: 5, bytes: 2 })).toThrow("must differ");
  });

  it("projects to 50,000 workspaces and the share of the 10 GB limit", () => {
    const at = project(700_000, 200_000, 50_000);
    expect(at).toBe(10_000_700_000);
    expect(shareOf(at)).toBeCloseTo(1.00007);
    expect(shareOf(D1_LIMIT_BYTES / 4)).toBe(0.25);
    expect(workspacesThatFit(700_000, 200_000)).toBe(49_996);
    expect(workspacesThatFit(0, 0)).toBe(Infinity);
  });

  it("scales only the time-made rows of a growing table with the months, and a swept one only up to its window", () => {
    const rc = (fixed: number, time: number, ghost = 0) => ({ fixed, time, ghost });
    expect(rowsAt(rc(10, 120), TABLE_PLAN.audit, 12, 36)).toBe(370);
    expect(rowsAt(rc(10, 120), TABLE_PLAN.audit, 12, 12)).toBe(130);
    expect(rowsAt(rc(0, 40), TABLE_PLAN.session, 12, 36)).toBe(40);
    expect(rowsAt(rc(0, 40), TABLE_PLAN.session, 1, 36)).toBe(120);
    expect(rowsAt(rc(5, 0), TABLE_PLAN.tour, 12, 36)).toBe(5);
    // What deleted accounts left grows with the square of the months: more of them, each older.
    expect(rowsAt(rc(0, 0, 100), TABLE_PLAN.audit, 12, 36)).toBe(900);
    expect(rowsAt(rc(0, 0, 100), TABLE_PLAN.stripe_event, 12, 6)).toBe(25);
    expect(bytesAt(1_000, 10, 30)).toBe(3_000);
    expect(bytesAt(4_096, 0, 0)).toBe(4_096);
  });
});

describe("the fill", () => {
  /** A profile that has a little of everything, so every table the fill writes gets rows from a few workspaces. */
  const everything = mergeProfile(PROFILES.typical, {
    publishedShare: 1, restrictedTourShare: 0.5, emailChangeShare: 1, payingShare: 1, storageMailShare: 1, billingWarningShare: 1, openUploadShare: 1,
    activeDayShare: 1, restrictedItemShare: 0.5, viewerSignInsPerMonth: 60, signInsPerMonth: 60, tokenRevokesPerMonth: 1, tours: 2, images: 3, clips: 2,
  }, "everything");

  async function filled(workspaces: number, seed = 1, churn = 0) {
    const dir = tempDir();
    const { db, path } = await freshDb(dir, "fill.sqlite");
    const rows = fill(db, everything, workspaces, 12, seed, { churn });
    return { db, path, rows };
  }

  const countOf = (db: NodeDb, table: string) => Number((db.raw.prepare(`SELECT count(*) AS n FROM "${table}"`).get() as { n: number }).n);

  it("writes rows that pass every check, trigger and foreign key of the schema, in every table but the transient ones", async () => {
    const { db, rows } = await filled(6);
    expect(db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    for (const [table, plan] of Object.entries(TABLE_PLAN)) {
      const n = countOf(db, table);
      if (plan.kind === "transient") expect(n, table).toBe(0);
      else expect(n, table).toBeGreaterThan(0);
      // Rows a migration writes, not the fill: the runner's own, the key of 0011 and the audit counter of 0050.
      if (table !== "_migrations" && table !== "connect_key" && table !== "audit_seq") {
        const counted = rows.get(table) ?? { fixed: 0, time: 0, ghost: 0 };
        expect(counted.fixed + counted.time + counted.ghost, table).toBe(n);
      }
    }
    // Deleted accounts leave audit lines and payment notices behind, and nothing else.
    for (const [table, c] of rows) if (c.ghost > 0) expect(["audit", "stripe_event"], table).toContain(table);
    expect(rows.get("audit")?.ghost).toBeGreaterThan(0);
    expect(rows.get("stripe_event")?.ghost).toBeGreaterThan(0);
    // One account per workspace, as the schema wants; every published restricted tour holds the stub only.
    expect(db.raw.prepare("SELECT count(*) AS n FROM user").get()).toEqual({ n: 6 });
    const stubs = db.raw.prepare("SELECT count(*) AS n FROM snapshot s JOIN tour t ON t.id = s.tour_id WHERE t.access <> 'public' AND (s.data <> '{\"restricted\":true}' OR s.private_data IS NULL)").get();
    expect(stubs).toEqual({ n: 0 });
    db.close();
  });

  /**
   * Columns no row of the fill sets, each with why: the app writes them only in a moment the
   * fill does not stand in (a replaced chapter, an admin's allowance, a cancelled plan), or they
   * are left from older versions. A column added to the schema that the fill does not write
   * fails the test below until it is written or named here.
   */
  const STAYS_NULL = new Set([
    "tour.end_text", "tour.end_button_label", "tour.end_button_url", // the version 1 end card, before end_card JSON
    "tour.access_set_by", // set only when a token states the access at a first publish over the API
    "session.first_landing", // set only on the session a sign-up made with SIGNUP_NEXT_URL and terms, until it agrees to them (migration 0046)
    "chapter.uploaded_version", // the revision a commit made, written by the commit's own batch (migration 0048); the fill writes its chapters by hand, as a version before it did
    "chapter.description", "chapter.revision", "chapter.replaced_version", "chapter.replaced_from", // set by a replace of a chapter
    "step.caption", // the version 1 caption; no current writer
    "replaced_object.pending_bytes", // a picture the web editor is storing at this very moment (migration 0042)
    "workspace.storage_allowance_bytes", // an admin's allowance for one workspace
    "workspace.subscription_cancel_at", "workspace.subscription_ended_at", // a cancelled plan
    "workspace.checkout_session_id", "workspace.checkout_created_at", // cleared once the checkout is linked
    "workspace.plan_change", // a plan change in hand (migration 0051): one small JSON value on a workspace whose Personal subscriber asked for a preview, as rare as a change of plan
    "upload.tour_id", "upload.logo_key", "upload.logo_bytes", "upload.closing_at", "upload.replaces_chapter_id", "upload.base_revision", "upload.logo_declared_bytes", // an open upload of a new tour without a logo
    "billing_warning.export_hold_since", // a download that held a removal back
    "direct_put.landed_at", "direct_put.landed_by", "direct_put.deleted_at", "direct_put.removed_at", "direct_put.checking_until", // the upload addresses of an open upload's steps still to come: live, neither used nor cleaned yet
  ]);

  it("sets the Personal plan's columns (migration 0030) in every fill of four workspaces, whatever the seed", async () => {
    for (const seed of [1, 2, 3, 99]) {
      const { db } = await filled(4, seed);
      const n = (q: string) => Number((db.raw.prepare(q).get() as { n: number }).n);
      expect(n("SELECT count(*) AS n FROM workspace WHERE subscription_plan_personal = 1 AND subscription_plan IS NULL"), String(seed)).toBeGreaterThan(0);
      expect(n("SELECT count(*) AS n FROM stripe_checkout WHERE plan_personal = 1 AND plan IS NULL"), String(seed)).toBeGreaterThan(0);
      db.close();
    }
  });

  it("sets every column of every table it fills in at least one row, or names why not", async () => {
    const { db } = await filled(12);
    const missing: string[] = [];
    for (const [table, plan] of Object.entries(TABLE_PLAN)) {
      if (plan.kind === "transient") continue;
      const cols = (db.raw.prepare(`SELECT name FROM pragma_table_info('${table}')`).all() as { name: string }[]).map((c) => c.name);
      for (const col of cols) {
        if (STAYS_NULL.has(`${table}.${col}`)) continue;
        const set = Number((db.raw.prepare(`SELECT count(*) AS n FROM "${table}" WHERE "${col}" IS NOT NULL`).get() as { n: number }).n);
        if (set === 0) missing.push(`${table}.${col}`);
      }
    }
    db.close();
    expect(missing, "columns no row sets: write them in scripts/measure-db.ts or name them in STAYS_NULL with why").toEqual([]);
  });

  it("is told of every place the app writes an audit line, so the profile is reviewed when one is added", async () => {
    const { readdirSync, readFileSync } = await import("node:fs");
    const root = fileURLToPath(new URL("../src/", import.meta.url));
    let calls = 0;
    const walk = (dir: string) => {
      for (const e of readdirSync(dir, { withFileTypes: true })) {
        const p = join(dir, e.name);
        if (e.isDirectory()) walk(p);
        else if (e.name.endsWith(".ts")) calls += (readFileSync(p, "utf8").match(/auditStatement\(/g) ?? []).length - (readFileSync(p, "utf8").match(/function auditStatement\(/g) ?? []).length;
      }
    };
    walk(root);
    // 54: mail_not_sent (a promised mail the server did not take) is new, only on a failed send and at most one per mail the caps allow, so the profiles need no rate of their own for it; the two claim clearings now share one statement (clearOldClaims), with the same rows.
    // 57: the audit trim's audit_trimmed (one row per run that deleted anything) and the hold's audit_hold_on and audit_hold_off (an operator's command each), all rarer than a day's sign-ins, so the profiles need no rate of their own for them either.
    // 58: the credit line's switch, credit_line_changed (src/credit.ts), one row per change a person makes on the Settings page; scripts/measure-db.ts writes it for every fifth workspace, rarer than a day's sign-ins.
    // 61: the workspace's brand, brand_changed, brand_logo_set and brand_logo_removed (src/workspace-brand.ts), one row per change a person makes on the Settings page; scripts/measure-db.ts writes the first two for every fifth workspace, and a removal is rarer still.
    // 62: the own stamp, brand_stamp_changed (src/workspace-brand.ts), one row per change of its choice or corner on the Settings page; scripts/measure-db.ts writes it for the same fifth of the workspaces, a one-off change too.
    // 65: the scheduled jobs card (src/jobs.ts): job_schedule_changed, job_paused and job_resumed (one statement) and job_run_queued and job_trial_queued (one statement), an admin's own changes on the Admin page, rarer than a day's sign-ins, so the profiles need no rate of their own for them.
    // 66: jobs_started (src/jobs.ts), once per site; 67: jobs_stopped, an operator's command, rarer still.
    // 68: billing_price_mismatch (src/billing.ts), once per price that differs from what was shown or stored: rare, a site's mistake in Stripe; scripts/measure-db.ts writes none.
    // 69 and 70: open sign-up (src/signup.ts): signup_completed and the new account's signin, one pair per account made, as an accepted invite's pair; rarer than a day's sign-ins, so the profiles need no rate of their own.
    // 71: billing_content_removed (src/account-removal.ts), once per workspace whose content the billing sweep removed, as rare as a removal; scripts/measure-db.ts writes none.
    // 72 and 73: the sweep's own account_enabled at the end of a content removal, and an admin's account_disabled during one (src/account-removal.ts), as rare as the removal; scripts/measure-db.ts writes none.
    // 79: the admin's edits of one workspace (src/admin-edit.ts): plan_granted, trial_end_set, workspace_renamed and username_changed, one row per change an admin makes on the Admin page, rarer than a day's sign-ins, so the profiles need no rate of their own for them; scripts/measure-db.ts writes one plan_granted.
    // 83: the gaps the audit record closes (Part 2c of the admin edits): account_delete_started (src/account-removal.ts), once per delete an admin starts; terms_published (src/terms.ts), once per version the operator publishes; and the server command's rows (src/node/admin.ts: safety_copy_forgotten, and one shared statement for buckets_checked, files_copied and mail_check_sent), an operator's commands, all rarer than a day's sign-ins, so the profiles need no rate of their own; scripts/measure-db.ts writes none.
    // 87: content_mark_cleared (src/billing-sweep.ts, rework round 4 H3), once per workspace whose stale removal mark the sweep clears; warning_cycle_restarted (src/billing-sweep.ts, round 5 K1), once per workspace whose cycle of warnings went stale (the sweep missed more than 14 days); and billing_cancelled_for_deletion for a subscription Stripe no longer has (src/billing.ts, round 5 K2), once per such delete: all rarer than a day's sign-ins, so the profiles need no rate of their own, and scripts/measure-db.ts writes none. The fourth is no new line: auditStatement calls itself once (src/audit.ts) to build the row of a token's owner (round 4 H1). Reviewed with it: the lines the script writes now carry what the app records (a warning's named day, the admin's actor, a token's change under its owner's account).
    // 89: billing_warning_sent with cleared_by_edit (src/billing-sweep.ts, rework round 6 M1), written only when an admin's edit lands while that warning's mail is being sent, as rare as a race; and billing_invoices_voided (src/billing.ts, round 6 N4), one row per delete that voided open invoices, as rare as a delete of a paying account. Neither needs a profile rate, and scripts/measure-db.ts writes neither. billing_checkout_expired (round 6 N4) shares the one statement of a checkout's settling with billing_cancelled_for_deletion, so it adds no call: one row per open checkout a delete expired, rarer still.
    // 91 (rework round 7, Q1 and Q3): no new event. A checkout's settling writes what it did and what it read in two
    // statements (one more call), and a cancel whose stored state changed meanwhile is recorded on its own with
    // record_changed (one more): both as rare as a delete, so the profiles need no rate and scripts/measure-db.ts writes neither.
    // 92 (0.1.119): action_started (src/billing.ts, startedRow), the "about to do this" row before a delete asks Stripe to cancel, expire or void, one per such step, as rare as a delete of a paying account; the command line's files-copy writes it through its shared statement (recordServerRow), no call more. No profile rate, and scripts/measure-db.ts writes none.
    // 105 (Plan 14 sandbox fixes rework 2, m-B 1): billing_answer_refused with plan_change_day written by the settling of
    // a stale claim (src/plan-change-down-rules.ts) when Stripe refuses the day's preview, as rare as a key without the
    // Invoices permission; no profile rate.
    // 104 (Plan 14 activation rework 1, item 5): billing_answer_refused written in two forms (src/billing.ts,
    // refusedNoticeRows): with the notice's kind, and the plain row only when the audit record refuses that one. One row
    // either way, as rare as a refused answer; no profile rate.
    // 103 (Plan 14 step 3, rework round 2): action_started before the release on the day of the move
    // (src/plan-change-down-rules.ts), and plan_change_undone for an undo found applied on resend (src/plan-change-down.ts):
    // one per move down at most, rarer than a day's sign-ins, no profile rate.
    // 106 (Plan 22): the ideas board's admin changes (src/ideas.ts, one shared statement for its seven events), only on an
    // install with IDEAS_BOARD=on and as rare as an admin's review, so no profile rate, and scripts/measure-db.ts writes none.
    // 101 (Plan 14 step 3, rework 8): plan_change_outcome paid_unapplied with at_deletion (src/billing.ts), when a delete
    // finds a change's invoice paid, as rare as a delete during a bank approval that went through.
    // 100 (Plan 14 step 3): plan_change_requested and plan_change_undone (src/plan-change-down.ts), the move down's
    // plan_change_outcome (src/plan-change-down-rules.ts, one shared statement) and plan_change_cleared for a move down
    // (src/node/admin.ts), one or two rows per move to Personal a subscriber schedules or undoes, rarer than a day's
    // sign-ins: no profile rate, and scripts/measure-db.ts writes none.
    // 96 (Plan 14, merge gate B5): billing_invoices_voided for a plan change's own invoice at a delete (src/billing.ts, voidPlanChangeInvoice), as rare as a delete during a bank approval.
    // 95 (Plan 14, rework round 4): plan_change_cleared (src/node/admin.ts), an operator's command, rarest of all.
    // 94 (Plan 14): plan_change_requested (src/plan-change.ts) and plan_change_outcome (src/plan-change-rules.ts, one
    // shared statement), one pair or so per change of plan a subscriber confirms, rarer than a day's sign-ins: no profile
    // rate, and scripts/measure-db.ts writes neither.
    expect(calls, "the number of auditStatement( calls in src/ changed: review the audit lines scripts/measure-db.ts writes and the profiles' rates, then update this number").toBe(106); // +1: deletion_notice_not_sent (src/deletion-notice.ts), written only when a notice fails, so no profile rate; +1: +1: connection_refused for the limit's backstop (src/connect.ts), as rare as a race, so no profile rate; +1: direct_put_unreadable (src/direct-record.ts), written only for a row hand-written SQL made, so no profile rate
  });

  it("deletes and makes again the tours of a share of the workspaces with --churn, and the rows still pass every check", async () => {
    const plain = await filled(10);
    const churned = await filled(10, 1, 0.5);
    expect(churned.db.raw.prepare("PRAGMA foreign_key_check").all()).toEqual([]);
    // The same workspaces and the same lines of the audit record; other tours.
    expect(countOf(churned.db, "user")).toBe(countOf(plain.db, "user"));
    expect(countOf(churned.db, "audit")).toBe(countOf(plain.db, "audit"));
    const ids = (db: NodeDb) => JSON.stringify(db.raw.prepare("SELECT id FROM tour ORDER BY id").all());
    expect(ids(churned.db)).not.toBe(ids(plain.db));
    for (const t of ["tour", "step", "snapshot"]) expect(churned.rows.get(t)?.fixed, t).toBe(countOf(churned.db, t));
    plain.db.close();
    churned.db.close();
  });

  it("gives the same rows for the same seed, and other rows for another seed", async () => {
    const dump = (db: NodeDb) =>
      (db.raw.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT IN ('_migrations', 'connect_key') AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as { name: string }[])
        .map((t) => `${t.name}\n${JSON.stringify(db.raw.prepare(`SELECT * FROM "${t.name}" ORDER BY rowid`).all())}`)
        .join("\n");
    const a = await filled(3);
    const b = await filled(3);
    const c = await filled(3, 2);
    expect(dump(a.db)).toBe(dump(b.db));
    expect(dump(a.db)).not.toBe(dump(c.db));
    for (const x of [a, b, c]) x.db.close();
  });

  it("gives every workspace of a run its own seed", () => {
    const seeds = new Set(Array.from({ length: 100_000 }, (_, i) => workspaceSeed(1, "typical", 12, i)));
    expect(seeds.size).toBe(100_000);
  });

  it("leaves the system's random numbers as they were", async () => {
    const before = crypto.getRandomValues;
    const { db } = await filled(1);
    db.close();
    expect(crypto.getRandomValues).toBe(before);
    const x = crypto.getRandomValues(new Uint8Array(16));
    const y = crypto.getRandomValues(new Uint8Array(16));
    expect(x).not.toEqual(y);
  });

  it("makes manifests the app's own check accepts", () => {
    const r = makeRng(5);
    for (const p of Object.values(PROFILES)) {
      for (let i = 0; i < 20; i++) {
        const m = makeManifest(r, p, "A tour", 1 + (i % 7), i % 2 === 0);
        expect(m.steps.length).toBe(1 + (i % 7));
      }
    }
  });

  it("measures the file as the fill left it and after a VACUUM, with every table's bytes", async () => {
    const { db, path } = await filled(4, 1, 0.5);
    const live = measure(db, path, { vacuum: false });
    const vacuumed = measure(db, path, { vacuum: true });
    db.close();
    for (const m of [live, vacuumed]) {
      expect(m.fileBytes).toBe(m.pageSize * m.pageCount);
      expect(m.tables.map((t) => t.table).sort()).toEqual(Object.keys(TABLE_PLAN).sort());
      const counted = m.tables.reduce((s, t) => s + t.bytes, 0) + m.schemaBytes + m.freePages * m.pageSize;
      expect(counted).toBe(m.fileBytes);
    }
    expect(vacuumed.freePages).toBe(0);
    expect(live.vacuumed).toBe(false);
    expect(vacuumed.vacuumed).toBe(true);
    // Indexes on random keys are not full until a VACUUM packs them.
    expect(vacuumed.fileBytes).toBeLessThan(live.fileBytes);
  });
});

describe("the analysis", () => {
  const measured = (workspaces: number, bytes: number, auditBytes: number, auditRows: number, vacuumed: boolean) => ({
    fileBytes: bytes, pageSize: 4096, pageCount: bytes / 4096, freePages: 0, method: "dbstat" as const, schemaBytes: 4096, vacuumed,
    tables: [
      { table: "audit", rows: auditRows, tableBytes: auditBytes, indexBytes: 0, bytes: auditBytes, pages: 0 },
      { table: "tour", rows: workspaces, tableBytes: bytes - auditBytes - 4096, indexBytes: 0, bytes: bytes - auditBytes - 4096, pages: 0 },
    ],
  });
  /** One size: the live file 25% larger than the vacuumed one. */
  const size = (workspaces: number, bytes: number, auditBytes: number, auditRows: number, ghostRows = 0) => ({
    workspaces,
    seconds: { fill: 0, measure: 0 },
    rows: { audit: { fixed: 0, time: auditRows - ghostRows, ghost: ghostRows }, tour: { fixed: workspaces, time: 0, ghost: 0 } },
    live: measured(workspaces, bytes * 1.25, auditBytes * 1.25, auditRows, false),
    vacuumed: measured(workspaces, bytes, auditBytes, auditRows, true),
  });

  it("projects from the slope of the two largest sizes, the live file as the headline, and grows the audit record with the months", () => {
    const r = analyse(PROFILES.typical, [size(1_000, 200_704_000, 50_000_000, 300_000), size(100, 20_704_000, 5_000_000, 30_000)], { live: 880_000, vacuumed: 704_000 }, 12, false);
    expect(r.sizes.map((s) => s.workspaces)).toEqual([100, 1_000]);
    const v = r.vacuumed;
    expect(v.marginalPerWorkspace).toBe(200_000);
    expect(v.interceptBytes).toBe(704_000);
    expect(v.bytesPerWorkspace).toBe(200_000);
    expect(v.projected).toBe(10_000_704_000);
    expect(v.share).toBeCloseTo(1.0000704);
    const audit = v.time.find((t) => t.table === "audit");
    expect(audit?.perWorkspace["12"]).toBe(50_000);
    expect(audit?.perWorkspace["36"]).toBe(150_000);
    expect(v.totalAt["36"] - v.totalAt["12"]).toBe(100_000 * 50_000);
    expect(v.tables[0].table).toBe("tour");
    // The live file is the basis of the headline.
    expect(r.live.marginalPerWorkspace).toBe(250_000);
    expect(r.live.projected).toBe(12_500_880_000);
    expect(r.live.bytesPerWorkspace).toBe(250_000);
  });

  it("grows what deleted accounts left with the square of the months", () => {
    const r = analyse(PROFILES.typical, [size(100, 20_704_000, 6_000_000, 30_000, 10_000), size(1_000, 200_704_000, 60_000_000, 300_000, 100_000)], { live: 704_000, vacuumed: 704_000 }, 12, false);
    const audit = r.vacuumed.time.find((t) => t.table === "audit");
    // 200 time rows and 100 ghost rows per workspace at 12 months, 200 bytes a row: 36 months is 600 + 900 rows.
    expect(audit?.perWorkspace["12"]).toBe(60_000);
    expect(audit?.perWorkspace["36"]).toBe(300_000);
  });
});

describe("the command line", () => {
  const noFile = () => {
    throw new Error("no file");
  };

  it("has defaults: three sizes, three profiles, 12 months, files removed", () => {
    const o = parseArgs([], noFile);
    expect(o.sizes).toEqual([100, 1_000, 10_000]);
    expect(o.profiles.map((p) => p.name)).toEqual(["light", "typical", "heavy"]);
    expect(o.months).toBe(12);
    expect(o.keep).toBe(false);
    expect(o.sizesGiven).toBe(false);
  });

  it("reads sizes, profiles, months, seed, writes and keep", () => {
    const o = parseArgs(["--sizes", "1000,10,10", "--profiles", "typical", "--months", "36", "--seed", "9", "--writes", "0", "--keep"], noFile);
    expect(o.sizes).toEqual([10, 1_000]);
    expect(o.profiles.map((p) => p.name)).toEqual(["typical"]);
    expect(o.months).toBe(36);
    expect(o.seed).toBe(9);
    expect(o.writes).toBe(0);
    expect(o.keep).toBe(true);
    expect(o.churn).toBe(0);
    expect(parseArgs(["--churn", "0.3"], noFile).churn).toBe(0.3);
    expect(parseArgs(["--churn", "1"], noFile).churn).toBe(1);
    expect(() => parseArgs(["--churn", "1.5"], noFile)).toThrow("not a share");
    expect(() => parseArgs(["--churn", "lots"], noFile)).toThrow("not a share");
  });

  it("keeps the sign-in rates within what the session rules need", () => {
    // A session slides for 30 days and ends at 90, and the desktop app uses a token: well under one sign-in a week.
    expect(PROFILES.typical.signInsPerMonth).toBe(1.5);
    for (const p of Object.values(PROFILES)) expect(p.signInsPerMonth).toBeLessThan(4.5);
    expect(PROFILES.light.signInsPerMonth).toBeLessThan(PROFILES.typical.signInsPerMonth);
    expect(PROFILES.heavy.signInsPerMonth).toBeGreaterThan(PROFILES.typical.signInsPerMonth);
    for (const p of Object.values(PROFILES)) expect(p.noticesPerRenewal).toBe(2);
  });

  it("runs a profile file alone, or after the named ones", () => {
    const read = () => JSON.stringify({ name: "mine", extends: "heavy", tours: 3 });
    expect(parseArgs(["--profile", "p.json"], read).profiles.map((p) => p.name)).toEqual(["mine"]);
    expect(parseArgs(["--profiles", "light", "--profile", "p.json"], read).profiles.map((p) => p.name)).toEqual(["light", "mine"]);
  });

  it("refuses what it cannot use", () => {
    expect(() => parseArgs(["--sizes"], noFile)).toThrow("needs a value");
    expect(() => parseArgs(["--sizes", "ten"], noFile)).toThrow("not a whole number");
    expect(() => parseArgs(["--sizes", "0"], noFile)).toThrow("outside");
    expect(() => parseArgs(["--profiles", "huge"], noFile)).toThrow("no built-in profile huge");
    expect(() => parseArgs(["--months", "0"], noFile)).toThrow("outside");
    expect(() => parseArgs(["--fast"], noFile)).toThrow("unknown argument --fast");
  });

  it("scales the heavy profile down unless the sizes were given", () => {
    const o = parseArgs([], noFile);
    expect(sizesFor(PROFILES.heavy, o)).toEqual(HEAVY_DEFAULT_SIZES);
    expect(HEAVY_DEFAULT_SIZES).toEqual([100, 500]);
    expect(sizesFor(PROFILES.typical, o)).toEqual([100, 1_000, 10_000]);
    const given = parseArgs(["--sizes", "100,10000"], noFile);
    expect(sizesFor(PROFILES.heavy, given)).toEqual([100, 10_000]);
  });
});
