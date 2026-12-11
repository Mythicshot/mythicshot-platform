// Plan 14 step 3, after the sandbox trial of the scheduled move (2026-12-11, API 2026-11-18.endive), on both targets: the
// phases call Stripe takes (duration, the anchor reset at the Personal phase), the fake as Stripe answered, the day's own
// Personal invoice never taken for a plan change's, the money check of the confirmation, a delete releasing any
// schedule first, and the carried minors of the foreign case. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { prepareDeletion } from "../src/billing.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { type Json } from "./bundle.ts";
import { PERSONAL_PRICE, YEARLY_PRICE } from "./fake-stripe.ts";
import { A, DAY, MONTHLY_PRICE, confirm, previewFor, record, site, state, updated, yearly, type Site } from "./plan-change-world.ts";
import { END, MIN, essentials, releases, schedOf, scheduled } from "./plan-change-down-world.ts";

const phasesCall = (s: Site) => s.stripe.calls.find((c) => c.method === "POST" && /^\/v1\/subscription_schedules\/sub_sched_[A-Za-z0-9]+$/.test(c.path))!;
const subOf = (s: Site) => s.stripe.subscriptions.get(A.subscription)!;
const personalInvoices = (s: Site) => [...s.stripe.invoices.values()].filter((i) => i.billing_reason === "subscription_update" && i.amount_paid === 3600);

describe("the phases call and the fake, as the sandbox answered", () => {
  it("a: the confirmation sends duration (one year) and the anchor reset at the Personal phase, never iterations; the fake refuses iterations", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    await scheduled(s);
    const f = Object.fromEntries(phasesCall(s).form!);
    expect(f).toMatchObject({ "phases[1][duration][interval]": "year", "phases[1][duration][interval_count]": "1", "phases[1][billing_cycle_anchor]": "phase_start" });
    expect(Object.keys(f).some((k) => k.includes("iterations"))).toBe(false);
    const sch = schedOf(s)!;
    expect(sch.phases[1].end_date).toBe(END + 365 * 86_400);
    const t = await site();
    await essentials(t);
    const made = await t.stripe.call("POST", "/v1/subscription_schedules", [["from_subscription", A.subscription]], "k");
    const id = (made.body as Json).id as string;
    const r = await t.stripe.call("POST", `/v1/subscription_schedules/${id}`, [["phases[0][items][0][price]", YEARLY_PRICE], ["phases[0][start_date]", String((made.body as Json).phases[0].start_date)], ["phases[0][end_date]", String(END)], ["phases[1][items][0][price]", PERSONAL_PRICE], ["phases[1][iterations]", "1"]]);
    expect([r.status, ((r.body as Json).error as Json).message]).toEqual([400, "Received unknown parameter: phases[iterations]"]);
  });

  it("g: the creation's phase 0 as Stripe answers it", async () => {
    const s = await site();
    await essentials(s);
    const made = await s.stripe.call("POST", "/v1/subscription_schedules", [["from_subscription", A.subscription]], "k");
    const p0 = ((made.body as Json).phases as Json[])[0]!;
    expect(p0).toMatchObject({ end_date: END, automatic_tax: { enabled: true, liability: { type: "stripe" } }, discounts: [], default_tax_rates: [], metadata: {} });
    expect(typeof p0.items[0].price).toBe("string");
  });

  it("b, c, e: from monthly with the anchor reset, the day makes one paid subscription_update invoice of exactly the Personal price; the period is a year from that day; the schedule keeps its two phases and stays active", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    await scheduled(s);
    s.tick(DAY);
    const day = Math.floor(s.deps.now() / 1000);
    s.stripe.applyScheduleOn(A.subscription);
    const inv = personalInvoices(s);
    expect(inv.length).toBe(1);
    expect(inv[0]).toMatchObject({ status: "paid", amount_paid: 3600, parent: { subscription_details: { subscription: A.subscription } } });
    expect(subOf(s).items.data[0].current_period_end).toBe(day + 365 * 86_400);
    expect(subOf(s).billing_cycle_anchor).toBe(day);
    expect(schedOf(s)!.status).toBe("active");
    expect((schedOf(s)!.phases as Json[]).length).toBe(2);
  });

  it("b: without the anchor reset, from monthly, the day charges nothing and stretches the period from the old anchor", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const made = await s.stripe.call("POST", "/v1/subscription_schedules", [["from_subscription", A.subscription]], "k");
    const id = (made.body as Json).id as string;
    const start = (made.body as Json).phases[0].start_date as number;
    await s.stripe.call("POST", `/v1/subscription_schedules/${id}`, [["phases[0][items][0][price]", MONTHLY_PRICE], ["phases[0][start_date]", String(start)], ["phases[0][end_date]", String(END)], ["phases[1][items][0][price]", PERSONAL_PRICE], ["phases[1][duration][interval]", "year"], ["phases[1][duration][interval_count]", "1"]]);
    s.stripe.applyScheduleOn(A.subscription);
    expect(personalInvoices(s)).toEqual([]);
    expect(subOf(s).items.data[0].current_period_end).toBe(start + 365 * 86_400);
  });

  it("h: cancel_at_period_end set through the API on a subscription a schedule manages is refused", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const r = await s.stripe.call("POST", `/v1/subscriptions/${A.subscription}`, [["cancel_at_period_end", "true"]]);
    expect([r.status, String(((r.body as Json).error as Json).message)]).toEqual([400, expect.stringContaining("managed by the subscription schedule")]);
  });
});

