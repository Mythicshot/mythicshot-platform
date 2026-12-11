// Changing plan, Plan 14 step 3, on both targets: an Essentials subscriber chooses Mythicshot Personal; nothing is
// charged and nothing changes now; the move is scheduled at Stripe for the end of the paid period (a schedule made from
// the subscription, a second phase on the Personal price), shown on the Billing card with its date and an undo; on the
// day Stripe changes the price and the plan follows its notice. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { BILLING_PATHS, prepareDeletion } from "../src/billing.ts";
import { PERSONAL_BYTES, PLAN_BYTES, type BillingSettings } from "../src/billing-rules.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { CREDIT_LINE_PATH } from "../src/credit.ts";
import { PLAN_CHANGE_PATHS, dayWords } from "../src/plan-change.ts";
import { DOWN_WORDS, downScreen } from "../src/plan-change-down.ts";
import { usageOf } from "../src/usage.ts";
import { budgetSeen, send, type Json } from "./bundle.ts";
import { BILLING, BILLING_ALL, PERSONAL_PRICE, YEARLY_PRICE, eventOf, notify, withShownPrice } from "./fake-stripe.ts";
import { A, DAY, S0, T0, confirm, planOf, post, previewFor, record, site, state, updated, type Site, type Who } from "./plan-change-world.ts";

const END = S0 + 200 * 86_400;
const MONTHLY = BILLING.priceId!;
const scheduleCalls = (s: Site) => s.stripe.calls.filter((c) => c.path.startsWith("/v1/subscription_schedules"));
const undo = (s: Site, who: Who = s.sa) => post(s, PLAN_CHANGE_PATHS.undo, {}, who);
const audits = async (s: Site) => (await s.deps.db.all<{ event: string; detail: string | null }>("SELECT event, detail FROM audit WHERE workspace_id = ? AND event LIKE 'plan_change_%' ORDER BY seq", [s.a.workspaceId])).map((r) => [r.event, JSON.parse(r.detail ?? "null")]);

/** A's Essentials subscription (yearly unless said), through a checkout and Stripe's notice, its period ending at END. */
async function essentials(s: Site, plan: "yearly" | "monthly" = "yearly") {
  const r = await post(s, BILLING_PATHS.checkout, withShownPrice(JSON.stringify({ plan })));
  expect(r.status, r.text).toBe(200);
  const cs = (await s.deps.db.first<Json>("SELECT checkout_session_id FROM workspace WHERE id = ?", [s.a.workspaceId]))!.checkout_session_id as string;
  s.stripe.subscription(A.subscription, A.customer, "active", { price: plan === "yearly" ? YEARLY_PRICE : MONTHLY, periodEnd: END });
  s.stripe.subscriptions.get(A.subscription)!.items.data[0].current_period_start = END - (plan === "yearly" ? 365 : 31) * 86_400;
  s.stripe.card(A.subscription, "visa", "4242");
  const n = await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: s.a.workspaceId, customer: A.customer, subscription: A.subscription, payment_status: "paid" }));
  expect(n.status, n.text).toBe(200);
}

async function scheduled(s: Site) {
  const p = await previewFor(s, "personal");
  expect(p.status, p.text).toBe(200);
  const c = await confirm(s, p.json.token);
  expect(c.json, c.text).toEqual({ outcome: "scheduled", plan: "personal", at: END * 1000 });
  return p;
}

describe("offered to an Essentials subscriber where both plans are sold", () => {
  it("the state offers Personal; a site that does not sell Personal offers nothing", async () => {
    const s = await site();
    await essentials(s);
    expect((await state(s)).json.change_plan).toEqual(["personal"]);
    const t = await site({ ...BILLING, priceIdYearly: YEARLY_PRICE } as BillingSettings);
    await essentials(t);
    expect((await state(t)).json).not.toHaveProperty("change_plan");
    // What the card and the box do with these answers is run in test/node-dash-plan-change-down.test.ts.
  });
});

