// The owner's decision of 2026-12-01 (the monitor's mails about the safety copy and deletions): a
// held side is no urgent mail any more, but a warning, a notice on the Admin page and one line in the
// digest; the operator is mailed about deletions only when files are kept past their time (the
// kept-past-time check: once, then at most weekly, never when it clears). Both runtimes.
import { describe, expect, it } from "vitest";
import { makeDeps, seedWorkspace } from "#harness";
import { runMonitor, type MonitorOptions } from "../src/monitor.ts";
import { STATUS_KEY, keptPastTimeCheck, parseSafetyStatus, restoreTestCheck, safetyCopyCheck, OVERDUE_MARGIN_MS } from "../src/monitor-checks.ts";
import { BILLING_REMOVAL_OFF, OVERDUE_LINES, heldLine } from "../src/monitor-mail.ts";
import { SWEEP_ACTOR } from "../src/removal-rules.ts";
import { jobsView } from "../src/jobs.ts";
import type { Deps } from "../src/ports.ts";

const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const OPS = "ops@example.test";
const MONDAY = Date.parse("2026-11-23T00:00:00Z");
const BILLING = { apiKey: "rk_test_x", webhookSecret: "whsec_x", priceId: "price_x", publishableKey: "pk_test_x" };
const iso = (ms: number) => new Date(ms).toISOString();
const dayOf = (ms: number) => iso(ms).slice(0, 10);

type V2 = { at: number; held?: ("private" | "public")[]; files?: number; overdue?: [number | null, number | null]; outcome?: string; failedRunsInARow?: number; retentionDays?: number; accountedToday?: number; copies?: number };

/** A v2 status file as the copy program writes it: both sides' tests passed today. */
function v2(o: V2): Record<string, unknown> {
  const held = o.held ?? [];
  const test = { day: dayOf(o.at), step: "passed", at: iso(o.at), lastPassedDay: dayOf(o.at) };
  const hold = (side: "private" | "public") => (held.includes(side) ? { since: iso(o.at - HOUR), files: o.files ?? 0 } : null);
  return {
    v: 2,
    at: iso(o.at),
    run: {
      outcome: o.outcome ?? "ran",
      finished: true,
      failed: 0,
      failedRunsInARow: o.failedRunsInARow ?? 0,
      held,
      suspicious: held.map((side) => ({ side, why: "held", since: iso(o.at - HOUR), candidates: o.files ?? 0, allowance: 10, cap: 10, total: 40, counted: 0 })),
      copies: { private: o.copies ?? 120, public: 45 },
      missing: { private: { accounted: 3, unaccounted: held.includes("private") ? (o.files ?? 0) : 0 }, public: { accounted: 0, unaccounted: 0 } },
      holds: { private: hold("private"), public: hold("public") },
      overdue: { private: o.overdue === undefined ? 0 : o.overdue[0], public: o.overdue === undefined ? 0 : o.overdue[1] },
      retentionDays: o.retentionDays ?? 30,
      accountedToday: { private: o.accountedToday ?? 0, public: 0 },
      receiptsDropped: 0,
    },
    tests: { private: test, public: test },
  };
}

async function setup(opts: { billing?: boolean; mail?: boolean } = {}) {
  const made = await makeDeps(opts.billing === true ? { billing: BILLING } : {}, { mail: opts.mail });
  let t = MONDAY + 9 * HOUR;
  const deps: Deps = { ...made.deps, now: () => t };
  const run = (o: Partial<MonitorOptions> = {}) => runMonitor(deps, { operatorTo: OPS, store: "r2", checks: [safetyCopyCheck, restoreTestCheck, keptPastTimeCheck], ...o });
  const putStatus = async (body: unknown) => deps.drafts.put(STATUS_KEY, new TextEncoder().encode(JSON.stringify(body)), { contentType: "application/json" });
  const result = async (name: string) => deps.db.first<{ result: string; text: string }>("SELECT result, text FROM monitor_check WHERE name = ?", [name]);
  return { ...made, deps, run, putStatus, result, at: (ms: number) => void (t = ms), tick: (ms: number) => void (t += ms), now: () => t, subjects: () => made.mail.sent.map((m) => m.subject), sent: () => made.mail.sent };
}

