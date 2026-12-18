// Changing plan (Plan 14, step 2), on both targets: a Mythicshot Personal subscriber moves up to Mythicshot Essentials,
// yearly or monthly, from the Billing card, with Stripe's own preview and one confirmation (src/plan-change.ts). The
// figures are Stripe's, passed through; the billing date is reset to now in the preview and in the change; the change
// is made on the existing subscription, once, for what was shown; the plan here moves only on Stripe's signed notice;
// the bank's approval and a refused card leave Personal and nothing that could charge later. Fake Stripe only: no
// test reaches any network.
import { describe, expect, it } from "vitest";
import { makeDeps, makeDepsBefore, seedAccount } from "#harness";
import { BILLING_PATHS, billingProblems } from "../src/billing.ts";
import { PERSONAL_BYTES, PLAN_BYTES, PLAN_NAME, type BillingSettings } from "../src/billing-rules.ts";
import { clearPriceCache } from "../src/billing-prices.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { CREDIT_LINE_PATH } from "../src/credit.ts";
import { billingScript } from "../src/dash/billing.ts";
import { CHARGED_MORE, CLAIM_STALE_MS, CONFIRMED, PLAN_CHANGE_PATHS, UNCONFIRMED, dayWords, monthsAfter } from "../src/plan-change.ts";
import { PLAN_CHANGE_MORE_WORDS, PLAN_CHANGE_WORDS } from "../src/plan-change-rules.ts";
import type { Deps } from "../src/ports.ts";
import { usageOf } from "../src/usage.ts";
import { budgetSeen, send, type Json } from "./bundle.ts";
import { AFTER_0043 } from "./migration-names.ts";
import { BILLING, BILLING_ALL, OFFER_PERSONAL, PERSONAL_PRICE, YEARLY_PRICE, eventOf, notify, previewOf, sessionOf, withBilling, withShownPrice, type FakeStripe } from "./fake-stripe.ts";

import { A, DAY, MONTHLY_PRICE, S0, T0, audits, changes, confirm, monthly, personal, planOf, post, previewFor, record, site, state, updated, yearly } from "./plan-change-world.ts";

describe("the Billing card offers Change plan only to a live Personal subscription on a site that sells both prices", () => {
  it("the state answers change_plan for Personal, and no such key for a trial, an Essentials subscriber or a site without the yearly price", async () => {
    const s = await site();
    expect((await state(s, s.sb)).json).not.toHaveProperty("change_plan");
    await personal(s);
    expect((await state(s)).json).toMatchObject({ plan: "Mythicshot Personal", change_plan: ["yearly", "monthly"] });
    // A site that sells Personal and monthly only offers the monthly move.
    const t = await site({ ...BILLING, priceIdPersonal: PERSONAL_PRICE });
    await personal(t);
    expect((await state(t)).json.change_plan).toEqual(["monthly"]);
  });

  it("the box's words are the approved mockup's, with each price as Stripe gives it", () => {
    const js = billingScript(OFFER_PERSONAL);
    for (const w of Object.values(PLAN_CHANGE_WORDS)) expect(js, w).toContain(JSON.stringify(w).slice(1, -1));
    expect(js).toContain("$36 a year. 1 GB.");
    expect(js).toContain('$7 a month. 5 GB, and you can switch off the \\"Made with Mythicshot\\" line.');
    expect(js).toContain('$70 a year, two months free. 5 GB, and you can switch off the \\"Made with Mythicshot\\" line.');
    // No inline handler, no markup written as text, and only Stripe's invoice page as a place to go.
    expect(js).not.toMatch(/innerHTML|onclick=|insertAdjacentHTML/);
    expect(js).toContain('"https://invoice.stripe.com/"');
    // A site whose prices are not known yet: no box at all.
    expect(billingScript(null)).toContain("var CHANGE = null;");
  });
});

