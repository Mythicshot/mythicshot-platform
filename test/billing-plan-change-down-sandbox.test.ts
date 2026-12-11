// Plan 14 step 3, after the sandbox trial of the scheduled move (2026-12-11, API 2026-11-18.endive), on both targets: the
// phases call Stripe takes (duration, the anchor reset at the Personal phase), the fake as Stripe answered, the day's own
// Personal invoice never taken for a plan change's, the money check of the confirmation, a delete releasing any
// schedule first, and the carried minors of the foreign case. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { prepareDeletion } from "../src/billing.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { notThisChange, windowOf } from "../src/plan-change-rules.ts";
import { type Json } from "./bundle.ts";
import { PERSONAL_PRICE, YEARLY_PRICE } from "./fake-stripe.ts";
import { A, DAY, MONTHLY_PRICE, audits, confirm, monthly, personal, post, previewFor, record, site, state, updated, yearly, type Site } from "./plan-change-world.ts";
import { PLAN_CHANGE_PATHS } from "../src/plan-change.ts";
import { budgetSeen } from "./bundle.ts";
import { billingPricesCheck } from "../src/monitor-checks.ts";
import type { CheckContext } from "../src/monitor.ts";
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
        (answer.body as Json).lines.data[0].amount = 3700;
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

describe("sandbox fixes rework 1: the money check is never lost, and what it compares", () => {
  /** The preview of the day's invoice, its Personal line set to `amount`, and other lines added. */
  const dayPreview = (s: Site, amount: number, more: Json[] = []) => {
    s.stripe.hook = async (call, answer) => {
      if (call.path === "/v1/invoices/create_preview" && Object.keys(Object.fromEntries(call.form!)).length === 1) {
        s.stripe.hook = null;
        const b = answer.body as Json;
        b.lines.data[0].amount = amount;
        b.lines.data.push(...more);
        b.subtotal = b.total = amount + more.reduce((n, l) => n + Number(l.amount), 0);
      }
    };
  };

  it("M1 A: the amount differs and the release gets no answer: the sweep later releases and refuses, and the card never showed the move", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/subscription_schedules/sub_sched_1Fake2aaaaaaaaaaaa/release");
    dayPreview(s, 3700);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    expect((await state(s)).json).not.toHaveProperty("scheduled_change");
    s.stripe.failing.clear();
    s.tick(6 * MIN);
    dayPreview(s, 3700);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect(r.state).toBe("down_refused");
    expect(subOf(s).schedule).toBeNull();
    expect((await state(s)).json).not.toHaveProperty("scheduled_change");
  });

  it("M1 B: the preview of the day gets no answer, no resend: in hand with no date; the sweep checks it and schedules it, with the marker", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/invoices/create_preview");
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    const st = (await state(s)).json;
    expect([st.scheduled_change, st.change_plan]).toEqual([undefined, undefined]);
    s.stripe.failing.clear();
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.dayChecked]).toEqual(["down_scheduled", 1]);
  });

  it("M1: the replayed creation that is already the move also runs the check", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call) => {
      if (call.method === "POST" && /^\/v1\/subscription_schedules\/sub_sched_[A-Za-z0-9]+$/.test(call.path)) {
        s.stripe.hook = null;
        throw new Error("connection reset");
      }
    };
    await confirm(s, p.json.token);
    s.tick(31_000);
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === "/v1/subscription_schedules") answer.body = JSON.parse(JSON.stringify(schedOf(s)));
      if (call.path === "/v1/invoices/create_preview") {
        s.stripe.hook = null;
        (answer.body as Json).lines.data[0].amount = 3700;
      }
    };
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_changed");
    expect(subOf(s).schedule).toBeNull();
  });

  it("m5: any other line on the day's invoice (an invoice item, a proration) refuses with the amount-changed answer", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    dayPreview(s, 3600, [{ amount: 500, pricing: { price_details: { price: "price_FAKE_ITEM" } }, parent: { type: "invoice_item_details" } }]);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_changed");
    expect(subOf(s).schedule).toBeNull();
  });

  it("m8: a schedule whose Personal phase no longer resets the billing date is not the move", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    (schedOf(s)!.phases as Json[])[1]!.billing_cycle_anchor = "automatic";
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuckFrom).toBe("foreign");
  });

  it("m1, m2: the window keeps 120 s before Stripe's time (marked stStripe), 10 minutes before an unmarked one", () => {
    expect(windowOf({ st: 1_000_000, stStripe: 1 } as never).from).toBe(1_000_000 - 120);
    expect(windowOf({ st: 1_000_000 } as never).from).toBe(1_000_000 - 600);
  });

  it("m3: an expanded price object counts; the lines guard is for subscription updates only", () => {
    const rec = { price: YEARLY_PRICE };
    expect(notThisChange({ billing_reason: "subscription_update", lines: { has_more: false, data: [{ pricing: { price_details: { price: { id: YEARLY_PRICE } } } }] } }, rec)).toBe(false);
    expect(notThisChange({ billing_reason: "subscription_update", lines: { has_more: false, data: [{ pricing: { price_details: { price: { id: PERSONAL_PRICE } } } }] } }, rec)).toBe(true);
    expect(notThisChange({ billing_reason: "manual", lines: { has_more: false, data: [{ pricing: { price_details: { price: PERSONAL_PRICE } } }] } }, rec)).toBe(false);
  });
});

