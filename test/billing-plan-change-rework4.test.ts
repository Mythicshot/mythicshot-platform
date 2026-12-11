// Changing plan (Plan 14, step 2), rework round 4, on both targets: a renewal is never voided; only the change's own
// invoices are; money taken and refunded clears itself; a lost answer Stripe acted on is credited as any; credit only
// on a known payment, the monthly move too; Stripe's time only when it is near ours; stuck counted from the first
// unknown; the operator's alert lists both kinds and reads what stands now; the dialog never sticks; the sentences;
// every request within the budget. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { billingSweep } from "../src/billing-sweep.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { billingScript } from "../src/dash/billing.ts";
import { billingPricesCheck } from "../src/monitor-checks.ts";
import type { CheckContext } from "../src/monitor.ts";
import { PLAN_CHANGE_PATHS, ordinalWords, previewOf as parsePreview, screenOf } from "../src/plan-change.ts";
import { CLAIM_STALE_MS } from "../src/plan-change-rules.ts";
import { budgetSeen, type Json } from "./bundle.ts";
import { OFFER_PERSONAL, PERSONAL_PRICE, previewOf } from "./fake-stripe.ts";
import { A, DAY, MONTHLY_PRICE, S0, audits, confirm, monthly, personal, previewFor, record, site, updated, yearly, type Site } from "./plan-change-world.ts";

const changeInvoices = (s: Site) => [...s.stripe.invoices.values()].filter((i) => i.id.startsWith("in_1Change"));
const outcomes = async (s: Site) => (await audits(s, s.a.workspaceId)).filter((a) => a[0] === "plan_change_outcome").map((a) => a[1] as Json);
const lose = (s: Site) => {
  s.stripe.hook = async (call) => {
    if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
      s.stripe.hook = null;
      throw new Error("connection reset");
    }
  };
};
const inv = (id: string, created: number, more: Json = {}) => ({ id, object: "invoice", customer: A.customer, parent: { type: "subscription_details", subscription_details: { subscription: A.subscription } }, status: "open", billing_reason: "subscription_update", created, ...more });

describe("F1: a renewal is never voided, and only the change's own invoices are acted on", () => {
  it("a renewal in the change's window, its period looking back as Stripe's do, is left; an invoice of another kind is left and the change waits", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    // A renewal: its period is the year just ended (Stripe's subscription invoices look back one period).
    s.stripe.invoices.set("in_1Renewalaaaaaaaaaaaaaaa", inv("in_1Renewalaaaaaaaaaaaaaaa", S0 + 30, { billing_reason: "subscription_cycle", period_start: S0 - 185 * 86_400, period_end: S0 + 180 * 86_400 }));
    s.tick(CLAIM_STALE_MS + 1000);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(s.stripe.invoices.get("in_1Renewalaaaaaaaaaaaaaaa")!.status).toBe("open");
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
    // An invoice of another kind in the window: not touched, and the change is not called settled.
    const t = await site();
    await personal(t);
    yearly(t);
    t.stripe.change = "fails";
    const q = await previewFor(t, "yearly");
    lose(t);
    await confirm(t, q.json.token);
    t.stripe.invoices.set("in_1Manualaaaaaaaaaaaaaaaa", inv("in_1Manualaaaaaaaaaaaaaaaa", S0 + 30, { billing_reason: "manual" }));
    t.tick(CLAIM_STALE_MS + 1000);
    t.stripe.lapsePending(A.subscription);
    await updated(t);
    expect(t.stripe.invoices.get("in_1Manualaaaaaaaaaaaaaaaa")!.status).toBe("open");
    expect((await record(t, t.a.workspaceId))!.state).toBe("unknown");
  });
});

describe("F2: money taken without the change and refunded in full clears itself", () => {
  it("a credit note for the whole payment on the change's own invoice: cleared, with its outcome row", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.stripe.lapsePending(A.subscription);
    const i = changeInvoices(s)[0]!;
    s.stripe.payInvoice(i.id);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).toBe("paid_unapplied");
    i.post_payment_credit_notes_amount = i.amount_paid;
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).toBe("refunded");
    expect((await outcomes(s)).at(-1)).toMatchObject({ outcome: "refunded" });
    expect((await previewFor(s, "yearly")).status).toBe(200);
  });
});