describe("the preview and the schedule", () => {
  it("nothing charged today, the mockup's lines, and the schedule made from the subscription with a second phase on the Personal price", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    expect(p.json).toMatchObject({
      plan: "personal",
      title: "Move to Mythicshot Personal",
      lines: [["You keep Mythicshot Essentials until", dayWords(END * 1000)], ["Then Mythicshot Personal, one year", "$36.00"]],
      total: ["Charged today", "$0.00"],
      foot: `Nothing is sent back for the time already paid. You can undo this until ${dayWords(END * 1000)}.`,
      go: `Change on ${dayWords(END * 1000)}`,
      warn: null,
    });
    expect(scheduleCalls(s)).toEqual([]);
    const c = await confirm(s, p.json.token);
    expect(c.json).toEqual({ outcome: "scheduled", plan: "personal", at: END * 1000 });
    const calls = scheduleCalls(s);
    expect(calls.map((x) => x.path.replace(/sub_sched_[A-Za-z0-9]+/, "<id>"))).toEqual(["/v1/subscription_schedules", "/v1/subscription_schedules/<id>"]);
    expect(Object.fromEntries(calls[0]!.form!)).toEqual({ from_subscription: A.subscription });
    expect(Object.fromEntries(calls[1]!.form!)).toMatchObject({
      "phases[0][items][0][price]": YEARLY_PRICE,
      "phases[0][end_date]": String(END),
      "phases[1][items][0][price]": PERSONAL_PRICE,
      // As the sandbox takes it (2026-12-11): a year's duration and the billing date reset at the Personal phase.
      "phases[1][duration][interval]": "year",
      "phases[1][duration][interval_count]": "1",
      "phases[1][billing_cycle_anchor]": "phase_start",
      end_behavior: "release",
    });
    // Nothing changed now: no invoice, no price, the plan as it was.
    expect(s.stripe.subscriptions.get(A.subscription)!.items.data[0].price.id).toBe(YEARLY_PRICE);
    // No invoice made or touched: one preview of the day's invoice, the money check (sandbox fixes 4).
    expect(s.stripe.calls.filter((x) => x.path.startsWith("/v1/invoices")).map((x) => x.path)).toEqual(["/v1/invoices/create_preview"]);
    expect(s.stripe.invoices.size).toBe(0);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: "yearly", mark: null });
    // The card shows the scheduled change, and offers no other move until it is undone.
    const st = (await state(s)).json;
    expect(st.scheduled_change).toEqual({ plan: "Mythicshot Personal", at: END * 1000, undo: true });
    expect(st).not.toHaveProperty("change_plan");
    expect(await audits(s)).toEqual([
      ["plan_change_requested", { plan: "personal", plan_was: "yearly", amount: 0, currency: "usd" }],
      ["plan_change_outcome", { outcome: "scheduled", plan: "personal", plan_was: "yearly" }],
    ]);
  });

  it("a workspace using more than Personal's allowance is told so before confirming, in the storage rule's words", () => {
    const sc = downScreen({ ends: END * 1000, amount: 3600, cur: "usd", used: Math.round(2.4 * 1024 ** 3), allowance: PERSONAL_BYTES });
    expect(sc.warn).toBe("You are using 2.4 GB and Mythicshot Personal has 1 GB. Nothing is deleted, but new uploads are refused until you make room.");
    expect(downScreen({ ends: END * 1000, amount: 3600, cur: "usd", used: 10, allowance: PERSONAL_BYTES }).warn).toBeNull();
  });

  it("a monthly subscriber is moved at the end of its month", async () => {
    const s = await site();
    await essentials(s, "monthly");
    await scheduled(s);
    expect(Object.fromEntries(scheduleCalls(s)[1]!.form!)["phases[0][items][0][price]"]).toBe(MONTHLY);
  });
});

