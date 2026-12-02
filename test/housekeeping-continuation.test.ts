// The scheduled continuation of tour deletions their client left unfinished (src/tours.ts, run by the
// storage step of src/scheduled.ts): it only removes files whose rows the member's own delete already
// removed, so it takes no decision. An account removal an admin started is never continued by a timer
// (its route's guards, Stripe's step and its undo are the admin's): it is reported by kept-past-time.
// Both runtimes.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { metered } from "../src/budget.ts";
import { keptPastTimeCheck } from "../src/monitor-checks.ts";
import { OVERDUE_LINES } from "../src/monitor-mail.ts";
import { runMonitor } from "../src/monitor.ts";
import { scheduledParts } from "../src/scheduled.ts";
import { ABANDONED_DELETION_MS, tourDeletionHousekeeping } from "../src/tours.ts";
import type { Deps } from "../src/ports.ts";
import { send } from "./bundle.ts";
import { sessionOf, withBilling } from "./fake-stripe.ts";

const HOUR = 3_600_000;
const T0 = Date.parse("2027-01-15T10:00:00Z");

async function setup() {
  const made = await makeDeps({});
  let t = T0;
  const deps: Deps = { ...made.deps, now: () => t };
  return { ...made, deps, tick: (ms: number) => void (t += ms) };
}

