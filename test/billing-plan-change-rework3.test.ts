// Changing plan (Plan 14, step 2), rework round 3, on both targets: the sandbox's change call (the anchor as an
// object, a shallow expand, the payment intent read apart), the owner's credit of a yearly overcharge, late
// overcharges flagged, renewals told apart, stuck changes escalated, Stripe's own time for the window, the operator
// told, a payment method id in place of a card digest, a lost answer that can be sent again. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { billingProblems } from "../src/billing.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { billingScript } from "../src/dash/billing.ts";
import { billingPricesCheck } from "../src/monitor-checks.ts";
import type { CheckContext } from "../src/monitor.ts";
import { PLAN_CHANGE_PATHS, cardWords, previewOf as parsePreview, screenOf } from "../src/plan-change.ts";
import { CLAIM_STALE_MS, PLAN_CHANGE_MORE_WORDS } from "../src/plan-change-rules.ts";
import { type Json } from "./bundle.ts";
import { OFFER_PERSONAL, PERSONAL_PRICE, eventOf, notify, previewOf } from "./fake-stripe.ts";
import { A, DAY, MONTHLY_PRICE, S0, T0, audits, changes, confirm, personal, planOf, previewFor, record, site, updated, yearly, type Site } from "./plan-change-world.ts";

const changeInvoices = (s: Site) => [...s.stripe.invoices.values()].filter((i) => i.billing_reason === "subscription_update");
const outcomes = async (s: Site) => (await audits(s, s.a.workspaceId)).filter((a) => a[0] === "plan_change_outcome").map((a) => a[1] as Json);
const lose = (s: Site) => {
  s.stripe.hook = async (call) => {
    if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
      s.stripe.hook = null;
      throw new Error("connection reset");
    }
  };
};
const UNKNOWN_BUSY = 31_000;

describe("A: the change call as the sandbox takes it", () => {
  it("the anchor as an object, a shallow expand, and the payment intent read apart only when the payment is not paid", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    expect((await confirm(s, p.json.token)).json.outcome).toBe("bank");
    const form = Object.fromEntries(changes(s)[0]!.form!);
    expect(form["billing_cycle_anchor[type]"]).toBe("now");
    expect(form["expand[]"]).toBe("latest_invoice.payments");
    expect(s.stripe.calls.filter((c) => c.path.startsWith("/v1/payment_intents/"))).toHaveLength(1);
  });

  it("a payment Stripe says is paid needs no read of its intent", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    expect((await confirm(s, (await previewFor(s, "yearly")).json.token)).json.outcome).toBe("changed");
    expect(s.stripe.calls.filter((c) => c.path.startsWith("/v1/payment_intents/"))).toHaveLength(0);
  });
});

describe("B: a yearly change paid at once for more than confirmed: the difference credited, once, within the cap", () => {
  it("credited once with the change's key, and recorded; a resend credits nothing more", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "more";
    const p = await previewFor(s, "yearly");
    lose(s);
    expect((await confirm(s, p.json.token)).status).toBe(502);
    s.tick(UNKNOWN_BUSY);
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
    await updated(s);
    expect(s.stripe.balanceTransactions.map((t) => [t.amount, t.currency, t.customer])).toEqual([[-100, "usd", A.customer]]);
    expect((await outcomes(s)).at(-1)).toMatchObject({ outcome: "changed", differs: 1, credited: 100 });
  });

  it("never for an unpaid change (voided), never over the cap", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "more_bank";
    expect((await confirm(s, (await previewFor(s, "yearly")).json.token)).json.outcome).toBe("failed");
    expect(s.stripe.balanceTransactions).toEqual([]);
    const t = await site();
    await personal(t);
    yearly(t);
    const q = await previewFor(t, "yearly");
    t.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        t.stripe.hook = null;
        ((answer.body as Json).latest_invoice as Json).amount_due = 5200 + 150;
      }
    };
    expect((await confirm(t, q.json.token)).json.outcome).toBe("changed");
    expect(t.stripe.balanceTransactions).toEqual([]);
    expect((await outcomes(t)).at(-1)).toMatchObject({ differs: 1, credit_over_cap: 1 });
  });

  it("the credit call fails: recorded, tried again at the next clean-up, given once", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "more";
    s.stripe.balanceDown = true;
    expect((await confirm(s, (await previewFor(s, "yearly")).json.token)).json.outcome).toBe("changed");
    expect((await outcomes(s)).at(-1)).toMatchObject({ differs: 1, credit_failed: 1 });
    s.stripe.balanceDown = false;
    await updated(s);
    await updated(s);
    expect(s.stripe.balanceTransactions).toHaveLength(1);
    expect((await outcomes(s)).at(-1)).toMatchObject({ outcome: "credited", credited: 100 });
  });
});

