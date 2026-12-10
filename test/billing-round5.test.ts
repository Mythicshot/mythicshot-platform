// Rework round 5, on both targets: an edit that takes a person off a clock, or that they could not act
// during, gives a full fresh cycle on whichever clock they return to (J1); a removal starts and goes on only
// while its warnings are all there (J2); the sweep's own restart of a stale cycle is in the record (K1).
// Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { DAY } from "../src/billing-rules.ts";
import type { Deps } from "../src/ports.ts";
import { DORMANT_STAGES, removalDayOf } from "../src/removal-rules.ts";
import { emailSha256 } from "../src/removal-store.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { ON_TIME, REMOVAL_DAY, at3, contentRemovedAt, exists, hasContent, publishedTour, site, sweep, userStatus, warned, type Site } from "./removal-world.ts";

const SLOW = { timeout: 900_000 };
const GONE = at3(3, 11);
const ACCOUNT_DAY = Date.UTC(2029, 3, 11);
const count = async (deps: Deps, sql: string, params: (string | number)[] = []) => (await deps.db.first<{ n: number }>(sql, params))!.n;
const details = async (deps: Deps, ws: string, event: string) => (await deps.db.all<{ detail: string | null }>("SELECT detail FROM audit WHERE workspace_id = ? AND event = ? ORDER BY at, id", [ws, event])).map((r) => (r.detail === null ? null : JSON.parse(r.detail)));