describe("undo, the day, and failures", () => {
  it("undo releases the schedule: the subscription goes on as it was, the card says so", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const u = await undo(s);
    expect(u.json).toEqual({ outcome: "kept" });
    const sch = [...s.stripe.schedules.values()][0]!;
    expect(sch.status).toBe("released");
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
    expect((await state(s)).json).not.toHaveProperty("scheduled_change");
    expect((await state(s)).json.change_plan).toEqual(["personal"]);
    expect((await audits(s)).at(-1)).toEqual(["plan_change_undone", { plan: "personal", plan_was: "yearly", by: "account" }]);
    // A second undo: nothing to undo.
    expect((await undo(s)).status).toBe(409);
  });

  it("on the day Stripe changes the price: Personal, 1 GB, the line always shown; a failed charge then is the usual past due", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    // The fake moves to the next phase when told (the session of this test would not last the 200 days to the day).
    s.tick(DAY);
    s.stripe.applyScheduleOn(A.subscription);
    expect((await updated(s)).status).toBe(200);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PERSONAL_BYTES);
    expect((await send(s.deps, "GET", CREDIT_LINE_PATH, { headers: s.sa.headers })).json).toMatchObject({ may_hide: false, locked: "personal" });
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_done");
    expect((await state(s)).json).not.toHaveProperty("scheduled_change");
    // The $36 at the changeover failed: Stripe says past due; the existing rule applies.
    s.stripe.subscriptions.get(A.subscription)!.status = "past_due";
    await notify(s.deps, eventOf("invoice.payment_failed", { id: "in_1x", customer: A.customer, billing_reason: "subscription_cycle" }));
    const st = (await state(s)).json;
    expect([st.state, st.plan]).toEqual(["past_due", "Mythicshot Personal"]);
    expect(await s.deps.db.all("SELECT detail FROM audit WHERE event = 'billing_payment_failed'")).toEqual([{ detail: '{"stage":"renewal"}' }]);
  });

  it("the schedule released or changed outside the site (an admin in Stripe), or the subscription cancelled in Stripe's page: the card stops showing it", async () => {
    for (const how of ["released", "cancelled"] as const) {
      const s = await site();
      await essentials(s);
      await scheduled(s);
      const sch = [...s.stripe.schedules.values()][0]!;
      if (how === "released") {
        sch.status = "released";
        s.stripe.subscriptions.get(A.subscription)!.schedule = null;
      } else {
        s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
        sch.status = "canceled";
        s.stripe.subscriptions.get(A.subscription)!.schedule = null;
      }
      await updated(s);
      expect((await record(s, s.a.workspaceId))!.state, how).toBe("down_gone");
      expect((await state(s)).json, how).not.toHaveProperty("scheduled_change");
    }
  });

  it("cancelled on Stripe's page while Stripe keeps the schedule attached: the schedule is released, so nothing is charged on the day", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    s.stripe.subscriptions.get(A.subscription)!.cancel_at_period_end = true;
    await updated(s);
    expect([...s.stripe.schedules.values()][0]!.status).toBe("released");
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_gone");
    expect((await state(s)).json).not.toHaveProperty("scheduled_change");
  });

  it("an admin who edited the schedule's phases in Stripe: the sweep finds it is no longer the move and holds it for a person (rework 4 item 2)", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    const sch = [...s.stripe.schedules.values()][0]!;
    sch.phases[1].items[0].price = MONTHLY;
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!).toMatchObject({ state: "down_scheduled", stuck: 1, stuckFrom: "foreign" });
  });

  it("the answer to the schedule's creation is lost: the same confirmation sent again makes one schedule", async () => {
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
    s.tick(31_000);
    expect((await confirm(s, p.json.token)).json.outcome).toBe("scheduled");
    expect(s.stripe.schedules.size).toBe(1);
    // Twice more, at once: one schedule still.
    const again = await Promise.all([confirm(s, p.json.token), confirm(s, p.json.token)]);
    expect(again.every((r) => r.json.outcome === "scheduled" || r.json.error === "plan_change_busy")).toBe(true);
    expect(s.stripe.schedules.size).toBe(1);
  });

  it("the second step fails after the schedule was made: the schedule is released, nothing is left at Stripe", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && /^\/v1\/subscription_schedules\/sub_sched_/.test(call.path) && !call.path.endsWith("release")) {
        s.stripe.hook = null;
        answer.status = 400;
        answer.body = { error: { type: "invalid_request_error" } };
      }
    };
    expect((await confirm(s, p.json.token)).status).toBe(502);
    expect([...s.stripe.schedules.values()].map((x) => x.status)).toEqual(["released"]);
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
  });
});

describe("settling what a lost answer left", () => {
  it("a lost answer after Stripe made the schedule, never sent again: the sweep releases it once the claim is stale; one never answered for a day is marked stuck", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === "/v1/subscription_schedules") {
        s.stripe.hook = null;
        answer.status = 500;
        answer.body = { error: { type: "api_error" } };
      }
    };
    // Stripe made the schedule (the fake answers 500 after acting): the record does not know its id.
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    expect(s.stripe.schedules.size).toBe(1);
    expect((await record(s, s.a.workspaceId))!.schedule).toBeUndefined();
    s.tick(6 * 60 * 1000);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_failed");
    expect([...s.stripe.schedules.values()].every((x) => x.status !== "active")).toBe(true);
    expect(s.stripe.subscriptions.get(A.subscription)!.schedule).toBeNull();
  });

  it("a schedule made in Stripe before the change's claim is never released by the settling", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    s.stripe.down = false;
    // An admin attached a schedule in Stripe made a day before (the record names none).
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Adminaaaaaaaaa";
    s.stripe.schedules.set("sub_sched_1Adminaaaaaaaaa", { id: "sub_sched_1Adminaaaaaaaaa", object: "subscription_schedule", created: Math.floor(s.deps.now() / 1000) - 86_400, status: "active", subscription: A.subscription, phases: [] });
    s.tick(6 * 60 * 1000);
    await billingSweep(s.deps, { removal: false });
    expect(s.stripe.schedules.get("sub_sched_1Adminaaaaaaaaa")!.status).toBe("active");
    expect(s.stripe.calls.filter((c) => c.path.endsWith("/release"))).toEqual([]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("down_failed");
  });

  it("a claim the settling cannot finish for a day is marked stuck, which the monitor mails", async () => {
    const s = await site();
    await essentials(s);
    const p = await previewFor(s, "personal");
    s.stripe.down = true;
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_no_answer");
    s.tick(25 * 60 * 60 * 1000);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
    s.stripe.down = false;
    await billingSweep(s.deps, { removal: false });
    const r = (await record(s, s.a.workspaceId))!;
    expect([r.state, r.stuck]).toEqual(["down_failed", undefined]);
  });
});

