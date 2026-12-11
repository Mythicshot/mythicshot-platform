// Changing plan, Plan 14 step 3, the points to fix before switching it on (round-5 reviews), on both targets: a move
// still open after its moment, held after it, no foreign mark from a changeover's reshaped phases, a preview whose
// settling had no answer, a schedule edited in Stripe never released by the site and its undo back once reverted, no
// write over a fresh claim, a stale undo's repeated confirmation, the read-failure variant of round 4's M1, and the
// orphan of a lost creation. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { billingSweep } from "../src/billing-sweep.ts";
import { OPEN_CHANGES_SQL, settleAfterNotice } from "../src/plan-change-rules.ts";
import { billingPricesCheck } from "../src/monitor-checks.ts";
import type { CheckContext } from "../src/monitor.ts";
import { type Json } from "./bundle.ts";
import { MONTHLY_PRICE } from "./plan-change-world.ts";
import { A, DAY, audits, confirm, previewFor, record, site, state, updated, type Site } from "./plan-change-world.ts";
import { MIN, essentials, losePhases, releases, schedOf, scheduled, undo } from "./plan-change-down-world.ts";

async function patch(s: Site, more: Json) {
  const r = (await record(s, s.a.workspaceId))!;
  await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, ...more }), s.a.workspaceId]);
}

/** A move scheduled to happen a day from now (so the tests can pass its moment without the session ending). */
async function soon(s: Site) {
  const end = Math.floor(s.deps.now() / 1000) + 86_400;
  await essentials(s, { end });
  await scheduled(s, s.sa, end);
  return end;
}

describe("R1 and R2: a move still open after its moment", () => {
  it("reads failing a day past the moment: stuck (from unsure), and the card says held", async () => {
    const s = await site();
    await soon(s);
    s.stripe.down = true;
    s.tick(2 * DAY + MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.stuck, r.stuckFrom]).toEqual(["down_scheduled", 1, "unsure"]);
    expect((await state(s)).json.plan_change_held).toBe(true);
  });

  it("the price never turning Personal a day past the moment: stuck too; before the moment, read failures never mark it", async () => {
    const s = await site();
    await soon(s);
    s.stripe.down = true;
    s.tick(DAY - MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBeUndefined();
    s.stripe.down = false;
    s.tick(DAY + 2 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  });

  it("R2: a record held from an undo, once past the moment, gives plan_change_held", async () => {
    const s = await site();
    await soon(s);
    await patch(s, { stuck: 1, stuckFrom: "undo" });
    s.tick(DAY + MIN);
    const st = (await state(s)).json;
    expect(st).not.toHaveProperty("scheduled_change");
    expect(st.plan_change_held).toBe(true);
  });
});

describe("R3, R5, money 4", () => {
  it("R3: phases reshaped at the changeover (not the move any more) after the moment: looked at again, never foreign", async () => {
    const s = await site();
    await soon(s);
    (schedOf(s)!.phases as Json[])[1]!.items = [{ price: MONTHLY_PRICE, quantity: 1 }];
    s.tick(DAY + MIN);
    await billingSweep(s.deps, { removal: false });
    // Never the `foreign` mark of "another schedule"; since activation rework 2 (M-A) it is reshaped and held at once.
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.foreign, r.reshaped, r.stuckFrom]).toEqual([undefined, 1, "foreign"]);
  });

  it("R5: a schedule edited in Stripe: the card says it is being checked; the site never releases it, not at the changeover, not when cancelling", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    (schedOf(s)!.phases as Json[])[1]!.items = [{ price: MONTHLY_PRICE, quantity: 1 }];
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    const st = (await state(s)).json;
    expect(st).not.toHaveProperty("scheduled_change");
    expect(st.plan_change_checking).toBe(true);
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    await updated(s);
    expect(releases(s)).toEqual([]);
    expect(s.stripe.schedules.get(id)!.status).toBe("active");
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.stuck, r.attached]).toEqual(["down_gone", 1, 1]);
    // And at the changeover: done, still attached, nothing released.
    const t = await site();
    await essentials(t);
    await scheduled(t);
    // A third phase added in Stripe: not the move any more, its Personal phase still there.
    (schedOf(t)!.phases as Json[]).push({ start_date: 1, end_date: 2, items: [{ price: MONTHLY_PRICE, quantity: 1 }] });
    t.tick(DAY);
    await billingSweep(t.deps, { removal: false });
    expect((await record(t, t.a.workspaceId))!.stuckFrom).toBe("foreign");
    t.stripe.applyScheduleOn(A.subscription);
    await updated(t);
    expect(releases(t)).toEqual([]);
    const d = (await record(t, t.a.workspaceId))!;
    expect([d.state, d.stuck, d.attached]).toEqual(["down_done", 1, 1]);
  });

  it("money 4: the edit reverted in Stripe (the schedule is exactly the move again): the stuck mark ends and the undo is back", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const items = (schedOf(s)!.phases as Json[])[1]!.items;
    (schedOf(s)!.phases as Json[])[1]!.items = [{ price: MONTHLY_PRICE, quantity: 1 }];
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuckFrom).toBe("foreign");
    (schedOf(s)!.phases as Json[])[1]!.items = items;
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.stuck, r.stuckFrom]).toEqual([undefined, undefined]);
    expect((await state(s)).json.scheduled_change).toMatchObject({ undo: true });
  });
});