describe("sandbox facts j-m in the fake", () => {
  it("j: from yearly Essentials the day makes one paid subscription_update invoice of exactly the Personal price, no renewal", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.applyScheduleOn(A.subscription);
    expect(personalInvoices(s).length).toBe(1);
    expect([...s.stripe.invoices.values()].length).toBe(1);
  });

  it("k: the preview while scheduled is created at the day's moment, its one line no proration", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const a = await s.stripe.call("POST", "/v1/invoices/create_preview", [["subscription", A.subscription]]);
    const b = a.body as Json;
    expect([b.created, b.subtotal, b.total, b.lines.data.length, b.lines.data[0].parent.subscription_item_details.proration]).toEqual([END, 3600, 3600, 1, false]);
  });

  it("m: a preview pinned before the current period's start is refused", async () => {
    const s = await site();
    await essentials(s);
    const start = subOf(s).items.data[0].current_period_start as number;
    const a = await s.stripe.call("POST", "/v1/invoices/create_preview", [["customer", A.customer], ["subscription", A.subscription], ["subscription_details[items][0][id]", "si_TfftB3cKAPe0Zr"], ["subscription_details[items][0][price]", PERSONAL_PRICE], ["subscription_details[proration_date]", String(start - 10)]]);
    expect([a.status, String(((a.body as Json).error as Json).message)]).toEqual([400, expect.stringContaining("Cannot specify proration date outside of current subscription period")]);
  });
});

describe("sandbox fixes rework 2", () => {
  it("m-A: a refused claim the card never showed (scheduling with a schedule id) is never said dropped", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/invoices/create_preview");
    await confirm(s, p.json.token);
    s.stripe.failing.clear();
    // The schedule released in Stripe meanwhile: the settling decides the claim failed.
    const id = subOf(s).schedule as string;
    s.stripe.schedules.get(id)!.status = "released";
    subOf(s).schedule = null;
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.dropped]).toEqual(["down_failed", undefined]);
  });

  it("m-B 1: a definite refusal of the day's preview (no Invoices permission) releases the schedule: down_failed, stripe_refused, its row, 502", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call, answer) => {
      if (call.path === "/v1/invoices/create_preview" && Object.keys(Object.fromEntries(call.form!)).length === 1) {
        s.stripe.hook = null;
        answer.status = 403;
        answer.body = { error: { type: "invalid_request_error", code: "secret_key_required" } };
      }
    };
    const c = await confirm(s, p.json.token);
    expect([c.status, c.json.error]).toEqual([502, "stripe_unavailable"]);
    expect(subOf(s).schedule).toBeNull();
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_failed");
    const rows = await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'billing_answer_refused'");
    expect(rows.map((r) => JSON.parse(r.detail))).toContainEqual({ call: "plan_change_day", field: "status_403" });
  });

  it("m-B 2: a claim whose check never gets an answer is released an hour after its claim went stale, never left for the day", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/invoices/create_preview");
    await confirm(s, p.json.token);
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_scheduling");
    s.tick(60 * MIN);
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect(r.state).toBe("down_failed");
    expect(subOf(s).schedule).toBeNull();
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", expect.objectContaining({ outcome: "unchecked_released" })]);
  });

  it("m-B 2: and when that release gets no answer either, stuck after a day, mailed, the held line", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/invoices/create_preview");
    await confirm(s, p.json.token);
    s.stripe.failing.add(`/v1/subscription_schedules/${subOf(s).schedule}/release`);
    s.tick(DAY + 2 * 60 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
    expect((await billingPricesCheck.run({ deps: s.deps, now: s.deps.now(), billing: true } as unknown as CheckContext)).key).toContain(`plan_change:${s.a.workspaceId}`);
    expect((await state(s)).json.plan_change_held).toBe(true);
  });

  it("m-B 3: the day comes on an unchecked claim: stuck from unsure, changed_unchecked", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/invoices/create_preview");
    await confirm(s, p.json.token);
    s.stripe.applyScheduleOn(A.subscription);
    s.tick(6 * MIN);
    await updated(s);
    const r = (await record(s, s.a.workspaceId))!;
    // Its own origin since rework 3: "unchecked".
    expect([r.state, r.stuck, r.stuckFrom]).toEqual(["down_done", 1, "unchecked"]);
    expect((await audits(s, s.a.workspaceId)).some((a) => (a[1] as Json).outcome === "changed_unchecked")).toBe(true);
  });

  it("m-C: a monthly (pinned) move up's record is not marked stStripe and keeps the 10-minute margin", async () => {
    const s = await site();
    await personal(s);
    monthly(s);
    expect((await previewFor(s, "monthly")).status).toBe(200);
    const r = (await record(s, s.a.workspaceId))!;
    expect(r.stStripe).toBeUndefined();
    expect(windowOf(r as never).from).toBe((r.st as number) - 600);
  });

  it("m-D: a proration line on the Personal price in the day's preview is refused; the worst confirmation path is metered", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call, answer) => {
      if (call.path === "/v1/invoices/create_preview" && Object.keys(Object.fromEntries(call.form!)).length === 1) {
        s.stripe.hook = null;
        (answer.body as Json).lines.data[0].parent.subscription_item_details.proration = true;
      }
    };
    budgetSeen.clear();
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_changed");
    // The worst confirmation: the check differs, the release (and its read), the write: 14 calls.
    expect(budgetSeen.get("POST /api/v1/billing/plan-change")).toBe(14);
  });
});