describe("C: money review, round 3", () => {
  it("M1: a refused card's invoice paid later for more than confirmed is flagged (late, differs), a billing problem", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    s.stripe.voidDown = true;
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        ((answer.body as Json).latest_invoice as Json).amount_due = 5250;
        changeInvoices(s)[0]!.amount_due = 5250;
      }
    };
    await confirm(s, p.json.token);
    s.stripe.voidDown = false;
    s.stripe.payInvoice(changeInvoices(s)[0]!.id);
    await updated(s);
    expect((await outcomes(s)).at(-1)).toMatchObject({ outcome: "changed", late: 1, differs: 1 });
    expect((await billingProblems(s.deps)).recent.map((r) => r.event)).toContain("plan_change_outcome");
  });

  it("M2: an invoice tagged as a renewal but not one (its period does not start at the subscription's period end) is voided; a real renewal is left", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    for (const i of changeInvoices(s)) i.billing_reason = "subscription_cycle";
    s.stripe.invoices.set("in_1Renewaaaaaaaaaaaaaaaaa", { id: "in_1Renewaaaaaaaaaaaaaaaaa", object: "invoice", customer: A.customer, parent: { type: "subscription_details", subscription_details: { subscription: A.subscription } }, status: "open", billing_reason: "subscription_cycle", created: S0 + 2, period_start: S0 + 180 * 86_400 });
    s.tick(CLAIM_STALE_MS + 1000);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(s.stripe.invoices.get("in_1Renewaaaaaaaaaaaaaaaaa")!.status).toBe("open");
    expect([...s.stripe.invoices.values()].filter((i) => i.id.startsWith("in_1Change")).map((i) => i.status)).toEqual(["void"]);
  });

  it("M3: a change that cannot be settled for a day is escalated once, and the subscriber is told the truth", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    s.stripe.lapsePending(A.subscription);
    s.stripe.failing.add("/v1/invoices");
    for (let i = 0; i < 3; i++) {
      s.tick(13 * 3_600_000);
      await updated(s);
    }
    const stuck = (await outcomes(s)).filter((o) => o.outcome === "stuck");
    expect(stuck).toHaveLength(1);
    expect((await billingProblems(s.deps)).recent.map((r) => r.event)).toContain("plan_change_outcome");
    const r = await previewFor(s, "yearly");
    expect([r.status, r.json.error]).toEqual([409, "plan_change_stuck"]);
  });

  it("M4: Stripe's clock twenty minutes ahead of ours: the change's invoice is still found by Stripe's own time", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.skewMs = 20 * 60_000;
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    s.tick(CLAIM_STALE_MS + 1000);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
  });

  it("M5: the target price arrived another way: the change's own open invoice is voided before it is written changed", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.stripe.lapsePending(A.subscription);
    s.stripe.subscription(A.subscription, A.customer, "active", { price: "price_FAKE_YEARLY", periodEnd: S0 + 365 * 86_400 });
    await updated(s);
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("changed");
  });

  it("M7: a draft invoice of the change in its window is deleted", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    for (const i of changeInvoices(s)) i.status = "draft";
    s.tick(CLAIM_STALE_MS + 1000);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(changeInvoices(s)).toEqual([]);
  });

  it("M8: a payment in flight for more than confirmed that then fails leaves no differs; a vanished invoice is not counted voided", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "processing";
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        ((answer.body as Json).latest_invoice as Json).amount_due = 5300;
      }
    };
    await confirm(s, p.json.token);
    const inv = changeInvoices(s)[0]!;
    s.stripe.invoices.delete(inv.id);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    const rows = await outcomes(s);
    expect(rows.some((o) => o.differs === 1)).toBe(false);
    expect(rows.at(-1)).not.toHaveProperty("voided");
  });

  it("the claim's life covers a worst-case clean-up at Stripe's time-out", () => {
    expect(CLAIM_STALE_MS).toBeGreaterThanOrEqual(25 * 10_000);
  });
});