describe("F3 and F4: what was paid, from Stripe's own invoice; credit only on a known payment", () => {
  it("a lost answer Stripe acted on for more than confirmed: the paid amount read from the subscription's latest invoice, and credited", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "more";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    s.tick(CLAIM_STALE_MS + 1000);
    await updated(s);
    expect((await outcomes(s)).at(-1)).toMatchObject({ outcome: "changed", differs: 1, credited: 100 });
    expect(s.stripe.balanceTransactions).toHaveLength(1);
  });

  it("a slow first sending completing after a clean-up recorded the change failed: the next notice writes it changed", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    s.stripe.failing.add(`/v1/subscriptions/${A.subscription}`);
    await confirm(s, p.json.token);
    s.stripe.failing.clear();
    s.tick(CLAIM_STALE_MS + 1000);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).toBe("failed");
    // Stripe applies the price after all.
    s.stripe.subscription(A.subscription, A.customer, "active", { price: "price_FAKE_YEARLY", periodEnd: S0 + 365 * 86_400 });
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).toBe("changed");
  });

  it("an invoice voided or gone is no payment: no credit from a figure kept before", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "processing";
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        ((answer.body as Json).latest_invoice as Json).amount_due = 5250;
      }
    };
    await confirm(s, p.json.token);
    s.stripe.invoices.delete(changeInvoices(s)[0]!.id);
    s.stripe.lapsePending(A.subscription);
    s.stripe.subscription(A.subscription, A.customer, "active", { price: "price_FAKE_YEARLY", periodEnd: S0 + 365 * 86_400 });
    await updated(s);
    expect(s.stripe.balanceTransactions).toEqual([]);
  });
});

describe("F5, F6, F7", () => {
  it("F5: Stripe's preview time far from ours is not trusted: the window is on our clock", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.skewMs = 3 * 3_600_000;
    await previewFor(s, "yearly");
    expect((await record(s, s.a.workspaceId))!.st).toBe(Math.floor(s.deps.now() / 1000));
  });

  it("F6: stuck is counted from the first unknown, and six tries need an hour", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    s.stripe.lapsePending(A.subscription);
    s.stripe.failing.add("/v1/invoices");
    s.tick(CLAIM_STALE_MS + 1000);
    for (let i = 0; i < 7; i++) {
      s.tick(60_000);
      await updated(s);
    }
    expect((await outcomes(s)).filter((o) => o.outcome === "stuck")).toHaveLength(0);
    s.tick(3_600_000);
    await updated(s);
    expect((await outcomes(s)).filter((o) => o.outcome === "stuck")).toHaveLength(1);
  });

  it("F7: the monthly move's rounding cent is credited too", async () => {
    const s = await site();
    await personal(s);
    monthly(s);
    s.stripe.preview = { ...s.stripe.preview!, amount_due: 0 };
    const p = await previewFor(s, "monthly");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        ((answer.body as Json).latest_invoice as Json).amount_due = 1;
      }
    };
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
    expect(s.stripe.balanceTransactions.map((t) => t.amount)).toEqual([-1]);
  });
});

describe("F8: the sweep goes on to the prices when the plan change step fails at the database", () => {
  it("an error reading the open changes is recorded and the price comparison still runs", async () => {
    const s = await site();
    await personal(s);
    const db = s.deps.db;
    const real = db.all.bind(db);
    db.all = async (sql: string, params?: unknown[]) => {
      if (sql.includes("json_extract(plan_change")) throw new Error("database is locked");
      return real(sql, params as never);
    };
    s.tick(DAY);
    const summary = await billingSweep(s.deps, { removal: false });
    db.all = real;
    expect(summary.pricesChecked).toBeGreaterThan(0);
  });
});

describe("G1, G3: the dialog and the sentences", () => {
  it("a failed preview goes back to the plans; not offered redraws the card; busy is not 'press again'", () => {
    const js = billingScript(OFFER_PERSONAL);
    expect(js).toContain("refreshCard(line)");
    expect(js).toMatch(/token = null;\s*pane\(pick, h\);/);
    expect(js).not.toContain('error === "plan_change_no_answer" || error === "plan_change_busy"');
  });

  it("ordinals past twelve in digits with their own suffix; no 'part of your next payment' with no credit left", () => {
    expect([13, 14, 21, 22, 23, 111, 112].map(ordinalWords)).toEqual(["13th", "14th", "21st", "22nd", "23rd", "111th", "112th"]);
    expect(ordinalWords(3)).toBe("third");
    const parse = (o: Parameters<typeof previewOf>[0]) => parsePreview(previewOf(o), o.price, o.from)!;
    const sc = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 600, due: 0, start: S0, end: S0 + 31 * 86_400, startingBalance: -100 }), { brand: "visa", last4: "4242" });
    expect(sc.foot).not.toContain("part of your next payment");
  });
});

describe("G2: the operator's alert", () => {
  it("lists a price difference and a plan change both, and reads the plan change that stands now, whenever it was recorded", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.stripe.lapsePending(A.subscription);
    s.stripe.payInvoice(changeInvoices(s)[0]!.id);
    await updated(s);
    await s.deps.db.run("INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, 'billing_price_mismatch', NULL, ?, NULL, ?)", ["aud_" + "9".repeat(24), s.deps.now(), s.b.workspaceId, JSON.stringify({ kind: "changed", amount: 900, currency: "usd", interval: "year", amount_was: 700, currency_was: "usd", interval_was: "year" })]);
    // Three days later: the outcome row is out of any 20-hour window, the problem still stands.
    const report = await billingPricesCheck.run({ deps: s.deps, now: s.deps.now() + 3 * DAY, billing: true } as unknown as CheckContext);
    expect(report.result).toBe("failed");
    expect(report.text).toContain(s.a.workspaceId);
    expect(report.key).toContain(`plan_change:${s.a.workspaceId}`);
    const both = await billingPricesCheck.run({ deps: s.deps, now: s.deps.now() + 60_000, billing: true } as unknown as CheckContext);
    expect(both.text).toContain(s.b.workspaceId);
    expect(both.text).toContain(s.a.workspaceId);
  });
});