describe("sandbox fixes rework 3", () => {
  /** On the day's preview, another request takes the claim (the scheduled write then loses its compare-and-set). */
  const competing = (s: Site, amount?: number) => {
    s.stripe.hook = async (call, answer) => {
      if (call.path === "/v1/invoices/create_preview" && Object.keys(Object.fromEntries(call.form!)).length === 1) {
        s.stripe.hook = null;
        if (amount !== undefined) (answer.body as Json).lines.data[0].amount = amount;
        const r = (await record(s, s.a.workspaceId))!;
        await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, claim: "e".repeat(32) }), s.a.workspaceId]);
      }
    };
  };

  it("MAJOR: the scheduled write lost (a competing claim): no answer, never scheduled; the settling schedules it after its check", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    competing(s);
    const c = await confirm(s, p.json.token);
    expect(c.json.outcome).toBeUndefined();
    expect(c.json.error).toBe("plan_change_no_answer");
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_scheduling");
    s.tick(6 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!).toMatchObject({ state: "down_scheduled", dayChecked: 1 });
  });

  it("MAJOR: and when the settling's check then differs, the move is refused: nothing was ever promised", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    competing(s);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    s.tick(6 * MIN);
    s.stripe.hook = async (call, answer) => {
      if (call.path === "/v1/invoices/create_preview") {
        s.stripe.hook = null;
        (answer.body as Json).lines.data[0].amount = 3700;
      }
    };
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_refused");
    expect(subOf(s).schedule).toBeNull();
  });

  it("1 (3 hours and 2 since rework 5): close to the day no Personal offered, no preview, an older preview's confirmation schedules nothing; an unchecked claim released from 2 hours before", async () => {
    const s = await site();
    const end = Math.floor(s.deps.now() / 1000) + 3 * 3600 + 5 * 60;
    await essentials(s, { end, plan: "monthly" });
    const p = await previewFor(s, "personal");
    expect(p.status).toBe(200);
    s.tick(10 * MIN);
    expect((await state(s)).json).not.toHaveProperty("change_plan");
    expect((await previewFor(s, "personal")).json.error).toBe("plan_change_not_offered");
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_not_offered");
    expect(subOf(s).schedule).toBeNull();
    // An unchecked claim made earlier: released from an hour before the day, the hour since its claim not passed.
    const t = await site();
    const end2 = Math.floor(t.deps.now() / 1000) + 3 * 3600 + 60;
    await essentials(t, { end: end2, plan: "monthly" });
    const q = await previewFor(t, "personal");
    t.stripe.failing.add("/v1/invoices/create_preview");
    await confirm(t, q.json.token);
    t.tick(62 * MIN);
    await billingSweep(t.deps, { removal: false });
    expect((await record(t, t.a.workspaceId))!.state).toBe("down_failed");
  });

  it("2: the day on an unchecked claim is stuck from 'unchecked': the general stuck line on the card", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/invoices/create_preview");
    await confirm(s, p.json.token);
    s.stripe.applyScheduleOn(A.subscription);
    s.tick(6 * MIN);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.stuckFrom).toBe("unchecked");
    expect((await state(s)).json.plan_change_held).toBe(true);
  });

  it("3: the true worst confirmation (the preview refused): metered and pinned", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call, answer) => {
      if (call.path === "/v1/invoices/create_preview" && Object.keys(Object.fromEntries(call.form!)).length === 1) {
        s.stripe.hook = null;
        answer.status = 403;
        answer.body = { error: { type: "invalid_request_error" } };
      }
    };
    budgetSeen.clear();
    expect((await confirm(s, p.json.token)).status).toBe(502);
    // The worst confirmation: the preview refused, its refused row, the release (and its read), the write: 15 calls.
    expect(budgetSeen.get("POST /api/v1/billing/plan-change")).toBe(15);
  });
});