describe("R4, money 6, money 7", () => {
  it("R4: Change plan on a stale claim whose settling gets no answer: plan_change_no_answer, never plan_change_scheduled", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    losePhases(s);
    await confirm(s, p.json.token);
    s.tick(6 * MIN);
    s.stripe.failing.add(`/v1/subscription_schedules/${s.stripe.subscriptions.get(A.subscription)!.schedule}`);
    const q = await previewFor(s, "personal");
    expect([q.status, q.json.error]).toEqual([502, "plan_change_no_answer"]);
  });

  it("money 6: a notice whose read fails never writes over a confirmation's fresh claim", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    await confirm(s, p.json.token);
    s.stripe.down = false;
    const before = await s.deps.db.first<{ plan_change: string }>("SELECT plan_change FROM workspace WHERE id = ?", [s.a.workspaceId]);
    // A notice's settling whose subscription read gets no answer, while the confirmation's claim is fresh.
    expect(await settleAfterNotice(s.deps, s.a.workspaceId, async () => null, null)).toBe("none");
    expect(await s.deps.db.first<{ plan_change: string }>("SELECT plan_change FROM workspace WHERE id = ?", [s.a.workspaceId])).toEqual(before);
  });

  it("money 7: a repeated confirmation on an undo whose claim went stale is a token of the past, not busy forever", async () => {
    const s = await site();
    await essentials(s);
    const p = await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.failing.add(`/v1/subscription_schedules/${id}/release`);
    await undo(s);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_busy");
    s.tick(6 * MIN);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_stale");
  });
});

describe("round 4's M1 with only the schedule read failing, and the orphan of a lost creation", () => {
  it("only the sweep's schedule read failing, twice, 20 days apart: never stuck", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const path = `/v1/subscription_schedules/${s.stripe.subscriptions.get(A.subscription)!.schedule}`;
    for (let i = 0; i < 2; i++) {
      s.stripe.failing.add(path);
      s.tick(DAY);
      await billingSweep(s.deps, { removal: false });
      s.stripe.failing.clear();
      s.tick(DAY);
      await billingSweep(s.deps, { removal: false });
      if (i === 0) s.tick(18 * DAY);
    }
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.stuck, r.failSince]).toEqual([undefined, undefined]);
  });

  it("a creation that landed at Stripe with its answer lost: the next preview releases the orphan, the record is failed, and a second preview works", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call) => {
      if (call.method === "POST" && call.path === "/v1/subscription_schedules") {
        s.stripe.hook = null;
        throw new Error("connection reset");
      }
    };
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    const orphan = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    expect(orphan).toMatch(/^sub_sched_/);
    s.tick(6 * MIN);
    expect((await previewFor(s, "personal")).status).toBe(200);
    expect(s.stripe.schedules.get(orphan)!.status).toBe("released");
    expect((await audits(s, s.a.workspaceId)).some((a) => (a[1] as Json).outcome === "failed")).toBe(true);
    expect((await previewFor(s, "personal")).status).toBe(200);
  });
});

describe("activation rework 1: the schedule made or edited in Stripe", () => {
  /** Scheduled, then edited in Stripe and found by the sweep: stuck from foreign. */
  async function edited(s: Site) {
    await essentials(s);
    await scheduled(s);
    const id = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    const items = (schedOf(s)!.phases as Json[])[1]!.items;
    (schedOf(s)!.phases as Json[])[1]!.items = [{ price: MONTHLY_PRICE, quantity: 1 }];
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuckFrom).toBe("foreign");
    return { id, items };
  }

  it("M1: the runbook's sequence (the operator releases the schedule in Stripe, the next sweep): never said dropped, only being checked", async () => {
    const s = await site();
    const { id } = await edited(s);
    s.stripe.schedules.get(id)!.status = "released";
    s.stripe.subscriptions.get(A.subscription)!.schedule = null;
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.dropped]).toEqual(["down_gone", undefined]);
    const st = (await state(s)).json;
    expect([st.plan_change_checking, st.plan_change_dropped]).toEqual([true, undefined]);
  });

  it("M1: cancelling then resuming: never dropped, being checked; and item 2: the sweep does not select it again and again", async () => {
    const s = await site();
    await edited(s);
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    await updated(s);
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = false;
    await updated(s);
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.attached, r.dropped]).toEqual(["down_gone", 1, undefined]);
    const st = (await state(s)).json;
    expect([st.plan_change_checking, st.plan_change_dropped]).toEqual([true, undefined]);
    const picked = await s.deps.db.all<{ id: string }>(OPEN_CHANGES_SQL, [s.deps.now() - 3_600_000, 10]);
    expect(picked.map((x) => x.id)).not.toContain(s.a.workspaceId);
  });

  it("M1: the lost-creation failed record with a schedule made in Stripe shows the general stuck line, not being checked", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    await confirm(s, p.json.token);
    s.stripe.down = false;
    s.tick(60 * MIN);
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatoraaaaaaa";
    s.stripe.schedules.set("sub_sched_1Operatoraaaaaaa", { id: "sub_sched_1Operatoraaaaaaa", object: "subscription_schedule", created: Math.floor(s.deps.now() / 1000), status: "active", subscription: A.subscription, phases: [{ start_date: 1, end_date: 2, items: [{ price: MONTHLY_PRICE, quantity: 1 }] }] });
    await billingSweep(s.deps, { removal: false });
    const st = (await state(s)).json;
    expect([st.plan_change_checking, st.plan_change_held]).toEqual([undefined, true]);
  });

  it("3: an edit first seen after the moment is marked reshaped, and the changeover never releases it", async () => {
    const s = await site();
    await soon(s);
    (schedOf(s)!.phases as Json[]).push({ start_date: 1, end_date: 2, items: [{ price: MONTHLY_PRICE, quantity: 1 }] });
    s.tick(DAY + MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.reshaped).toBe(1);
    s.stripe.applyScheduleOn(A.subscription);
    await updated(s);
    expect(releases(s)).toEqual([]);
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.attached, r.reshaped]).toEqual(["down_done", 1, 1]);
  });

  it("6: the edit reverted writes its own outcome, schedule_restored", async () => {
    const s = await site();
    const { items } = await edited(s);
    (schedOf(s)!.phases as Json[])[1]!.items = items;
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", expect.objectContaining({ outcome: "schedule_restored" })]);
  });
});