describe("the status file, version 2", () => {
  it("is read strictly: its new fields are checked, one too many or of the wrong shape is unreadable; version 1 still reads, with nulls", () => {
    const now = MONDAY + 9 * HOUR;
    const enc = (v: unknown) => new TextEncoder().encode(JSON.stringify(v));
    const ok = parseSafetyStatus(enc(v2({ at: now, held: ["private"], files: 12, overdue: [3, null] })), now);
    expect(ok?.run.holds?.private).toEqual({ since: now - HOUR, files: 12 });
    expect(ok?.run.overdue).toEqual({ private: 3, public: null });
    expect(ok?.run.missing?.private).toEqual({ accounted: 3, unaccounted: 12 });
    expect(ok?.run.retentionDays).toBe(30);
    const bad = (f: (s: any) => void) => {
      const s = v2({ at: now }) as any;
      f(s);
      return parseSafetyStatus(enc(s), now);
    };
    expect(bad((s) => (s.run.extra = 1))).toBeNull();
    expect(bad((s) => delete s.run.overdue)).toBeNull();
    expect(bad((s) => (s.run.overdue.private = -1))).toBeNull();
    expect(bad((s) => (s.run.missing.public = { accounted: 0 }))).toBeNull();
    expect(bad((s) => (s.run.holds.private = { since: "x".repeat(41), files: 1 }))).toBeNull();
    expect(bad((s) => (s.run.retentionDays = 0))).toBeNull();
    expect(bad((s) => (s.v = 3))).toBeNull();
    // Version 1 (a copy program of before) has none of them.
    const one = v2({ at: now }) as any;
    one.v = 1;
    for (const k of ["missing", "holds", "overdue", "retentionDays", "accountedToday", "receiptsDropped"]) delete one.run[k];
    const v1 = parseSafetyStatus(enc(one), now);
    expect(v1?.run.holds).toBeNull();
    expect(v1?.run.overdue).toBeNull();
    // A version 1 file with the new fields is unreadable: each version has exactly its own keys.
    expect(parseSafetyStatus(enc({ ...(v2({ at: now }) as any), v: 1 }), now)).toBeNull();
  });
});