describe("what step 2 left", () => {
  it("an earlier move up whose overcharge over the cap waits for a person is never replaced by a preview of the move down", async () => {
    const s = await site();
    await essentials(s);
    const held = JSON.stringify({ v: 1, token: "c".repeat(32), state: "changed", target: "yearly", price: YEARLY_PRICE, from: PERSONAL_PRICE, sub: A.subscription, item: "si_TfftB3cKAPe0Zr", customer: A.customer, due: 5200, cur: "usd", fig: { total: 5200, tax: 0, left: 0, plus: 7000, minus: 1800, card: "pm_1Fake", start: "1 January 2027", end: "1 January 2028" }, at: s.deps.now() - 86_400_000, charged: 5350, overDue: 150 });
    await s.deps.db.run("UPDATE workspace SET plan_change = ? WHERE id = ?", [held, s.a.workspaceId]);
    const p = await previewFor(s, "personal");
    expect([p.status, p.json.error]).toEqual([409, "plan_change_stuck"]);
    expect((await s.deps.db.first<{ plan_change: string }>("SELECT plan_change FROM workspace WHERE id = ?", [s.a.workspaceId]))!.plan_change).toBe(held);
  });

  it("a confirmation of a move undone since is a token of the past, never \"scheduled\"", async () => {
    const s = await site();
    await essentials(s);
    const p = await scheduled(s);
    await undo(s);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_stale");
  });
});

describe("a free plan given", () => {
  it("a free plan given while a move is scheduled: the card keeps the scheduled line and its undo (the schedule still acts at Stripe)", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    await s.deps.db.run("UPDATE workspace SET granted_plan = 'essentials', granted_until = NULL, granted_at = ? WHERE id = ?", [s.deps.now(), s.a.workspaceId]);
    const st = (await state(s)).json;
    expect(st.scheduled_change).toEqual({ plan: "Mythicshot Personal", at: END * 1000, undo: true });
    expect(st).not.toHaveProperty("change_plan");
    expect((await undo(s)).json).toEqual({ outcome: "kept" });
  });
});

describe("isolation and the other paths", () => {
  it("B cannot undo A's move; the workspace is the session's", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    expect((await undo(s, s.sb)).status).toBe(409);
    expect([...s.stripe.schedules.values()][0]!.status).toBe("active");
    expect((await post(s, PLAN_CHANGE_PATHS.undo, { workspace: s.a.workspaceId }, s.sb)).status).toBe(400);
  });

  it("a delete releases the schedule first, with its started row", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.a.userId, () => true, true)).toBe("ok");
    expect([...s.stripe.schedules.values()][0]!.status).toBe("released");
    const started = await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'action_started' AND workspace_id = ?", [s.a.workspaceId]);
    expect(started.map((r) => JSON.parse(r.detail).action)).toContain("schedule_release");
  });

  it("a Personal subscriber whose subscription has a schedule made in Stripe is not offered the move up", async () => {
    const s = await site();
    const { personal, yearly } = await import("./plan-change-world.ts");
    await personal(s);
    yearly(s);
    s.stripe.subscriptions.get(A.subscription)!.schedule = "sub_sched_1Adminaaaaaaaaa";
    expect((await previewFor(s, "yearly")).status).toBe(409);
  });

  it("both requests and a settling notice stay within the budget", async () => {
    const s = await site();
    await essentials(s);
    budgetSeen.clear();
    await scheduled(s);
    await updated(s);
    await undo(s);
    const seen: [string, number][] = [];
    for (const r of [PLAN_CHANGE_PATHS.preview, PLAN_CHANGE_PATHS.confirm, PLAN_CHANGE_PATHS.undo, "/api/v1/billing/webhook"]) {
      const n = budgetSeen.get(`POST ${r}`)!;
      expect(n, r).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
      seen.push([r, n]);
    }
    // Metered (the worst of the paths above): a figure that grows is reviewed here.
    expect(seen).toEqual([[PLAN_CHANGE_PATHS.preview, 8], [PLAN_CHANGE_PATHS.confirm, 13], [PLAN_CHANGE_PATHS.undo, 9], ["/api/v1/billing/webhook", 7]]);
  });

  it("allowance before the day is Essentials'", async () => {
    const s = await site();
    await essentials(s);
    await scheduled(s);
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PLAN_BYTES);
  });
});

void [T0, BILLING_ALL, DOWN_WORDS];