describe("the preview is Stripe's, passed through", () => {
  it("every figure is the fake's own (not worked out here), the billing date is reset to now, and the words are the mockup's", async () => {
    const s = await site();
    await personal(s);
    // Figures that do not add up on purpose: the answer must be Stripe's amount due, never lines added up.
    yearly(s, { due: 4321, total: 4321 });
    const r = await previewFor(s, "yearly");
    expect(r.status, r.text).toBe(200);
    expect(r.json.figures).toEqual({ charged_now: 4321, currency: "usd", new_plan: 7000, unused: 1800, tax: 0, credit_applied: 0, credit_left: 0, period_start: T0, period_end: T0 + 365 * DAY, card: { brand: "visa", last4: "4242" } });
    expect(r.json.total).toEqual(["Charged today to Visa ending 4242", "$43.21"]);
    expect(r.json.go).toBe("Pay $43.21 and change plan");
    const form = Object.fromEntries(s.stripe.to("/v1/invoices/create_preview")[0]!.form!);
    expect(form).toEqual({
      customer: A.customer,
      subscription: A.subscription,
      "subscription_details[items][0][id]": "si_TfftB3cKAPe0Zr",
      "subscription_details[items][0][price]": YEARLY_PRICE,
      "subscription_details[proration_behavior]": "always_invoice",
      // The sandbox (2026-12-10): the anchor as an object, and no proration date beside it.
      "subscription_details[billing_cycle_anchor][type]": "now",
    });
    // The card, read with the subscription.
    expect(s.stripe.to(`/v1/subscriptions/${A.subscription}`).filter((c) => c.method === "GET" && c.form !== null).map((c) => c.form)).toEqual([[["expand[]", "default_payment_method"]]]);
  });

  it("the yearly move charged now: the mockup's lines, total, sentence and button", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const r = await previewFor(s, "yearly");
    expect(r.json).toMatchObject({
      plan: "yearly",
      title: "Move to Mythicshot Essentials, yearly",
      lines: [["Mythicshot Essentials, one year", "$70.00"], ["Unused part of your Personal year", "-$18.00"]],
      total: ["Charged today to Visa ending 4242", "$52.00"],
      foot: `Your plan changes at once: 5 GB from today. It renews on ${dayWords(T0 + 365 * DAY)} for $70.`,
      go: "Pay $52.00 and change plan",
    });
  });

  it("the monthly move paid from credit: nothing today, and what the credit pays, in the mockup's words", async () => {
    const s = await site();
    await personal(s);
    monthly(s);
    const r = await previewFor(s, "monthly");
    expect(r.status, r.text).toBe(200);
    expect(r.json).toMatchObject({
      title: "Move to Mythicshot Essentials, monthly",
      lines: [["Mythicshot Essentials, monthly", "$7.00 a month"], ["Unused part of your Personal year, kept as credit", "$18.00"]],
      total: ["Charged today", "$0.00"],
      foot: `Your plan changes at once: 5 GB from today. The credit pays the first two months and $4.00 of the third; your Visa ending 4242 is charged $3.00 on ${dayWords(monthsAfter(T0, 2))} and $7 a month after that.`,
      go: "Change plan",
    });
    expect(r.json.figures).toMatchObject({ charged_now: 0, credit_left: 1100 });
    // Rework round 2: the monthly move changes the interval, so no anchor; its moment is pinned instead.
    expect(Object.fromEntries(s.stripe.to("/v1/invoices/create_preview")[0]!.form!)["subscription_details[proration_date]"]).toBe(String(S0));
  });

  it("an answer of a shape not taken (a line of another price) is refused, recorded, and nothing is pinned", async () => {
    const s = await site();
    await personal(s);
    yearly(s, { extraLine: { amount: 500, period: { start: S0, end: S0 + 10 }, pricing: { price_details: { price: "price_SOMETHING_ELSE" } } } });
    expect((await previewFor(s, "yearly")).status).toBe(502);
    expect(await record(s, s.a.workspaceId)).toBeNull();
    expect(await s.deps.db.all("SELECT detail FROM audit WHERE event = 'billing_answer_refused'")).toEqual([{ detail: '{"call":"plan_change_preview","field":"lines"}' }]);
  });
});