async function admin(s: Site, method: string, path: string, body?: unknown) {
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  return send(s.deps, method, path, { headers: body === undefined ? h : { ...h, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

/** A's content removed on 11 April 2027, B out of the way, and A's four dormant warnings sent on time for 11 April 2029. */
async function dormantWarned() {
  const s = await site();
  await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
  await warned(s, s.a, REMOVAL_DAY, ON_TIME);
  s.at(GONE);
  expect((await sweep(s)).removalsFinished).toBe(1);
  expect(await contentRemovedAt(s.deps, s.a.workspaceId)).toBe(GONE);
  const sha = await emailSha256(s.a.email);
  for (const stage of DORMANT_STAGES) {
    const sent = ACCOUNT_DAY - stage * DAY + 3 * 3_600_000;
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, ?, ?, ?, ?, ?, ?)", [s.a.workspaceId, ACCOUNT_DAY, stage, sha, sent, sent, ACCOUNT_DAY]);
  }
  expect(removalDayOf(GONE + 730 * DAY)).toBe(ACCOUNT_DAY);
  return s;
}

describe("J1: enabling an account gives a full fresh cycle on the dormant clock too", () => {
  it("disabled two days before its account's removal day, enabled a week later: the next sweep removes nothing, and the dormant warnings start over, recorded", SLOW, async () => {
    const s = await dormantWarned();
    s.at(Date.UTC(2029, 3, 9, 12));
    expect((await admin(s, "POST", `/api/v1/admin/accounts/${s.a.userId}/disable`)).status).toBe(204);
    s.at(Date.UTC(2029, 3, 16, 12));
    expect((await admin(s, "POST", `/api/v1/admin/accounts/${s.a.userId}/enable`)).status).toBe(204);
    expect((await details(s.deps, s.a.workspaceId, "account_enabled")).at(-1)).toMatchObject({ dormant_cleared: 4 });
    expect(await count(s.deps, "SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    s.at(at3(3, 17, 2029));
    expect((await sweep(s)).accountsRemoved).toBe(0);
    expect([await exists(s.deps, s.a.workspaceId), await userStatus(s.deps, s.a.userId)]).toEqual([true, "active"]);
  });

  it("undoing a removal the sweep started clears both warning tables, exactly, and its row counts them", SLOW, async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
    await publishedTour(s, s.a);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    // Started, then held on its next pass (an export), so nothing is removed yet.
    let passes = 0;
    await sweep(s, { exportInProgress: async () => ++passes > 1 });
    expect(await count(s.deps, "SELECT count(*) AS n FROM account_removal WHERE workspace_id = ?", [s.a.workspaceId])).toBe(1);
    await s.deps.db.run("INSERT INTO dormant_warning (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) VALUES (?, 1, 365, ?, 1, 1, 1)", [s.a.workspaceId, "a".repeat(64)]);
    const r = await admin(s, "POST", `/api/v1/admin/accounts/${s.a.userId}/undo-removal`);
    expect(r.status, r.text).toBeLessThan(300);
    expect((await details(s.deps, s.a.workspaceId, "account_removal_undone")).at(-1)).toMatchObject({ warnings_cleared: 3, dormant_cleared: 1 });
    expect(await count(s.deps, "SELECT count(*) AS n FROM billing_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    expect(await count(s.deps, "SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(true);
  });
});

describe("J2: a removal starts and goes on only while its warnings are all recorded", () => {
  /** B on its trial, all three warnings sent on time, on its removal day; A out of the way. */
  async function due() {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.a.workspaceId]);
    await publishedTour(s, s.b);
    await warned(s, s.b, REMOVAL_DAY, ON_TIME);
    s.at(at3(3, 11));
    return s;
  }
  for (const pair of [["allowance set", "allowance cleared"], ["disable", "enable"]] as const) {
    it(`${pair[0]} then ${pair[1]} between the sweep's read and its start: no removal starts`, SLOW, async () => {
      const s = await due();
      let done = false;
      const summary = await sweep(s, {
        exportInProgress: async (_deps, ws) => {
          if (ws === s.b.workspaceId && !done) {
            done = true;
            if (pair[0] === "disable") {
              expect((await admin(s, "POST", `/api/v1/admin/accounts/${s.b.userId}/disable`)).status).toBe(204);
              expect((await admin(s, "POST", `/api/v1/admin/accounts/${s.b.userId}/enable`)).status).toBe(204);
            } else {
              expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.b.workspaceId}`, { storage_allowance_bytes: 50_000_000 })).status).toBe(200);
              expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.b.workspaceId}`, { storage_allowance_bytes: null })).status).toBe(200);
            }
          }
          return false;
        },
      });
      expect(done).toBe(true);
      expect(summary.removalsStarted).toBe(0);
      expect(await count(s.deps, "SELECT count(*) AS n FROM account_removal WHERE workspace_id = ?", [s.b.workspaceId])).toBe(0);
      expect(await hasContent(s.deps, s.b.workspaceId)).toBe(true);
    });
  }

  it("its warnings gone before a pass: the re-check stops it before anything is deleted", SLOW, async () => {
    const s = await due();
    let calls = 0;
    const summary = await sweep(s, {
      exportInProgress: async (deps, ws) => {
        if (ws === s.b.workspaceId && ++calls === 2) await deps.db.run("DELETE FROM billing_warning WHERE workspace_id = ? AND stage = 7", [ws]);
        return false;
      },
    });
    expect([summary.removalsStarted, summary.removalsStopped]).toEqual([1, 1]);
    expect((await details(s.deps, s.b.workspaceId, "billing_removal_stopped")).map((d) => d.reason)).toEqual(["warnings_gone"]);
    expect(await hasContent(s.deps, s.b.workspaceId)).toBe(true);
  });
});

describe("K1: the sweep's restart of a stale cycle is in the record", () => {
  it("one row per workspace in the same write: the clock, the day the old cycle named, the warnings deleted exactly, and why", SLOW, async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
    await warned(s, s.a, REMOVAL_DAY, ON_TIME);
    // Removal off on its day, switched on two months later: the cycle is stale and starts over.
    s.at(at3(3, 11));
    await sweep(s, { removal: false });
    s.at(at3(5, 10));
    expect((await sweep(s)).cyclesRestarted).toBe(1);
    expect(await details(s.deps, s.a.workspaceId, "warning_cycle_restarted")).toEqual([{ clock: "content", named: REMOVAL_DAY, warnings_cleared: 3, reason: "stale" }]);
    // The fresh 30-day warning went after it: the one row left, naming a day 30 days on.
    expect(await s.deps.db.all("SELECT stage, named_at FROM billing_warning WHERE workspace_id = ?", [s.a.workspaceId])).toEqual([{ stage: 30, named_at: at3(5, 10) - 3 * 3_600_000 + 30 * DAY }]);
  });
});