describe("activation rework 2: a schedule reshaped around the move's moment", () => {
  /** A move a day away, its schedule edited in Stripe (a third phase), found by the sweep just past its moment. */
  async function reshaped(s: Site) {
    await soon(s);
    (schedOf(s)!.phases as Json[]).push({ start_date: 1, end_date: 2, items: [{ price: MONTHLY_PRICE, quantity: 1 }] });
    s.tick(DAY + MIN);
    await billingSweep(s.deps, { removal: false });
  }

  it("M-A: marked reshaped and at once stuck from foreign: mailed, said being checked, never dropped; through the changeover still stuck, attached, nothing released", async () => {
    const s = await site();
    await reshaped(s);
    let r = (await record(s, s.a.workspaceId))!;
    expect([r.reshaped, r.stuck, r.stuckFrom]).toEqual([1, 1, "foreign"]);
    const mailed = async () => (await billingPricesCheck.run({ deps: s.deps, now: s.deps.now(), billing: true } as unknown as CheckContext)).key;
    expect(await mailed()).toContain(`plan_change:${s.a.workspaceId}`);
    let st = (await state(s)).json;
    expect([st.plan_change_checking, st.plan_change_dropped, st.plan_change_held, st.scheduled_change]).toEqual([true, undefined, undefined, undefined]);
    s.stripe.applyScheduleOn(A.subscription);
    await updated(s);
    r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.stuck, r.attached, r.reshaped]).toEqual(["down_done", 1, 1, 1]);
    expect(releases(s)).toEqual([]);
    expect(await mailed()).toContain(`plan_change:${s.a.workspaceId}`);
    st = (await state(s)).json;
    expect([st.plan_change_checking, st.plan_change_dropped, st.plan_change_held]).toEqual([true, undefined, undefined]);
  });

  it("m2: the edit reverted before the changeover ends both the stuck mark and reshaped", async () => {
    const s = await site();
    await reshaped(s);
    (schedOf(s)!.phases as Json[]).pop();
    s.tick(MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.stuck, r.reshaped]).toEqual([undefined, undefined]);
  });

  it("m3: not written while another settler's claim is fresh", async () => {
    const s = await site();
    await soon(s);
    (schedOf(s)!.phases as Json[]).push({ start_date: 1, end_date: 2, items: [{ price: MONTHLY_PRICE, quantity: 1 }] });
    s.tick(DAY + MIN);
    const r = (await record(s, s.a.workspaceId))!;
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, settling: 1, claimed: s.deps.now(), claim: "f".repeat(32) }), s.a.workspaceId]);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.reshaped).toBeUndefined();
  });

  it("m4: another schedule still on the subscription: gone and foreign, never said dropped", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const ours = s.stripe.subscriptions.get(A.subscription)!.schedule as string;
    s.stripe.schedules.get(ours)!.status = "released";
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Operatoreeeeeee";
    s.stripe.schedules.set("sub_sched_1Operatoreeeeeee", { id: "sub_sched_1Operatoreeeeeee", object: "subscription_schedule", created: 1, status: "active", subscription: A.subscription, phases: [] });
    await updated(s);
    const r = (await record(s, s.a.workspaceId))!;
    // Held from foreign since sandbox fixes 5 i (no longer a gone record), and never said dropped.
    expect([r.state, r.foreign, r.dropped, r.stuckFrom]).toEqual(["down_scheduled", 1, undefined, "foreign"]);
    expect((await state(s)).json).not.toHaveProperty("plan_change_dropped");
  });
});