describe("confirming", () => {
  it("yearly, charged now: the price changes on the existing subscription, for the preview's moment, once; the plan moves only on Stripe's notice, with 5 GB and the switch", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    const r = await confirm(s, p.json.token);
    expect(r.status, r.text).toBe(200);
    expect(r.json).toEqual({ outcome: "changed", plan: "yearly", name: "Mythicshot Essentials, yearly" });
    // One change, of the existing subscription's one item, never a cancel or a new checkout.
    const made = changes(s);
    expect(made).toHaveLength(1);
    expect(made[0]!.path).toBe(`/v1/subscriptions/${A.subscription}`);
    expect(made[0]!.key).toBe(`plan_change_${s.a.workspaceId}_${p.json.token}`);
    expect(Object.fromEntries(made[0]!.form!)).toEqual({
      "items[0][id]": "si_TfftB3cKAPe0Zr",
      "items[0][price]": YEARLY_PRICE,
      proration_behavior: "always_invoice",
      [CONFIRMED.updateAnchor[0]]: CONFIRMED.updateAnchor[1],
      payment_behavior: "pending_if_incomplete",
      "expand[]": CONFIRMED.updateExpand,
    });
    expect(s.stripe.calls.filter((c) => c.method === "DELETE" || c.path === "/v1/checkout/sessions")).toHaveLength(1); // the Personal checkout only
    // Before Stripe's notice, nothing here changed: still Personal, 1 GB, the switch locked.
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PERSONAL_BYTES);
    // Stripe's notice: Essentials yearly, 5 GB, the "Made with Mythicshot" switch unlocked, the card says so.
    expect((await updated(s)).status).toBe(200);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: "yearly", mark: null });
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PLAN_BYTES);
    const credit = await send(s.deps, "GET", CREDIT_LINE_PATH, { headers: s.sa.headers });
    expect(credit.json).toMatchObject({ may_hide: true, locked: null });
    expect((await state(s)).json).toMatchObject({ state: "subscribed", plan: PLAN_NAME, interval: "year", price: "$70 a year", allowance_bytes: PLAN_BYTES });
    // Now an Essentials subscriber, it may move down to Personal (Plan 14 step 3), and to nothing else.
    expect((await state(s)).json.change_plan).toEqual(["personal"]);
    expect(await audits(s, s.a.workspaceId)).toEqual([
      ["plan_change_requested", { plan: "yearly", plan_was: "personal", amount: 5200, currency: "usd" }],
      ["plan_change_outcome", { outcome: "changed", plan: "yearly", plan_was: "personal" }],
    ]);
    // The record holds no address and no card detail; of the card only its payment method's id (rework round 3, D4).
    expect(JSON.stringify(await record(s, s.a.workspaceId))).not.toMatch(/@|exp_|4242|visa/);
  });

  it("monthly, paid from credit: nothing charged now, the change made, and Essentials monthly on the notice", async () => {
    const s = await site();
    await personal(s);
    monthly(s);
    s.stripe.change = "credit";
    const p = await previewFor(s, "monthly");
    const r = await confirm(s, p.json.token);
    expect(r.json).toMatchObject({ outcome: "changed", plan: "monthly" });
    expect(Object.fromEntries(changes(s)[0]!.form!)).toMatchObject({ "items[0][price]": MONTHLY_PRICE, [UNCONFIRMED.monthlyProration]: String(S0) });
    expect(Object.keys(Object.fromEntries(changes(s)[0]!.form!)).some((k) => k.startsWith("billing_cycle_anchor"))).toBe(false);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
    await updated(s);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: "monthly", mark: null });
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PLAN_BYTES);
  });

  it("the card is refused: still Personal at Stripe and here, the change's invoice voided at once, the failed payment's step", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    const r = await confirm(s, p.json.token);
    expect(r.json).toEqual({ outcome: "failed" });
    const inv = [...s.stripe.invoices.values()].filter((i) => i.billing_reason === "subscription_update");
    expect(inv.map((i) => i.status)).toEqual(["void"]);
    expect(s.stripe.subscriptions.get(A.subscription)!.items.data[0].price.id).toBe(PERSONAL_PRICE);
    // The notices that follow change nothing, and once the pending update lapses there is nothing left to pay.
    await notify(s.deps, eventOf("invoice.payment_failed", { id: inv[0]!.id, customer: A.customer }));
    await updated(s);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
    expect([...s.stripe.invoices.values()].filter((i) => i.status === "open")).toEqual([]);
    expect(await audits(s, s.a.workspaceId)).toEqual([
      ["plan_change_requested", { plan: "yearly", plan_was: "personal", amount: 5200, currency: "usd" }],
      ["plan_change_outcome", { outcome: "card_failed", plan: "yearly", plan_was: "personal", voided: 1 }],
    ]);
    // A repeat of the same confirmation says the same, and asks Stripe for no second change.
    expect((await confirm(s, p.json.token)).json).toEqual({ outcome: "failed" });
    expect(changes(s)).toHaveLength(1);
    // A new card and a new preview: the change can be made again.
    s.stripe.change = "paid";
    const again = await previewFor(s, "yearly");
    expect(again.status, again.text).toBe(200);
    expect((await confirm(s, again.json.token)).json.outcome).toBe("changed");
  });

  it("Stripe refuses the card outright (402): the open invoice the attempt left is voided, the failed step, nothing changed", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "card_error";
    const p = await previewFor(s, "yearly");
    expect((await confirm(s, p.json.token)).json).toEqual({ outcome: "failed" });
    expect([...s.stripe.invoices.values()].filter((i) => i.billing_reason === "subscription_update").map((i) => i.status)).toEqual(["void"]);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
  });

  it("the void of a refused card's invoice gets no answer: tried again at Stripe's next notice, then nothing is left open", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    s.stripe.voidDown = true;
    // Rework B10: not "nothing was charged" while Stripe has not confirmed the attempt closed.
    expect((await confirm(s, p.json.token)).json).toEqual({ outcome: "failed", closed: false });
    expect((await record(s, s.a.workspaceId))!.state).toBe("void_due");
    s.stripe.voidDown = false;
    // While Stripe still holds its pending update nothing is voided under it; once it lapses, the next notice does.
    await notify(s.deps, eventOf("invoice.payment_failed", { id: "in_x", customer: A.customer }));
    s.stripe.lapsePending(A.subscription);
    await notify(s.deps, eventOf("invoice.payment_failed", { id: "in_x", customer: A.customer }));
    expect([...s.stripe.invoices.values()].filter((i) => i.status === "open")).toEqual([]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("failed");
  });

  it("the bank wants to approve: sent to Stripe's page, Personal until the payment is made, then Essentials on the notice", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    const r = await confirm(s, p.json.token);
    expect(r.json.outcome).toBe("bank");
    expect(r.json.url).toMatch(/^https:\/\/invoice\.stripe\.com\//);
    // The notices while it waits change nothing; asking for a preview again shows the same page to finish.
    await notify(s.deps, eventOf("invoice.payment_failed", { id: "in_x", customer: A.customer }));
    await updated(s);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
    const again = await previewFor(s, "yearly");
    expect(again.status).toBe(409);
    expect(again.json).toMatchObject({ error: "payment_pending", url: r.json.url });
    // Paid on Stripe's page: Stripe applies the pending update, and its notices (twice, and out of order) move the plan once.
    const inv = [...s.stripe.invoices.values()].find((i) => i.status === "open")!;
    s.stripe.payInvoice(inv.id);
    await notify(s.deps, eventOf("invoice.paid", { id: inv.id, customer: A.customer }));
    await updated(s);
    await notify(s.deps, eventOf("invoice.paid", { id: inv.id, customer: A.customer }));
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: "yearly", mark: null });
    expect(await audits(s, s.a.workspaceId)).toEqual([
      ["plan_change_requested", { plan: "yearly", plan_was: "personal", amount: 5200, currency: "usd" }],
      ["plan_change_outcome", { outcome: "bank_approval", plan: "yearly", plan_was: "personal" }],
      ["plan_change_outcome", { outcome: "changed", plan: "yearly", plan_was: "personal", bank: 1 }],
    ]);
  });

  it("the bank's approval never comes: once Stripe's pending update is gone, the next notice voids its invoice at once, so it can never be paid later", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    expect((await confirm(s, p.json.token)).json.outcome).toBe("bank");
    const inv = [...s.stripe.invoices.values()].find((i) => i.status === "open")!;
    // While Stripe holds its pending update, a notice voids nothing under it.
    await updated(s);
    expect(s.stripe.invoices.get(inv.id)!.status).toBe("open");
    // Rework B2: Stripe's own lapse (no pending update, the old price) is enough: no clock.
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(s.stripe.invoices.get(inv.id)!.status).toBe("void");
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", { outcome: "expired", plan: "yearly", plan_was: "personal", voided: 1 }]);
    // And a new preview works again.
    s.stripe.change = "paid";
    expect((await previewFor(s, "yearly")).status).toBe(200);
  });

  it("an invoice paid after Stripe's pending update lapsed, without the change: a billing problem for the admin, never silent", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    await confirm(s, p.json.token);
    const inv = [...s.stripe.invoices.values()].find((i) => i.status === "open")!;
    s.stripe.lapsePending(A.subscription);
    s.stripe.payInvoice(inv.id);
    s.tick(25 * 3_600_000);
    await updated(s);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
    expect((await billingProblems(s.deps)).recent.map((r) => r.event)).toContain("plan_change_outcome");
  });
});