describe("2: the day's own Personal invoice is never taken for a plan change's", () => {
  /** Monthly Essentials moved to Personal on the day (the anchor reset: one paid subscription_update invoice), its notice in. */
  async function changedOver(s: Site) {
    await essentials(s, { plan: "monthly" });
    await scheduled(s);
    s.stripe.applyScheduleOn(A.subscription);
    expect((await updated(s)).status).toBe(200);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_done");
  }

  it("a move up a few minutes after the day, whose answer is lost and settled: never paid_unapplied, the day's invoice untouched", async () => {
    const s = await site();
    await changedOver(s);
    s.tick(2 * MIN);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    expect(p.status, p.text).toBe(200);
    s.stripe.hook = async (call) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        throw new Error("connection reset");
      }
    };
    await confirm(s, p.json.token);
    s.stripe.lapsePending(A.subscription);
    s.tick(6 * MIN);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).not.toBe("paid_unapplied");
    expect(personalInvoices(s).map((i) => i.status)).toEqual(["paid"]);
  });

  it("the sweep over the done record on the day leaves the day's invoice alone", async () => {
    const s = await site();
    await changedOver(s);
    s.tick(MIN);
    await billingSweep(s.deps, { removal: false });
    expect(personalInvoices(s).map((i) => i.status)).toEqual(["paid"]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_done");
  });
});

describe("3: a delete releases any schedule on the subscription before cancelling it", () => {
  it("a schedule made in Stripe with no move on record: released after its started row, then the subscription cancelled", async () => {
    const s = await site();
    await essentials(s);
    subOf(s).schedule = "sub_sched_1Operatorfffffff";
    s.stripe.schedules.set("sub_sched_1Operatorfffffff", { id: "sub_sched_1Operatorfffffff", object: "subscription_schedule", created: 1, status: "active", subscription: A.subscription, phases: [] });
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.a.userId, () => true, true)).toBe("ok");
    expect(s.stripe.schedules.get("sub_sched_1Operatorfffffff")!.status).toBe("released");
    const order = s.stripe.calls.filter((c) => c.method !== "GET").map((c) => `${c.method} ${c.path.replace(/sub_sched_[A-Za-z0-9]+/, "<id>")}`);
    expect(order.indexOf("POST /v1/subscription_schedules/<id>/release")).toBeLessThan(order.indexOf(`DELETE /v1/subscriptions/${A.subscription}`));
    const started = await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'action_started' AND workspace_id = ?", [s.a.workspaceId]);
    expect(started.map((r) => JSON.parse(r.detail).action)).toContain("schedule_release");
  });
});

describe("4: the confirmation's money check", () => {
  it("Stripe's preview of the day's invoice is the Personal price: scheduled", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    await scheduled(s);
    expect(s.stripe.calls.filter((c) => c.path === "/v1/invoices/create_preview" && Object.fromEntries(c.form!).subscription === A.subscription && Object.keys(Object.fromEntries(c.form!)).length === 1).length).toBe(1);
  });

  it("another amount: the schedule released, the amount-changed answer, nothing left at Stripe", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call, answer) => {
      if (call.path === "/v1/invoices/create_preview") {
        s.stripe.hook = null;
        (answer.body as Json).total = 3700;
        (answer.body as Json).subtotal = 3700;
      }
    };
    const c = await confirm(s, p.json.token);
    expect(c.json.error).toBe("plan_change_changed");
    expect(subOf(s).schedule).toBeNull();
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_refused");
  });
});

describe("5: carried minors", () => {
  it("i: Stripe names another schedule on a move the card showed: held from foreign (being checked), not a silent gone", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const ours = subOf(s).schedule as string;
    s.stripe.schedules.get(ours)!.status = "released";
    subOf(s).schedule = "sub_sched_1Operatorggggggg";
    s.stripe.schedules.set("sub_sched_1Operatorggggggg", { id: "sub_sched_1Operatorggggggg", object: "subscription_schedule", created: 1, status: "active", subscription: A.subscription, phases: [] });
    await updated(s);
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.stuck, r.stuckFrom, r.foreign, r.dropped]).toEqual([1, "foreign", 1, undefined]);
    expect((await state(s)).json.plan_change_checking).toBe(true);
  });

  it("ii: a cancel on a reshaped record never releases its schedule", async () => {
    const s = await site();
    const end = Math.floor(s.deps.now() / 1000) + 86_400;
    await essentials(s, { end });
    await scheduled(s, s.sa, end);
    (schedOf(s)!.phases as Json[]).push({ start_date: 1, end_date: 2, items: [{ price: MONTHLY_PRICE, quantity: 1 }] });
    s.tick(DAY + MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.reshaped).toBe(1);
    // Unpaid (a cancel's other path), as cancel_at_period_end cannot be set while a schedule manages it.
    subOf(s).status = "unpaid";
    await updated(s);
    expect(releases(s)).toEqual([]);
  });

  it("iii: the edit reverted past the move's moment (before the price turned): the stuck mark and reshaped end", async () => {
    const s = await site();
    const end = Math.floor(s.deps.now() / 1000) + 86_400;
    await essentials(s, { end });
    await scheduled(s, s.sa, end);
    (schedOf(s)!.phases as Json[]).push({ start_date: 1, end_date: 2, items: [{ price: MONTHLY_PRICE, quantity: 1 }] });
    s.tick(DAY + MIN);
    await billingSweep(s.deps, { removal: false });
    (schedOf(s)!.phases as Json[]).pop();
    s.tick(MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.stuck, r.reshaped]).toEqual([undefined, undefined]);
  });
});