describe("D: page and privacy, round 3", () => {
  it("D1: money taken without the change: the preview answers it first, keeps the record through the weekly clearing, and it becomes changed once the price arrives", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.stripe.lapsePending(A.subscription);
    s.stripe.payInvoice(changeInvoices(s)[0]!.id);
    await updated(s);
    const r = await previewFor(s, "yearly");
    expect([r.status, r.json.error]).toEqual([409, "plan_change_paid_unapplied"]);
    s.tick(8 * DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.state).toBe("paid_unapplied");
    s.stripe.subscription(A.subscription, A.customer, "active", { price: "price_FAKE_YEARLY", periodEnd: S0 + 365 * 86_400 });
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).toBe("changed");
  });

  it("D3: money taken without the change reaches the operator through the billing-prices check", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.stripe.lapsePending(A.subscription);
    s.stripe.payInvoice(changeInvoices(s)[0]!.id);
    await updated(s);
    const report = await billingPricesCheck.run({ deps: s.deps, now: s.deps.now() + 60_000, billing: true } as unknown as CheckContext);
    expect(report.result).toBe("failed");
    expect(report.text).toContain(s.a.workspaceId);
  });

  it("D4: the record keeps the payment method's id, not a card digest; another card with the same last four is refused; the page link goes once decided", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    const rec = (await record(s, s.a.workspaceId))!;
    expect(rec.fig.card).toMatch(/^pm_/);
    s.stripe.subscriptions.get(A.subscription)!.default_payment_method = { id: "pm_1OtherCardaaaaaaaaaaaa", object: "payment_method", type: "card", card: { brand: "visa", display_brand: "visa", last4: "4242" } };
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_changed");
    const t = await site();
    await personal(t);
    yearly(t);
    t.stripe.change = "bank";
    await confirm(t, (await previewFor(t, "yearly")).json.token);
    t.stripe.lapsePending(A.subscription);
    await updated(t);
    expect((await record(t, t.a.workspaceId))!).not.toHaveProperty("url");
  });

  it("D5: an answer lost: its own error, and the same confirmation sent again reaches the bank's page, or the change", async () => {
    for (const change of ["bank", "paid"] as const) {
      const s = await site();
      await personal(s);
      yearly(s);
      s.stripe.change = change;
      const p = await previewFor(s, "yearly");
      lose(s);
      const r = await confirm(s, p.json.token);
      expect([r.status, r.json.error]).toEqual([502, "plan_change_no_answer"]);
      s.tick(UNKNOWN_BUSY);
      const again = await confirm(s, p.json.token);
      expect(again.json.outcome).toBe(change === "bank" ? "bank" : "changed");
      if (change === "bank") expect(again.json.url).toMatch(/^https:\/\/invoice\.stripe\.com\//);
    }
  });

  it("D7: no payment method on the subscription, a card as the customer's default: the change goes on; a key that may not read customers is recorded by that field", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const card = s.stripe.subscriptions.get(A.subscription)!.default_payment_method;
    s.stripe.subscriptions.get(A.subscription)!.default_payment_method = null;
    s.stripe.customerCards.set(A.customer, card);
    expect((await previewFor(s, "yearly")).status).toBe(200);
    s.stripe.customersForbidden = true;
    expect((await previewFor(s, "yearly")).status).toBe(502);
    expect(await s.deps.db.all("SELECT detail FROM audit WHERE event = 'billing_answer_refused'")).toEqual([{ detail: '{"call":"plan_change_read","field":"customer_payment_method"}' }]);
  });

  it("D8, D9 and the page's new steps", () => {
    const js = billingScript(OFFER_PERSONAL);
    expect(js).toContain("plan_change_no_answer");
    expect(js).toContain("plan_change_paid_unapplied");
    expect(js).toContain("pc-paid");
    expect(js).toContain(JSON.stringify(PLAN_CHANGE_MORE_WORDS.paidTitle).slice(1, -1));
    expect(cardWords({ brand: "american_express", last4: "0005" })).toBe("American Express ending 0005");
    expect(cardWords({ brand: "diners_club", last4: "0005" })).toBe("Diners Club ending 0005");
  });

  it("D9: credit under a month is not said to pay the coming months", () => {
    const parse = (o: Parameters<typeof previewOf>[0]) => parsePreview(previewOf(o), o.price, o.from)!;
    const sc = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 800, due: 0, start: S0, end: S0 + 31 * 86_400, startingBalance: -100 }), { brand: "visa", last4: "4242" });
    expect(sc.foot).not.toContain("coming months");
  });
});

void [T0, planOf, eventOf, notify, PLAN_CHANGE_PATHS];