describe("never more than confirmed", () => {
  it("Stripe's invoice for more than the preview, while the bank asks: voided at once, nothing charged; paid for more: a billing problem, said in a fixed line", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    s.stripe.change = "more";
    const errors: unknown[] = [];
    const real = console.error;
    console.error = (...a: unknown[]) => void errors.push(a[0]);
    try {
      // "more" is paid at once by the fake: recorded as a problem with differs.
      const r = await confirm(s, p.json.token);
      expect(r.json.outcome).toBe("changed");
    } finally {
      console.error = real;
    }
    expect(errors).toContain(CHARGED_MORE);
    // And, a yearly change within the cap, the difference credited (the owner's decision, rework round 3 B).
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", { outcome: "changed", plan: "yearly", plan_was: "personal", differs: 1, credited: 100 }]);
    expect((await billingProblems(s.deps)).recent.map((x) => x.event)).toContain("plan_change_outcome");
  });

  it("Stripe gives no definite answer about the subscription: the page says so, nothing changed, and the same confirmation may be sent again", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    s.stripe.failing.add(`/v1/subscriptions/${A.subscription}`);
    // 500 first: no definite answer, the same confirmation may be sent again.
    expect((await confirm(s, p.json.token)).status).toBe(502);
    expect((await record(s, s.a.workspaceId))!.state).toBe("unknown");
    s.stripe.failing.clear();
    // Rework B9: busy a moment after, sent again once the claim is stale.
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_busy");
    s.tick(CLAIM_STALE_MS + 1000);
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
  });
});