describe("G4 and G6", () => {
  it("the heaviest preview (a stale heal, the customer's card, the worst clean-up) never passes the budget: past it, the clean-up is done and the next press goes on", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    changeInvoices(s)[0]!.status = "draft";
    for (let n = 0; n < 25; n++) s.stripe.invoices.set(`in_1Paid${String(n).padStart(2, "0")}aaaaaaaaaaaaaaa`, inv(`in_1Paid${String(n).padStart(2, "0")}aaaaaaaaaaaaaaa`, S0 + 40 + n, { status: "paid", billing_reason: "subscription_cycle" }));
    for (let n = 0; n < 3; n++) s.stripe.invoices.set(`in_1Draft${n}aaaaaaaaaaaaaaaa`, inv(`in_1Draft${n}aaaaaaaaaaaaaaaa`, S0 + 10 + n, { status: "draft" }));
    s.stripe.lapsePending(A.subscription);
    const card = s.stripe.subscriptions.get(A.subscription)!.default_payment_method;
    s.stripe.subscriptions.get(A.subscription)!.default_payment_method = null;
    s.stripe.customerCards.set(A.customer, card);
    await s.deps.db.run("UPDATE workspace SET subscription_period_end = ? WHERE id = ?", [s.deps.now() - 10 * DAY, s.a.workspaceId]);
    budgetSeen.clear();
    const first = await previewFor(s, "yearly");
    const firstCalls = budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.preview}`)!;
    expect(firstCalls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    if (first.status !== 200) {
      expect(first.json.error).toBe("plan_change_busy");
      expect((await previewFor(s, "yearly")).status).toBe(200);
    }
    console.log(`heaviest preview: ${firstCalls} calls`);
  });

  it("the heaviest confirmation (a stale heal, a 402, three pages of the list, three drafts deleted) and the heaviest settling notice stay within the budget", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "card_error";
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        for (let n = 0; n < 25; n++) s.stripe.invoices.set(`in_1Seen${String(n).padStart(2, "0")}aaaaaaaaaaaaaaa`, inv(`in_1Seen${String(n).padStart(2, "0")}aaaaaaaaaaaaaaa`, S0 + 40 + n, { status: "paid", billing_reason: "subscription_cycle" }));
        for (let n = 0; n < 2; n++) s.stripe.invoices.set(`in_1Drafts${n}aaaaaaaaaaaaaaa`, inv(`in_1Drafts${n}aaaaaaaaaaaaaaa`, S0 + 10 + n, { status: "draft" }));
        for (const i of changeInvoices(s)) i.status = "draft";
      }
    };
    await s.deps.db.run("UPDATE workspace SET subscription_period_end = ? WHERE id = ?", [s.deps.now() - 10 * DAY, s.a.workspaceId]);
    budgetSeen.clear();
    await confirm(s, p.json.token);
    const confirmCalls = budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.confirm}`)!;
    expect(confirmCalls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    // A settling notice: a lost answer whose clean-up reads three pages and deletes three drafts.
    const t = await site();
    await personal(t);
    yearly(t);
    t.stripe.change = "fails";
    const q = await previewFor(t, "yearly");
    lose(t);
    await confirm(t, q.json.token);
    for (const i of changeInvoices(t)) i.status = "draft";
    for (let n = 0; n < 25; n++) t.stripe.invoices.set(`in_1Seen${String(n).padStart(2, "0")}aaaaaaaaaaaaaaa`, inv(`in_1Seen${String(n).padStart(2, "0")}aaaaaaaaaaaaaaa`, S0 + 40 + n, { status: "paid", billing_reason: "subscription_cycle" }));
    for (let n = 0; n < 2; n++) t.stripe.invoices.set(`in_1Drafts${n}aaaaaaaaaaaaaaa`, inv(`in_1Drafts${n}aaaaaaaaaaaaaaa`, S0 + 10 + n, { status: "draft" }));
    t.tick(CLAIM_STALE_MS + 1000);
    t.stripe.lapsePending(A.subscription);
    budgetSeen.clear();
    await updated(t);
    const noticeCalls = budgetSeen.get("POST /api/v1/billing/webhook")!;
    expect(noticeCalls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    console.log(`heaviest confirmation: ${confirmCalls} calls; heaviest settling notice: ${noticeCalls} calls`);
  });

  it("G6: a subscription paid by an old card source (no payment method) is told a card is needed, never 'Stripe did not answer'", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const sub = s.stripe.subscriptions.get(A.subscription)!;
    sub.default_payment_method = null;
    sub.default_source = "card_1Legacyaaaaaaaaaaaaaaaa";
    const r = await previewFor(s, "yearly");
    expect([r.status, r.json.error]).toEqual([409, "plan_change_card_needed"]);
  });
});