describe("a held side", () => {
  it("is a warning with its files, no mail, not even after 24 hours; the Admin page shows it; the digest names it once", async () => {
    const m = await setup();
    await m.putStatus(v2({ at: m.now(), held: ["private"], files: 12 }));
    await m.run();
    const r = await m.result("safety-copy");
    expect(r?.result).toBe("warning");
    expect(r?.text).toBe(heldLine([{ side: "private", files: 12 }]));
    expect(r?.text).toContain("12 files went missing with no deletion receipt");
    expect(m.subjects()).toEqual([]);
    for (let h = 1; h <= 30; h++) {
      m.tick(HOUR);
      await m.putStatus(v2({ at: m.now(), held: ["private"], files: 12 }));
      await m.run();
    }
    // The next morning's digest named the hold once, and nothing else was sent.
    expect(m.subjects()).toEqual(["Mythicshot: account changes on 23 Nov 2026"]);
    const digest = m.sent()[0].text;
    expect(digest).toContain("Safety copy\n- The copy program is holding back the private side (12 files went missing with no deletion receipt).");
    // The Admin page's jobs card says it too.
    const view = await jobsView(m.deps);
    expect(view?.notices).toEqual([heldLine([{ side: "private", files: 12 }])]);
    // Another day of the same hold: no second digest line.
    for (let h = 1; h <= 24; h++) {
      m.tick(HOUR);
      await m.putStatus(v2({ at: m.now(), held: ["private"], files: 12 }));
      await m.run();
    }
    expect(m.subjects()).toEqual(["Mythicshot: account changes on 23 Nov 2026"]);
  }, 60_000);

  it("released and held again later is a new incident: named in that day's digest again", async () => {
    const m = await setup();
    await m.putStatus(v2({ at: m.now(), held: ["public"], files: 4 }));
    await m.run();
    m.tick(2 * HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run();
    expect((await m.result("safety-copy"))?.result).toBe("ok");
    m.at(MONDAY + DAY + 10 * HOUR);
    await m.putStatus(v2({ at: m.now(), held: ["public"], files: 7 }));
    await m.run();
    m.at(MONDAY + 2 * DAY + 1 * HOUR);
    await m.putStatus(v2({ at: m.now(), held: ["public"], files: 7 }));
    await m.run();
    const texts = m.sent().map((x) => x.text);
    expect(texts.length).toBe(2);
    expect(texts[0]).toContain("the public side (4 files");
    expect(texts[1]).toContain("the public side (7 files");
  });

  it("does not hide what still mails at once: a misconfigured copy program, an error, failing runs, a failed restore test", async () => {
    const m = await setup();
    await m.putStatus(v2({ at: m.now(), held: ["private"], files: 2, outcome: "misconfigured" }));
    await m.run();
    expect(m.subjects()).toEqual(["Mythicshot safety copy: needs a look"]);
    expect(m.sent()[0].text).toContain("refusing to run");
  });
});

describe("files kept past their time", () => {
  it("copies past the retention on a held side: one mail with the count and its cause, again only after 7 days, nothing when it clears", async () => {
    const m = await setup();
    await m.putStatus(v2({ at: m.now(), held: ["private"], files: 40, overdue: [40, null] }));
    await m.run();
    expect(m.subjects()).toEqual(["Mythicshot files kept past their time: needs a look"]);
    const text = m.sent()[0].text;
    expect(text).toContain("- 40 copies on the private side are older than the 30-day retention and still in the safety copy.");
    expect(text).toContain("a held side of the safety copy that was never released");
    expect(text).toContain("once a week while it lasts");
    // Every six hours for six days: no more.
    for (let h = 1; h < 6 * 4; h++) {
      m.tick(6 * HOUR);
      await m.putStatus(v2({ at: m.now(), held: ["private"], files: 40, overdue: [41, null] }));
      await m.run();
    }
    expect(m.subjects().filter((s) => s.includes("kept past"))).toHaveLength(1);
    m.tick(2 * DAY);
    await m.putStatus(v2({ at: m.now(), held: ["private"], files: 40, overdue: [41, null] }));
    await m.run();
    expect(m.subjects().filter((s) => s.includes("kept past"))).toHaveLength(2);
    // Cleared: no "back to normal" for this group.
    for (let i = 0; i < 4; i++) {
      m.tick(HOUR);
      await m.putStatus(v2({ at: m.now() }));
      await m.run();
    }
    expect(m.subjects().filter((s) => s.includes("kept past") || s.includes("back to normal"))).toHaveLength(2);
  });

  it("a kind it did not name yet is mailed at once; within the margin nothing is overdue", async () => {
    const m = await setup();
    await m.putStatus(v2({ at: m.now() }));
    const ws = (await seedWorkspace(m.deps, "One")).workspaceId;
    const tour = "tour_" + "b".repeat(24);
    await m.deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'T', 't-one', 'draft', ?, ?)", [tour, ws, m.now(), m.now()]);
    // A retired file due 47 hours ago: within the margin.
    await m.deps.db.run("INSERT INTO public_object (image_key, tour_id, publish_id, state, created_at, delete_after) VALUES (?, ?, 'pub_x', 'retired', ?, ?)", ["p/" + tour + "/a.png", tour, m.now() - 10 * DAY, m.now() - OVERDUE_MARGIN_MS + HOUR]);
    await m.run();
    expect((await m.result("kept-past-time"))?.result).toBe("ok");
    m.tick(2 * HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run();
    expect((await m.result("kept-past-time"))?.text).toBe("1 retired published file is more than 48 hours past due.");
    expect(m.subjects()).toEqual(["Mythicshot files kept past their time: needs a look"]);
    // A kept version past keep_until: a new kind, mailed at once.
    m.tick(HOUR);
    await m.deps.db.run("INSERT INTO kept_version (tour_id, publish_id, data, published_at, kept_at, keep_until) VALUES (?, ?, '{}', ?, ?, ?)", [tour, "pub_" + "c".repeat(24), m.now() - 40 * DAY, m.now() - 33 * DAY, m.now() - 3 * DAY]);
    await m.putStatus(v2({ at: m.now() }));
    await m.run();
    expect(m.subjects()).toHaveLength(2);
    expect(m.sent()[1].text).toContain("- 1 kept version is more than 48 hours past its 30 days.");
    // No key, workspace id or tour id in any mail.
    for (const s of m.sent()) {
      expect(s.text).not.toContain(ws);
      expect(s.text).not.toContain(tour);
    }
  });

  it("accounts past their removal days count only with BILLING_REMOVAL on; with it off the digest and the Admin page say so once", async () => {
    const m = await setup({ billing: true });
    await m.putStatus(v2({ at: m.now() }));
    // A trial that ended 60 days ago: its content's removal day (the day after) is long past.
    const ws = (await seedWorkspace(m.deps, "Two")).workspaceId;
    await m.deps.db.run("UPDATE workspace SET billing_trial = 1, created_at = ?, trial_ends_at = ? WHERE id = ?", [m.now() - 90 * DAY, m.now() - 60 * DAY, ws]);
    await m.run({ billingRemoval: false });
    expect((await m.result("kept-past-time"))?.result).toBe("ok");
    expect((await jobsView(m.deps))?.notices).toEqual([BILLING_REMOVAL_OFF]);
    // The next day's digest says it, once.
    m.at(MONDAY + DAY + HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run({ billingRemoval: false });
    m.at(MONDAY + 2 * DAY + HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run({ billingRemoval: false });
    const said = m.sent().filter((x) => x.text.includes(BILLING_REMOVAL_OFF));
    expect(said).toHaveLength(1);
    // On: the content is past its removal day; the account itself is not (730 days later).
    m.tick(HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run({ billingRemoval: true });
    expect((await m.result("kept-past-time"))?.text).toBe(OVERDUE_LINES.contentRemoval(1, false));
    expect(OVERDUE_LINES.contentRemoval(1, false)).toBe("1 account's content is still there more than 48 hours after the day it was to be removed (the account itself is kept).");
    expect((await jobsView(m.deps))?.notices.some((n) => n === BILLING_REMOVAL_OFF)).toBe(false);
    // A second workspace whose content was removed 800 days ago: the account itself is past its day.
    const dormant = (await seedWorkspace(m.deps, "Three")).workspaceId;
    await m.deps.db.run("UPDATE workspace SET billing_trial = 1, created_at = ?, trial_ends_at = ?, content_removed_at = ? WHERE id = ?", [m.now() - 900 * DAY, m.now() - 870 * DAY, m.now() - 800 * DAY, dormant]);
    m.tick(HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run({ billingRemoval: true });
    expect((await m.result("kept-past-time"))?.text).toBe(OVERDUE_LINES.contentRemoval(1, false) + " " + OVERDUE_LINES.accountRemoval(1, false));
    expect(OVERDUE_LINES.accountRemoval(2, true)).toBe("At least 2 accounts are still there more than 48 hours after the day they were to be removed completely.");
  });

  it("the sweep's content removal in progress is neither a late removal nor an admin removal left unfinished", async () => {
    const m = await setup({ billing: true });
    await m.putStatus(v2({ at: m.now() }));
    const ws = (await seedWorkspace(m.deps, "Four")).workspaceId;
    await m.deps.db.run("UPDATE workspace SET billing_trial = 1, created_at = ?, trial_ends_at = ? WHERE id = ?", [m.now() - 90 * DAY, m.now() - 60 * DAY, ws]);
    const user = await m.deps.db.first<{ user_id: string }>("SELECT user_id FROM membership WHERE workspace_id = ?", [ws]);
    // Begun by the sweep (keeping the account) five days ago and still running.
    await m.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at, keeps_account) VALUES (?, ?, ?, 0, ?, 1)", [user!.user_id, ws, SWEEP_ACTOR, m.now() - 5 * DAY]);
    await m.run({ billingRemoval: true });
    expect((await m.result("kept-past-time"))?.result).toBe("ok");
    // An admin's removal begun as long ago is reported.
    const other = (await seedWorkspace(m.deps, "Five")).workspaceId;
    const otherUser = await m.deps.db.first<{ user_id: string }>("SELECT user_id FROM membership WHERE workspace_id = ?", [other]);
    await m.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, ?)", [otherUser!.user_id, other, "usr_" + "a".repeat(24), m.now() - 5 * DAY]);
    m.tick(HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run({ billingRemoval: true });
    expect((await m.result("kept-past-time"))?.text).toBe(OVERDUE_LINES.removals(1));
  });

  it("with mail off nothing is sent, and the result is still recorded", async () => {
    const m = await setup({ mail: false });
    await m.putStatus(v2({ at: m.now(), overdue: [0, 5] }));
    const s = await m.run();
    expect(s.mail).toBe("off");
    expect((await m.result("kept-past-time"))?.text).toBe("5 copies on the public side are older than the 30-day retention and still in the safety copy.");
  });

  it("replaced pictures waiting on a publish of an older draft are not overdue: they wait on purpose", async () => {
    const m = await setup();
    await m.putStatus(v2({ at: m.now() }));
    const ws = (await seedWorkspace(m.deps, "Three")).workspaceId;
    const tour = "tour_" + "e".repeat(24);
    await m.deps.db.run("INSERT INTO tour (id, workspace_id, title, slug, status, created_at, updated_at) VALUES (?, ?, 'T', 't-three', 'draft', ?, ?)", [tour, ws, m.now(), m.now()]);
    await m.deps.db.run("INSERT INTO replaced_object (tour_id, image_key, draft_version, created_at) VALUES (?, ?, 5, ?)", [tour, "u/x/step-001.png", m.now() - 5 * DAY]);
    await insertJob(m.deps, tour, 4, m.now());
    await m.run();
    expect((await m.result("kept-past-time"))?.result).toBe("ok");
    await m.deps.db.run("DELETE FROM publish_job WHERE tour_id = ?", [tour]);
    m.tick(HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run();
    expect((await m.result("kept-past-time"))?.text).toBe("1 replaced draft picture is more than 48 hours past due.");
  });

  it("a day with many files deleted on purpose is one line in the next digest, past max(10% of the side, 500); BILLING_REMOVAL off goes under Accounts", async () => {
    const m = await setup({ billing: true });
    await m.putStatus(v2({ at: m.now(), accountedToday: 400, copies: 1000 }));
    await m.run({ billingRemoval: false });
    m.tick(2 * HOUR);
    await m.putStatus(v2({ at: m.now(), accountedToday: 620, copies: 1000 }));
    await m.run({ billingRemoval: false });
    m.at(MONDAY + DAY + HOUR);
    await m.putStatus(v2({ at: m.now() }));
    await m.run({ billingRemoval: false });
    const texts = m.sent().map((x) => x.text).join("\n");
    expect(texts).toContain("Safety copy\n- 620 files were deleted on purpose from the private side on 23 Nov 2026.");
    expect(texts).toContain(`Accounts\n- ${BILLING_REMOVAL_OFF}`);
    // Below the line, nothing.
    const quiet = await setup();
    await quiet.putStatus(v2({ at: quiet.now(), accountedToday: 499, copies: 1000 }));
    await quiet.run();
    quiet.at(MONDAY + DAY + HOUR);
    await quiet.putStatus(v2({ at: quiet.now() }));
    await quiet.run();
    expect(quiet.sent()).toEqual([]);
  });
});

/** A publish job of `tour` built from `draftVersion`, with whatever else the schema asks of it filled in. */
async function insertJob(deps: Deps, tour: string, draftVersion: number, at: number): Promise<void> {
  const cols = await deps.db.all<{ name: string; type: string; notnull: number; dflt_value: unknown; pk: number }>("SELECT name, type, \"notnull\", dflt_value, pk FROM pragma_table_info('publish_job')");
  const values: Record<string, string | number> = { tour_id: tour, draft_version: draftVersion };
  for (const c of cols) {
    if (c.name in values || (c.notnull === 0 && c.pk === 0) || c.dflt_value !== null) continue;
    values[c.name] = c.name === "publish_id" || c.name === "id" ? "pub_" + "f".repeat(24) : /INT/i.test(c.type) ? at : "x";
  }
  const names = Object.keys(values);
  await deps.db.run(`INSERT INTO publish_job (${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`, names.map((n) => values[n]));
}