describe("one change at Stripe at most", () => {
  it("a double click: two confirmations at once make one change; the second is told it is in progress or gets the same outcome", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    const [one, two] = await Promise.all([confirm(s, p.json.token), confirm(s, p.json.token)]);
    expect([one.status, two.status].sort()).toEqual(one.status === two.status ? [200, 200] : [200, 409]);
    expect(changes(s)).toHaveLength(1);
    expect(s.stripe.changesMade).toBe(1);
    // A retry after: the same outcome, no second change.
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
    expect(s.stripe.changesMade).toBe(1);
    expect((await audits(s, s.a.workspaceId)).filter((a) => a[0] === "plan_change_requested")).toHaveLength(1);
  });

  it("two tabs: the older preview is refused once a newer one exists, and only one change is made", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const first = await previewFor(s, "yearly");
    const second = await previewFor(s, "yearly");
    expect((await confirm(s, first.json.token)).json.error).toBe("plan_change_stale");
    expect(changes(s)).toHaveLength(0);
    expect((await confirm(s, second.json.token)).json.outcome).toBe("changed");
    // The first tab tries again after: still refused, nothing more at Stripe.
    expect((await confirm(s, first.json.token)).status).toBe(409);
    expect(s.stripe.changesMade).toBe(1);
  });

  it("the answer of the change is lost: the same confirmation sent again replays Stripe's first answer with the same key, never a second change", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        throw new Error("connection reset");
      }
    };
    expect((await confirm(s, p.json.token)).status).toBe(502);
    expect((await record(s, s.a.workspaceId))!.state).toBe("unknown");
    s.tick(CLAIM_STALE_MS + 1000);
    const again = await confirm(s, p.json.token);
    expect(again.json.outcome).toBe("changed");
    expect(s.stripe.changesMade).toBe(1);
    expect(changes(s).map((c) => c.key)).toEqual([`plan_change_${s.a.workspaceId}_${p.json.token}`, `plan_change_${s.a.workspaceId}_${p.json.token}`]);
    expect(await audits(s, s.a.workspaceId)).toEqual([
      ["plan_change_requested", { plan: "yearly", plan_was: "personal", amount: 5200, currency: "usd" }],
      ["plan_change_outcome", { outcome: "no_answer", plan: "yearly", plan_was: "personal" }],
      ["plan_change_requested", { plan: "yearly", plan_was: "personal", amount: 5200, currency: "usd", again: 1 }],
      ["plan_change_outcome", { outcome: "changed", plan: "yearly", plan_was: "personal" }],
    ]);
  });

  it("a preview older than its life is refused: ask again", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    s.tick(16 * 60_000);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_stale");
    expect(changes(s)).toHaveLength(0);
  });
});

