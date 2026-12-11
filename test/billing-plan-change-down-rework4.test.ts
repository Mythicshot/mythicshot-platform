// Changing plan, Plan 14 step 3, rework round 4, on both targets: failSince only from a release that did not land, a
// schedule edited in Stripe held for a person, the delete's release of an attached schedule, the read failures of an
// attached record escalated, no paid row for a zero invoice, a resent undo that finds Personal under its own claim, a
// repeated confirmation while an undo is in hand, a stale claim offering the moves again, and the held flag on a
// Personal row and under a free plan. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { prepareDeletion } from "../src/billing.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { type Json } from "./bundle.ts";
import { MONTHLY_PRICE } from "./plan-change-world.ts";
import { A, DAY, confirm, personal, previewFor, record, site, state, updated, yearly, type Site } from "./plan-change-world.ts";
import { MIN, essentials, releases, schedOf, scheduled, undo } from "./plan-change-down-world.ts";

const started = async (s: Site) => (await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'action_started' AND workspace_id = ?", [s.a.workspaceId])).map((r) => JSON.parse(r.detail).action);

describe("M1: failSince only from a release that did not land", () => {
  it("two read failures 20 days apart, healthy sweeps between: not stuck, the undo still offered", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    for (let i = 0; i < 2; i++) {
      s.stripe.down = true;
      s.tick(DAY);
      await billingSweep(s.deps, { removal: false });
      s.stripe.down = false;
      s.tick(DAY);
      await billingSweep(s.deps, { removal: false });
      if (i === 0) s.tick(18 * DAY);
    }
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.stuck, r.failSince]).toEqual([undefined, undefined]);
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: true });
  });

  it("a release failing for over a day while cancelling is stuck; a release that then lands clears failSince", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.failSince).toBe(s.deps.now());
    s.stripe.failing.clear();
    await updated(s);
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.failSince]).toEqual(["down_gone", undefined]);
  });
});

describe("money, minor", () => {
  it("2: a schedule edited in Stripe, still active and attached: held for a person (stuck, foreign), not said dropped", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    (schedOf(s)!.phases as Json[])[1]!.items = [{ price: MONTHLY_PRICE, quantity: 1 }];
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.stuck, r.stuckFrom, r.dropped]).toEqual([1, "foreign", undefined]);
    // Said as being checked, with no date line (round 5 R5).
    const st = (await state(s)).json;
    expect(st).not.toHaveProperty("scheduled_change");
    expect(st.plan_change_checking).toBe(true);
  });

  it("3: a delete releases a schedule still attached after the move, with its started row", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.applyScheduleOn(A.subscription);
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await updated(s);
    s.stripe.failing.clear();
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.a.userId, () => true, true)).toBe("ok");
    expect(s.stripe.schedules.get(id)!.status).toBe("released");
    expect((await started(s)).filter((a) => a === "schedule_release").length).toBe(2);
  });

  it("5: an attached record whose reads keep failing is stuck two days after the move", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.applyScheduleOn(A.subscription);
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await updated(s);
    s.stripe.down = true;
    s.tick(2 * DAY + MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  });

  it("6: a delete finding the change's invoice paid for nothing (a zero invoice) writes no paid row", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    Object.assign([...s.stripe.invoices.values()].find((x) => x.id.startsWith("in_1Change"))!, { status: "paid", amount_paid: 0, total: 0, starting_balance: 0, ending_balance: 0 });
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.a.userId, () => true, true)).toBe("ok");
    expect(await s.deps.db.all("SELECT 1 FROM audit WHERE event = 'plan_change_outcome' AND json_extract(detail, '$.at_deletion') = 1")).toEqual([]);
  });

  it("8: a resent undo that finds Personal while another holds the claim answers busy and changes nothing", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await undo(s);
    s.stripe.failing.clear();
    s.stripe.applyScheduleOn(A.subscription);
    s.tick(31_000);
    // Another request takes the claim between this one's read and its settling.
    let inner: { json: Json } | null = null;
    s.stripe.hook = async (call) => {
      if (call.method === "GET" && call.path === `/v1/subscriptions/${A.subscription}` && inner === null) {
        s.stripe.hook = null;
        const r = (await record(s, s.a.workspaceId))!;
        await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, claim: "e".repeat(32), claimed: s.deps.now() }), s.a.workspaceId]);
        inner = { json: {} };
      }
    };
    const u = await undo(s);
    expect(u.json.error).toBe("plan_change_busy");
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_releasing");
  });

  it("9: a repeated confirmation while an undo is in hand answers busy", async () => {
    const s = await site();
    await essentials(s);
    const p = await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await undo(s);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_busy");
  });
});

describe("page facts", () => {
  it("13: a stale scheduling with no schedule id offers the moves again; the preview settles it", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    await confirm(s, p.json.token);
    s.stripe.down = false;
    expect((await state(s)).json).not.toHaveProperty("change_plan");
    s.tick(6 * MIN);
    expect((await state(s)).json.change_plan).toEqual(["personal"]);
    expect((await previewFor(s, "personal")).status).toBe(200);
  });

  it("14: a Personal row with a stuck move-down record says held", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.applyScheduleOn(A.subscription);
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await updated(s);
    s.tick(2 * DAY + MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
    const st = (await state(s)).json;
    expect([st.plan, st.plan_change_held]).toEqual(["Mythicshot Personal", true]);
    expect(releases(s).length).toBeGreaterThan(0);
  });

  it("17: under a free plan given meanwhile, held and dropped are said too", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.schedules.get(id)!.status = "released";
    s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    await updated(s);
    await s.deps.db.run("UPDATE workspace SET granted_plan = 'essentials', granted_until = NULL, granted_at = ? WHERE id = ?", [s.deps.now(), s.a.workspaceId]);
    const st = (await state(s)).json;
    expect(st.plan_change_dropped).toBe(true);
    // Held is said under a free plan too (round 5): a record stuck while the plan is given.
    const r = (await record(s, s.a.workspaceId))!;
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, stuck: 1, stuckFrom: "release" }), s.a.workspaceId]);
    expect((await state(s)).json.plan_change_held).toBe(true);
  });
});