describe("the scheduled continuation of unfinished deletions", () => {
  it("a tour deletion left by its client is finished once it is older than an hour, within the room given", async () => {
    const m = await setup();
    const a = await seedAccount(m.deps);
    const tour = "tour_" + "1".repeat(24);
    const keys = ["u/up_" + "2".repeat(24) + "/step-001.png", "u/up_" + "2".repeat(24) + "/step-002.png"];
    for (const k of keys) await m.deps.drafts.put(k, new Uint8Array([1]), { contentType: "image/png" });
    await m.deps.db.run("INSERT INTO tour_deletion (tour_id, workspace_id, total, created_at) VALUES (?, ?, 2, ?)", [tour, a.workspaceId, T0]);
    for (const k of keys) await m.deps.db.run("INSERT INTO deleted_object (tour_id, store, image_key) VALUES (?, 'drafts', ?)", [tour, k]);
    // Too young: left to its client.
    expect(await tourDeletionHousekeeping(m.deps, () => true)).toBe(0);
    m.tick(ABANDONED_DELETION_MS + 1);
    // No room: nothing.
    expect(await tourDeletionHousekeeping(m.deps, (cost) => cost <= 1)).toBe(0);
    const meter = metered(m.deps);
    expect(await tourDeletionHousekeeping(meter.deps, () => true)).toBe(1);
    expect(meter.calls()).toBeLessThanOrEqual(7);
    expect(await m.draftKeys()).toEqual([]);
    expect(await m.deps.db.first("SELECT 1 FROM tour_deletion WHERE tour_id = ?", [tour])).toBeNull();
  });

  it("an admin's account removal is never touched by a scheduled step, even with billing on and Stripe failing; undo still works an hour later; kept-past-time reports it", async () => {
    const m = await setup();
    const stripe = withBilling(m.deps);
    stripe.call = async () => {
      throw new Error("stripe down");
    };
    const admin = await seedAccount(m.deps, { admin: true });
    const a = await seedAccount(m.deps);
    await m.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_x', stripe_subscription_id = 'sub_x', subscription_status = 'active' WHERE id = ?", [a.workspaceId]);
    await m.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    await m.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 0, ?)", [a.userId, a.workspaceId, admin.userId, T0]);
    m.tick(3 * HOUR);
    const parts = scheduledParts(m.deps, { removalSetting: "on", operatorTo: null, billingSweep: true }, () => {}, () => {});
    await parts.storage().catch(() => null);
    await parts.billing().catch(() => null);
    const rec = await m.deps.db.first<{ work_started_at: number | null }>("SELECT work_started_at FROM account_removal WHERE user_id = ?", [a.userId]);
    expect(rec).toEqual({ work_started_at: null });
    expect(await m.deps.db.first("SELECT 1 FROM workspace WHERE id = ?", [a.workspaceId])).not.toBeNull();
    // Past 48 hours: reported, never continued.
    m.tick(48 * HOUR);
    await runMonitor(m.deps, { operatorTo: null, store: "disk", checks: [keptPastTimeCheck], billingRemoval: true });
    const r = await m.deps.db.first<{ text: string }>("SELECT text FROM monitor_check WHERE name = 'kept-past-time'");
    expect(r?.text).toContain(OVERDUE_LINES.removals(1));
    expect(r?.text).toContain("finish or undo it on the Admin page's account list");
    // An hour after the last scheduled step, the admin can still undo it.
    m.tick(HOUR);
    const s = await sessionOf(m.deps, admin.userId);
    const undo = await send(m.deps, "POST", `/api/v1/admin/accounts/${a.userId}/undo-removal`, { headers: s.headers });
    expect(undo.status).toBeLessThan(300);
    expect(await m.deps.db.first("SELECT 1 FROM account_removal WHERE user_id = ?", [a.userId])).toBeNull();
  });

  it("no scheduled step touches a workspace with an account removal recorded: its unfinished tour deletion and its files stay as they were, and the undo still works", async () => {
    const m = await setup();
    const stripe = withBilling(m.deps);
    // Stripe answers nothing usable: the removal's own step would wait on it.
    stripe.call = async () => {
      throw new Error("stripe pending");
    };
    const admin = await seedAccount(m.deps, { admin: true });
    const a = await seedAccount(m.deps);
    const tour = "tour_" + "3".repeat(24);
    const keys = ["u/up_" + "4".repeat(24) + "/step-001.png", "u/up_" + "4".repeat(24) + "/step-002.png"];
    for (const k of keys) await m.deps.drafts.put(k, new Uint8Array([1]), { contentType: "image/png" });
    await m.deps.db.run("INSERT INTO tour_deletion (tour_id, workspace_id, total, created_at) VALUES (?, ?, 2, ?)", [tour, a.workspaceId, T0]);
    for (const k of keys) await m.deps.db.run("INSERT INTO deleted_object (tour_id, store, image_key) VALUES (?, 'drafts', ?)", [tour, k]);
    await m.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [a.userId]);
    await m.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at) VALUES (?, ?, ?, 2, ?)", [a.userId, a.workspaceId, admin.userId, T0]);
    for (let i = 0; i < 4; i++) {
      m.tick(2 * HOUR);
      const parts = scheduledParts(m.deps, { removalSetting: "on", operatorTo: null, billingSweep: true }, () => {}, () => {});
      await parts.storage().catch(() => null);
      await parts.billing().catch(() => null);
    }
    expect(await m.draftKeys()).toEqual(keys.sort());
    expect((await m.deps.db.all("SELECT image_key FROM deleted_object WHERE tour_id = ? ORDER BY image_key", [tour])).length).toBe(2);
    expect(await m.deps.db.first<{ work_started_at: number | null }>("SELECT work_started_at FROM account_removal WHERE user_id = ?", [a.userId])).toEqual({ work_started_at: null });
    const s = await sessionOf(m.deps, admin.userId);
    const undo = await send(m.deps, "POST", `/api/v1/admin/accounts/${a.userId}/undo-removal`, { headers: s.headers });
    expect(undo.status).toBeLessThan(300);
    expect(await m.draftKeys()).toEqual(keys.sort());
  });

  it("the scheduled steps run the tour deletions' continuation and no removal's", async () => {
    const files = import.meta.glob(["../src/scheduled.ts", "../src/node/admin.ts", "../src/account-removal.ts"], { query: "?raw", import: "default" });
    const text = async (p: string) => (await files[p]()) as string;
    expect(await text("../src/scheduled.ts")).toContain("await tourDeletionHousekeeping(meter.deps");
    for (const p of ["../src/scheduled.ts", "../src/node/admin.ts", "../src/account-removal.ts"]) expect(await text(p)).not.toContain("removalHousekeeping");
  });
});