describe("the subscription changed between the preview and the confirmation: refused, nothing charged", () => {
  it("the amount Stripe works out now differs", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    yearly(s, { due: 5300, total: 5300 });
    const r = await confirm(s, p.json.token);
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("plan_change_changed");
    expect(changes(s)).toHaveLength(0);
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", { outcome: "refused", plan: "yearly", plan_was: "personal" }]);
  });

  for (const [what, change] of [
    ["cancelled at the period's end", (sub: Json) => void (sub.cancel_at_period_end = true)],
    ["on another price", (sub: Json) => void (sub.items.data[0].price = { id: MONTHLY_PRICE, object: "price", recurring: { interval: "month" } })],
    ["past due", (sub: Json) => void (sub.status = "past_due")],
    ["with a pending update", (sub: Json) => void (sub.pending_update = { expires_at: S0 + 3600 })],
  ] as const) {
    it(`the subscription is now ${what}`, async () => {
      const s = await site();
      await personal(s);
      yearly(s);
      const p = await previewFor(s, "yearly");
      change(s.stripe.subscriptions.get(A.subscription)!);
      const r = await confirm(s, p.json.token);
      expect(r.status).toBe(409);
      expect(changes(s)).toHaveLength(0);
    });
  }
});

describe("isolation and who may change plan", () => {
  it("the workspace is the session's alone: B cannot confirm A's preview, a body naming anything else is refused, and A's change leaves B as it was", async () => {
    const s = await site();
    await personal(s);
    await personal(s, s.b.workspaceId, s.sb, { customer: "cus_B", subscription: "sub_B" });
    yearly(s);
    const p = await previewFor(s, "yearly");
    const bBefore = await s.deps.db.first("SELECT * FROM workspace WHERE id = ?", [s.b.workspaceId]);
    expect((await confirm(s, p.json.token, s.sb)).json.error).toBe("plan_change_stale");
    expect((await post(s, PLAN_CHANGE_PATHS.preview, { plan: "yearly", workspace_id: s.a.workspaceId }, s.sb)).status).toBe(400);
    expect((await post(s, PLAN_CHANGE_PATHS.confirm, { token: p.json.token, workspace: s.a.workspaceId }, s.sb)).status).toBe(400);
    expect(changes(s)).toHaveLength(0);
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
    expect(await s.deps.db.first("SELECT * FROM workspace WHERE id = ?", [s.b.workspaceId])).toEqual(bBefore);
    expect(changes(s).every((c) => c.path === `/v1/subscriptions/${A.subscription}`)).toBe(true);
    // No session (a token, or nothing): no such request for it.
    expect((await send(s.deps, "POST", PLAN_CHANGE_PATHS.preview, { token: s.a.token, headers: { "content-type": "application/json" }, body: '{"plan":"yearly"}' })).status).toBe(401);
  });

  it("a trial, a lapsed subscription, an exempt workspace, a plan given for free, an Essentials subscriber, a cancelling or past-due one: refused, Stripe never asked for a preview", async () => {
    const s = await site();
    const ws = s.b.workspaceId;
    const set = (sql: string) => s.deps.db.run(`UPDATE workspace SET ${sql} WHERE id = ?`, [ws]);
    const tryIt = async () => (await previewFor(s, "yearly", s.sb)).status;
    // On its trial.
    expect(await tryIt()).toBe(409);
    // Exempt (made while billing was off).
    await set("billing_trial = 0");
    expect(await tryIt()).toBe(409);
    await set("billing_trial = 1");
    // A plan given for free.
    await set("granted_plan = 'essentials', granted_until = NULL, granted_at = 1");
    expect(await tryIt()).toBe(409);
    await set("granted_plan = NULL, granted_at = NULL");
    // An Essentials subscriber.
    s.stripe.subscription("sub_B", "cus_B", "active", { price: YEARLY_PRICE, periodEnd: S0 + 100 * 86_400 });
    await set(`stripe_customer_id = 'cus_B', stripe_subscription_id = 'sub_B', subscription_status = 'active', subscription_period_end = ${T0 + 100 * DAY}, subscription_plan = 'yearly'`);
    expect(await tryIt()).toBe(409);
    // Personal, but cancelling, then past due.
    await set("subscription_plan = NULL, subscription_plan_personal = 1, subscription_cancel_at_period_end = 1");
    expect(await tryIt()).toBe(409);
    await set("subscription_cancel_at_period_end = 0, subscription_status = 'past_due'");
    expect(await tryIt()).toBe(409);
    // Lapsed: read-only.
    await set(`subscription_status = 'canceled', subscription_ended_at = ${T0 - DAY}`);
    expect(await tryIt()).toBe(402);
    expect(s.stripe.to("/v1/invoices/create_preview")).toEqual([]);
    expect((await state(s, s.sb)).json).not.toHaveProperty("change_plan");
  });

  it("read-only (a live status Stripe cannot confirm for too long) and a disabled account cannot change plan", async () => {
    const s = await site();
    await personal(s);
    // The period ended long ago and Stripe cannot be asked: read-only for writes.
    await s.deps.db.run("UPDATE workspace SET subscription_period_end = ? WHERE id = ?", [T0 - 10 * DAY, s.a.workspaceId]);
    s.stripe.down = true;
    yearly(s);
    expect((await previewFor(s, "yearly")).status).toBe(402);
    s.stripe.down = false;
    await s.deps.db.run("UPDATE workspace SET subscription_period_end = ? WHERE id = ?", [T0 + 100 * DAY, s.a.workspaceId]);
    const p = await previewFor(s, "yearly");
    expect(p.status).toBe(200);
    // Disabled after the preview: the confirmation is refused, nothing at Stripe.
    await s.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [s.a.userId]);
    expect((await confirm(s, p.json.token)).status).not.toBe(200);
    expect(changes(s)).toHaveLength(0);
  });

  it("without billing neither request exists and the state has no change_plan", async () => {
    const { deps } = await makeDeps({ siteHost: "tours.example.com" });
    await seedAccount(deps, { username: "siteadmin", admin: true });
    const a = await seedAccount(deps, { username: "alpha" });
    const h = await sessionOf(deps, a.userId);
    for (const path of Object.values(PLAN_CHANGE_PATHS)) expect((await send(deps, "POST", path, { headers: { ...h.headers, "content-type": "application/json" }, body: "{}" })).status).toBe(404);
  });
});