describe("sandbox fixes rework 4", () => {
  const undoIt = (s: Site) => post(s, PLAN_CHANGE_PATHS.undo, {});

  it("MAJOR: undo_unavailable only when its stuck write landed; a competing write gives no answer and no false promise", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    subOf(s).items.data[0].price = { ...subOf(s).items.data[0].price, id: MONTHLY_PRICE };
    s.stripe.hook = async (call) => {
      if (call.method === "GET" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        const r = (await record(s, s.a.workspaceId))!;
        await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, checked: s.deps.now() + 1 }), s.a.workspaceId]);
      }
    };
    const u = await undoIt(s);
    expect(u.json.error).toBe("plan_change_no_answer");
    expect((await record(s, s.a.workspaceId))!.stuck).toBeUndefined();
  });

  it("1: the same token again on a held move, or past its moment, is a token of the past", async () => {
    const s = await site();
    const end = Math.floor(s.deps.now() / 1000) + 3 * 3600;
    await essentials(s, { end });
    const p = await scheduled(s, s.sa, end);
    const r = (await record(s, s.a.workspaceId))!;
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, stuck: 1, stuckFrom: "foreign" }), s.a.workspaceId]);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_stale");
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify(r), s.a.workspaceId]);
    s.tick(4 * 3_600_000);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_stale");
  });

  it("2 and 3: an unchecked claim already stuck from unsure is never released at or after the day; the day makes it unchecked", async () => {
    const s = await site();
    await essentials(s, { plan: "monthly" });
    const p = await previewFor(s, "personal");
    s.stripe.failing.add("/v1/invoices/create_preview");
    await confirm(s, p.json.token);
    const r = (await record(s, s.a.workspaceId))!;
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [JSON.stringify({ ...r, stuck: 1, stuckFrom: "unsure", ends: s.deps.now() + 10 * MIN }), s.a.workspaceId]);
    s.tick(20 * MIN);
    await billingSweep(s.deps, { removal: false });
    expect(releases(s)).toEqual([]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_scheduling");
    s.stripe.applyScheduleOn(A.subscription);
    // The sweep's own claim gone stale before the notice settles it.
    s.tick(6 * MIN);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!).toMatchObject({ state: "down_done", stuckFrom: "unchecked" });
  });

  it("4: an undo that finds another schedule on the subscription is unavailable (held), never 'nothing is scheduled'", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const ours = subOf(s).schedule as string;
    s.stripe.schedules.get(ours)!.status = "released";
    subOf(s).schedule = "sub_sched_1Operatorhhhhhhh";
    s.stripe.schedules.set("sub_sched_1Operatorhhhhhhh", { id: "sub_sched_1Operatorhhhhhhh", object: "subscription_schedule", created: 1, status: "active", subscription: A.subscription, phases: [] });
    const u = await undoIt(s);
    expect([u.status, u.json.error]).toEqual([409, "plan_change_undo_unavailable"]);
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  });
});

describe("sandbox fixes rework 4: the return audit", () => {
  it("an undo on a subscription Stripe says is unpaid with our schedule still on it is unavailable (held), never 'nothing is scheduled'", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    subOf(s).status = "unpaid";
    const u = await post(s, PLAN_CHANGE_PATHS.undo, {});
    expect([u.status, u.json.error]).toEqual([409, "plan_change_undo_unavailable"]);
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
  });
});
