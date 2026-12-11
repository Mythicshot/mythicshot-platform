// A cycle of warnings left unfinished for weeks starts over (rework round 4, G1), on both targets: when
// the newest warning sent named a removal day more than 14 days ago and nothing was removed, the cycle,
// complete or not, is stale, and three fresh warnings go before anything is removed, the first at least
// 30 days before the new removal day. The four ways the review found: an allowance set during the trial,
// an account disabled for months, an allowance set while billing was off, and an ended subscription with
// an allowance. A sweep a few days late restarts nothing. Fake Stripe and the fake mailer only.
import { describe, expect, it } from "vitest";
import { DAY } from "../src/billing-rules.ts";
import type { Deps } from "../src/ports.ts";
import { send } from "./bundle.ts";
import { sessionOf } from "./fake-stripe.ts";
import { REMOVAL_DAY, at3, daily, ended, hasContent, publishedTour, site, sweep, type Site } from "./removal-world.ts";

const SLOW = { timeout: 900_000 };
const countOf = async (deps: Deps, sql: string, params: (string | number)[] = []) => (await deps.db.first<{ n: number }>(sql, params))!.n;

async function admin(s: Site, method: string, path: string, body?: unknown) {
  const h = (await sessionOf(s.deps, s.admin.userId)).headers;
  return send(s.deps, method, path, { headers: body === undefined ? h : { ...h, "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
}

/** The content warnings sent since `t`, oldest first, and the content removals since then. */
async function since(s: Site, t: number) {
  const warned = (await s.deps.db.all<{ at: number; detail: string }>("SELECT at, detail FROM audit WHERE workspace_id = ? AND event = 'billing_warning_sent' AND at >= ? ORDER BY at, id", [s.a.workspaceId, t])).map((r) => ({ at: r.at, ...(JSON.parse(r.detail) as { stage: number; kind: string }) }));
  const removed = (await s.deps.db.all<{ at: number }>("SELECT at FROM audit WHERE workspace_id = ? AND event = 'billing_content_removed' AND at >= ? ORDER BY at", [s.a.workspaceId, t])).map((r) => r.at);
  return { warned: warned.filter((w) => w.kind !== "dormant"), removed };
}

/** Nothing is removed before three fresh warnings, the first at least 29 days before; and then it is. */
function freshCycle(r: Awaited<ReturnType<typeof since>>) {
  expect(r.warned.map((w) => w.stage)).toEqual([30, 7, 1]);
  expect(r.removed).toHaveLength(1);
  expect(r.removed[0]! - r.warned[0]!.at).toBeGreaterThanOrEqual(29 * DAY);
  expect(r.removed[0]! - r.warned[2]!.at).toBeGreaterThanOrEqual(20 * 3_600_000);
}

/** A on its trial, B out of the way, A's 30- and 7-day warnings sent by the sweep for 11 April. */
async function twoWarningsSent() {
  const s = await site();
  await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
  await publishedTour(s, s.a);
  await daily(s, at3(2, 10), at3(3, 4));
  const r = await since(s, 0);
  expect(r.warned.map((w) => w.stage)).toEqual([30, 7]);
  return s;
}

describe("a warning cycle left unfinished for weeks starts over (G1)", () => {
  it("an allowance set during the trial, an upload, the allowance taken off months later: three fresh warnings before anything is removed", SLOW, async () => {
    const s = await twoWarningsSent();
    s.at(at3(3, 5) + 9 * 3_600_000);
    expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: 50_000_000 })).status).toBe(200);
    await publishedTour(s, s.a, "New");
    s.at(at3(6, 1) + 9 * 3_600_000);
    const back = s.now();
    expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: null })).status).toBe(200);
    await daily(s, at3(6, 2), at3(8, 30));
    freshCycle(await since(s, back));
  });

  it("an account disabled in the trial and enabled months later: three fresh warnings", SLOW, async () => {
    const s = await twoWarningsSent();
    s.at(at3(3, 5) + 9 * 3_600_000);
    expect((await admin(s, "POST", `/api/v1/admin/accounts/${s.a.userId}/disable`)).status).toBe(204);
    s.at(at3(6, 1) + 9 * 3_600_000);
    const back = s.now();
    expect((await admin(s, "POST", `/api/v1/admin/accounts/${s.a.userId}/enable`)).status).toBe(204);
    await daily(s, at3(6, 2), at3(8, 30));
    freshCycle(await since(s, back));
  });

  it("an allowance set while billing was off, taken off months later with billing on: three fresh warnings", SLOW, async () => {
    const s = await twoWarningsSent();
    const billing = s.deps.config.billing;
    s.deps.config = { ...s.deps.config, billing: null };
    s.at(at3(3, 5) + 9 * 3_600_000);
    expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: 50_000_000 })).status).toBe(200);
    s.deps.config = { ...s.deps.config, billing };
    s.at(at3(6, 1) + 9 * 3_600_000);
    const back = s.now();
    expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: null })).status).toBe(200);
    await daily(s, at3(6, 2), at3(8, 30));
    freshCycle(await since(s, back));
  });

  it("an ended subscription with an allowance set after two of its warnings, taken off months later: three fresh warnings", SLOW, async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET billing_trial = 0 WHERE id = ?", [s.b.workspaceId]);
    await publishedTour(s, s.a);
    const endedAt = Date.UTC(2027, 0, 20, 9);
    await ended(s, s.a, endedAt, "A");
    // Its removal day is 21 April: the 30- and 7-day warnings by the sweep.
    await daily(s, at3(2, 20), at3(3, 14));
    expect((await since(s, 0)).warned.map((w) => w.stage)).toEqual([30, 7]);
    s.at(at3(3, 15) + 9 * 3_600_000);
    expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: 50_000_000 })).status).toBe(200);
    s.at(at3(6, 1) + 9 * 3_600_000);
    const back = s.now();
    expect((await admin(s, "PATCH", `/api/v1/admin/workspaces/${s.a.workspaceId}`, { storage_allowance_bytes: null })).status).toBe(200);
    await daily(s, at3(6, 2), at3(8, 30));
    freshCycle(await since(s, back));
  });

  it("a sweep a few days late restarts nothing: the late warning moves the day, and the cycle finishes", SLOW, async () => {
    const s = await twoWarningsSent();
    // No sweep from 5 April to 15 April: the 1-day warning goes late, naming 16 April.
    await daily(s, at3(3, 15), at3(3, 30));
    const r = await since(s, 0);
    expect(r.warned.map((w) => w.stage)).toEqual([30, 7, 1]);
    expect(r.removed).toHaveLength(1);
    expect(r.removed[0]).toBeGreaterThanOrEqual(Date.UTC(2027, 3, 16));
    expect(await countOf(s.deps, "SELECT count(*) AS n FROM billing_warning WHERE workspace_id = ?", [s.a.workspaceId])).toBe(0);
    expect(REMOVAL_DAY).toBe(Date.UTC(2027, 3, 11));
    expect(await hasContent(s.deps, s.a.workspaceId)).toBe(false);
  });
});