describe("a database before migration 0051", () => {
  it("serves the state and the Account page as before, and the preview says the database must be updated first", async () => {
    const before = await makeDepsBefore((n) => n < "0051", { siteHost: "tours.example.com" });
    before.deps.now = () => T0;
    const stripe = withBilling(before.deps, BILLING_ALL);
    await seedAccount(before.deps, { username: "siteadmin", admin: true });
    const a = await seedAccount(before.deps, { username: "alpha" });
    const h = await sessionOf(before.deps, a.userId);
    stripe.subscription(A.subscription, A.customer, "active", { price: PERSONAL_PRICE, periodEnd: S0 + 100 * 86_400 });
    await before.deps.db.run(`UPDATE workspace SET stripe_customer_id = 'cus_A', stripe_subscription_id = 'sub_A', subscription_status = 'active', subscription_period_end = ${T0 + 100 * DAY}, subscription_plan_personal = 1 WHERE id = ?`, [a.workspaceId]);
    expect((await send(before.deps, "GET", BILLING_PATHS.state, { headers: h.headers })).status).toBe(200);
    expect((await send(before.deps, "GET", "/account", { headers: h.headers })).status).toBe(200);
    const r = await send(before.deps, "POST", PLAN_CHANGE_PATHS.preview, { headers: { ...h.headers, "content-type": "application/json" }, body: '{"plan":"yearly"}' });
    expect(r.status).toBe(503);
    expect(r.json.error).toBe("plan_change_unavailable");
    // A notice on that database is taken as before.
    expect((await notify(before.deps, eventOf("customer.subscription.updated", { id: A.subscription, customer: A.customer }))).status).toBe(200);
    // 0051, and every migration after it (0052, the ideas board), each applied once, in order.
    expect(await before.migrate()).toEqual(AFTER_0043.filter((n) => n >= "0051"));
  });
});

