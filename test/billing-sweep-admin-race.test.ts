// The billing sweep against the admin's edits that land while it runs (rework round 1, A1 and A2), on
// both targets: a trial's end moved later or a plan given for free between the sweep's read of a
// workspace and its write never lets a removal start, a removal in progress go on, or a warning mail
// go out. Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { setGrant, setTrialEnd, trialEndFrom, type Actor } from "../src/admin-edit.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { ON_TIME, REMOVAL_DAY, at3, audits, hasContent, mailsTo, publishedTour, site, sweep, userStatus, warned, warnings, type Site } from "./removal-world.ts";

const actorOf = (s: Site): Actor => ({ id: s.admin.userId, username: "siteadmin" });
const removalRow = (s: Site) => s.deps.db.first<{ stopped_at: number | null }>("SELECT stopped_at FROM account_removal WHERE workspace_id = ?", [s.b.workspaceId]);

/** B on its trial, all three warnings sent on time, on its removal day; A out of the way. */
async function dueForRemoval(s: Site) {
  await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.a.workspaceId]);
  await publishedTour(s, s.b);
  await warned(s, s.b, REMOVAL_DAY, ON_TIME);
  s.at(at3(3, 11));
}

describe("A1: a trial's end moved later while the sweep runs", () => {
  it("between the sweep's read and its start: no removal starts, the account stays active, the content stays", async () => {
    const s = await site();
    await dueForRemoval(s);
    let moved = false;
    const summary = await sweep(s, {
      exportInProgress: async (deps, ws) => {
        if (ws === s.b.workspaceId && !moved) {
          moved = true;
          const r = await setTrialEnd(deps, ws, trialEndFrom("2027-07-10", deps.now())!, actorOf(s));
          expect(r).toMatchObject({ ok: true, changed: true });
        }
        return false;
      },
    });
    expect(moved).toBe(true);
    expect(summary.removalsStarted).toBe(0);
    expect(await removalRow(s)).toBeNull();
    expect(await userStatus(s.deps, s.b.userId)).toBe("active");
    expect(await hasContent(s.deps, s.b.workspaceId)).toBe(true);
  });

  it("after the start, before a pass: the re-check reads the clock again, finds the removal not due, and stops it before anything is deleted", async () => {
    const s = await site();
    await dueForRemoval(s);
    let calls = 0;
    const summary = await sweep(s, {
      exportInProgress: async (deps, ws) => {
        if (ws === s.b.workspaceId && ++calls === 2) {
          // The start is recorded: the admin's route refuses now, so the row is moved as another build would.
          await deps.db.run("UPDATE workspace SET trial_ends_at = ? WHERE id = ?", [trialEndFrom("2027-07-10", deps.now()), ws]);
        }
        return false;
      },
    });
    expect(calls).toBe(2);
    expect(summary.removalsStarted).toBe(1);
    expect(summary.removalsStopped).toBe(1);
    expect((await removalRow(s))!.stopped_at).not.toBeNull();
    expect((await audits(s.deps, s.b.workspaceId, "billing_removal_stopped")).map((r) => JSON.parse(r.detail as string))).toEqual([{ reason: "not_due" }]);
    // Nothing was deleted: every tour and picture is there.
    expect((await s.deps.db.first<{ n: number }>("SELECT count(*) AS n FROM tour WHERE workspace_id = ?", [s.b.workspaceId]))!.n).toBe(1);
  });

  it("a removal day not reached by the clock as re-read stops a removal in progress, whatever stored it", async () => {
    // The start recorded on the day; by the next pass the trial end says the removal day is tomorrow.
    const s = await site();
    await dueForRemoval(s);
    let calls = 0;
    await sweep(s, {
      exportInProgress: async (deps, ws) => {
        if (ws === s.b.workspaceId && ++calls === 2) await deps.db.run("UPDATE workspace SET trial_ends_at = ? WHERE id = ?", [REMOVAL_DAY + 1, ws]);
        return false;
      },
    });
    expect((await audits(s.deps, s.b.workspaceId, "billing_removal_stopped")).map((r) => JSON.parse(r.detail as string))).toEqual([{ reason: "not_due" }]);
  });
});

describe("A2: a warning's claim is held to the workspace as the sweep read it", () => {
  const warningDue = async (s: Site) => {
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.a.workspaceId]);
    s.at(at3(2, 12));
  };

  it("a plan given for free while the warning is made: no mail, no warning row", async () => {
    const s = await site();
    await warningDue(s);
    let given = false;
    s.stripe.hook = async () => {
      if (given) return;
      given = true;
      const r = await setGrant(s.deps, s.b.workspaceId, { plan: "essentials", until: null }, actorOf(s));
      expect(r).toMatchObject({ ok: true, changed: true });
    };
    await sweep(s);
    expect(given).toBe(true);
    expect(mailsTo(s, s.b.email)).toEqual([]);
    expect(await warnings(s.deps, s.b.workspaceId)).toEqual([]);
    expect(await audits(s.deps, s.b.workspaceId, "billing_warning_sent")).toEqual([]);
  });

  it("a trial's end moved later while the warning is made: no mail, no warning row", async () => {
    const s = await site();
    await warningDue(s);
    let moved = false;
    s.stripe.hook = async () => {
      if (moved) return;
      moved = true;
      const r = await setTrialEnd(s.deps, s.b.workspaceId, trialEndFrom("2027-07-10", s.now())!, actorOf(s));
      expect(r).toMatchObject({ ok: true, changed: true });
    };
    await sweep(s);
    expect(moved).toBe(true);
    expect(mailsTo(s, s.b.email)).toEqual([]);
    expect(await warnings(s.deps, s.b.workspaceId)).toEqual([]);
    expect(await audits(s.deps, s.b.workspaceId, "billing_warning_sent")).toEqual([]);
  });

  it("C3: the account disabled by an admin while the warning is made: no mail, no warning row", async () => {
    const s = await site();
    await warningDue(s);
    let disabled = false;
    s.stripe.hook = async () => {
      if (disabled) return;
      disabled = true;
      const r = await send(s.deps, "POST", `/api/v1/admin/accounts/${s.b.userId}/disable`, { headers: (await sessionOf(s.deps, s.admin.userId)).headers });
      expect(r.status, r.text).toBeLessThan(300);
    };
    await sweep(s);
    expect(disabled).toBe(true);
    expect(await userStatus(s.deps, s.b.userId)).toBe("disabled");
    expect(mailsTo(s, s.b.email)).toEqual([]);
    expect(await warnings(s.deps, s.b.workspaceId)).toEqual([]);
    expect(await audits(s.deps, s.b.workspaceId, "billing_warning_sent")).toEqual([]);
  });

  it("with nothing changed meanwhile the warning goes as before", async () => {
    const s = await site();
    await warningDue(s);
    await sweep(s);
    expect(mailsTo(s, s.b.email)).toHaveLength(1);
    expect((await warnings(s.deps, s.b.workspaceId)).map((w) => w.stage)).toEqual([30]);
  });
});