describe("the call budget", () => {
  it("both requests in their heaviest paths stay within the Worker's budget", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    // The heaviest preview: the prices not kept (read from Stripe), and a refused card's void still due, settled first.
    s.stripe.change = "fails";
    s.stripe.voidDown = true;
    budgetSeen.clear();
    const first = await previewFor(s, "yearly");
    // The heaviest confirmation: the subscription and the preview read again, the change, its void (refused, then read).
    expect((await confirm(s, first.json.token)).json.outcome).toBe("failed");
    s.stripe.voidDown = false;
    s.stripe.lapsePending(A.subscription);
    clearPriceCache();
    s.stripe.change = "paid";
    const second = await previewFor(s, "yearly");
    expect(second.status, second.text).toBe(200);
    const preview = budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.preview}`)!;
    const confirmed = budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.confirm}`)!;
    console.log(`plan change calls: preview ${preview}, confirm ${confirmed} (budget ${SUBREQUEST_BUDGET})`);
    expect(preview).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(confirmed).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    // And Stripe's notice with a change to settle.
    budgetSeen.clear();
    s.stripe.change = "bank";
    const third = await previewFor(s, "yearly");
    await confirm(s, third.json.token);
    s.stripe.lapsePending(A.subscription);
    s.tick(25 * 3_600_000);
    await updated(s);
    const notice = budgetSeen.get("POST /api/v1/billing/webhook")!;
    console.log(`a notice that settles a lapsed change: ${notice} calls`);
    expect(notice).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });
});

describe("the sentences the mockup does not have are marked", () => {
  it("are kept apart, as UNAPPROVED wording", () => {
    expect(PLAN_CHANGE_MORE_WORDS.waiting).toBe("Your plan changes as soon as Stripe confirms it.");
  });
});
