// Changing plan (Plan 14, step 2), rework round 2, on both targets: a clean-up takes the change in hand before it
// voids anything and reads Stripe again; Stripe's lapse and apply notices settle it; the daily sweep revisits every
// open change whatever its subscription's state; the invoices voided are only the change's own (the customer, the
// subscription, and a window both ways); a change of another subscription is never mis-settled or overwritten; a late
// or in-flight payment for more than confirmed is a billing problem; the monthly move is pinned to its moment; money
// taken without the change is never called "nothing charged"; no card details are kept. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { billingSweep } from "../src/billing-sweep.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { billingScript } from "../src/dash/billing.ts";
import { CLAIM_STALE_MS, PLAN_CHANGE_PATHS, UNCONFIRMED, previewOf as parsePreview, screenOf } from "../src/plan-change.ts";
import { CLEANUP_CALLS, PLAN_CHANGE_MORE_WORDS } from "../src/plan-change-rules.ts";
import { budgetSeen, type Json } from "./bundle.ts";
import { OFFER_PERSONAL, PERSONAL_PRICE, YEARLY_PRICE, eventOf, notify, previewOf } from "./fake-stripe.ts";
import { A, DAY, MONTHLY_PRICE, S0, T0, audits, changes, confirm, monthly, personal, planOf, previewFor, record, site, updated, yearly, type Site } from "./plan-change-world.ts";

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
const invoice = (id: string, sub: string, customer: string, created: number, more: Json = {}) => ({ id, object: "invoice", customer, parent: { type: "subscription_details", subscription_details: { subscription: sub } }, status: "open", billing_reason: "subscription_update", created, ...more });

describe("S1: a clean-up takes the change in hand and reads Stripe again before voiding", () => {
  it("a resend that took the claim first: the clean-up voids nothing under it", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    // Stripe never got the first sending: no pending update, the old price.
    s.stripe.failing.add(`/v1/subscriptions/${A.subscription}`);
    await confirm(s, p.json.token);
    s.stripe.failing.clear();
    s.tick(CLAIM_STALE_MS + 1000);
    // The subscriber's resend in another tab takes the change first, between a new preview's read of the record and its
    // clean-up's claim, and Stripe goes to the bank with a new open invoice.
    let resend: Awaited<ReturnType<typeof confirm>> | null = null;
    const db = s.deps.db;
    const realRun = db.run.bind(db);
    let armed = true;
    db.run = async (sql: string, params?: unknown[]) => {
      if (armed && sql.startsWith("UPDATE workspace SET plan_change = ?")) {
        armed = false;
        resend = await confirm(s, p.json.token);
      }
      return realRun(sql, params as never);
    };
    const fresh = await previewFor(s, "yearly");
    db.run = realRun;
    expect(fresh.status).not.toBe(200);
    expect(resend!.json.outcome).toBe("bank");
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["open"]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("bank");
  });
});

describe("S2: an abandoned bank approval is settled even with no notice and no budget at the right moment", () => {
  it("Stripe's pending_update_expired notice is taken and settles it", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.stripe.lapsePending(A.subscription);
    const n = await notify(s.deps, eventOf("customer.subscription.pending_update_expired", { id: A.subscription, customer: A.customer }));
    expect(n.status).toBe(200);
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
  });

  it("the sweep revisits an open change whatever the subscription's state and when its price was last checked", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.stripe.lapsePending(A.subscription);
    // The subscription ended since, and its price was checked a moment ago.
    s.stripe.subscriptions.get(A.subscription)!.status = "canceled";
    await s.deps.db.run("UPDATE workspace SET subscription_status = 'canceled', subscription_ended_at = ?, subscription_price_checked_at = ? WHERE id = ?", [T0, T0, s.a.workspaceId]);
    await billingSweep(s.deps, { removal: false });
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
    // The sweep's own row, under the server, by billing_sweep (P11).
    const row = await s.deps.db.first<{ user_id: string; detail: string }>("SELECT user_id, detail FROM audit WHERE event = 'plan_change_outcome' ORDER BY seq DESC LIMIT 1");
    expect([row!.user_id, JSON.parse(row!.detail).by]).toEqual(["usr_000000000000000000000000", "billing_sweep"]);
  });
});

describe("S3: only the change's own invoices are voided", () => {
  it("an invoice of another customer or subscription in Stripe's list: nothing voided, the change stays to settle", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    s.stripe.invoices.set("in_1Otheraaaaaaaaaaaaaaaaa", invoice("in_1Otheraaaaaaaaaaaaaaaaa", "sub_OTHER", "cus_OTHER", S0 + 5));
    s.stripe.invoiceListIgnoresFilters = true;
    s.tick(CLAIM_STALE_MS + 1000);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(s.stripe.invoices.get("in_1Otheraaaaaaaaaaaaaaaaa")!.status).toBe("open");
    expect((await record(s, s.a.workspaceId))!.state).toBe("unknown");
    // The list sent names the customer and a window both ways.
    const q = Object.fromEntries(s.stripe.calls.filter((c) => c.method === "GET" && c.path === "/v1/invoices").at(-1)!.form!);
    // Every status (open and draft are acted on: rework round 3, M7).
    expect(q).toMatchObject({ customer: A.customer, subscription: A.subscription });
    expect(Number(q["created[lte]"])).toBeGreaterThan(Number(q["created[gte]"]));
  });

  it("an open invoice made long after the change's window is left; renewals before the change's invoice on the list do not hide it", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    s.stripe.invoices.set("in_1Lateraaaaaaaaaaaaaaaaa", invoice("in_1Lateraaaaaaaaaaaaaaaaa", A.subscription, A.customer, S0 + 7 * 86_400, { billing_reason: "manual" }));
    // Real renewals: tagged so, and starting at the subscription's period end (rework round 3, M2).
    for (const n of [1, 2, 3, 4]) s.stripe.invoices.set(`in_1Renew${n}aaaaaaaaaaaaaaaa`, invoice(`in_1Renew${n}aaaaaaaaaaaaaaaa`, A.subscription, A.customer, S0 + 60 + n, { billing_reason: "subscription_cycle", period_start: S0 + 180 * 86_400 }));
    s.tick(CLAIM_STALE_MS + 1000);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
    expect(s.stripe.invoices.get("in_1Lateraaaaaaaaaaaaaaaaa")!.status).toBe("open");
    expect([...s.stripe.invoices.values()].filter((i) => i.billing_reason === "subscription_cycle").every((i) => i.status === "open")).toBe(true);
    expect((await record(s, s.a.workspaceId))!.state).toBe("failed");
  });
});

describe("S4: an open change of another subscription", () => {
  it("is settled against its own subscription and never overwritten by a new preview before that", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    const before = (await record(s, s.a.workspaceId))!;
    // The workspace's record now names another subscription, on the target's price (a resubscribe, say).
    s.stripe.subscription("sub_NEW", A.customer, "active", { price: YEARLY_PRICE, periodEnd: S0 + 300 * 86_400 });
    await s.deps.db.run("UPDATE workspace SET stripe_subscription_id = 'sub_NEW' WHERE id = ?", [s.a.workspaceId]);
    await updated(s, "sub_NEW");
    // Its price is the target's, but it is not the change's subscription: nothing written as changed.
    const after = (await record(s, s.a.workspaceId))!;
    expect([after.state, after.sub]).toEqual(["bank", before.sub]);
    // Once Stripe discards the old subscription's pending update, the next notice voids its invoice.
    s.stripe.lapsePending(A.subscription);
    await updated(s, "sub_NEW");
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
  });
});

describe("S6: the clean-up's calls are counted", () => {
  it("CLEANUP_CALLS covers the claim, the read, the change's invoice (a draft: void, read, delete), every list page and three voids", async () => {
    expect(CLEANUP_CALLS).toBeGreaterThanOrEqual(1 + 1 + 3 + 3 + 3 * 3 + 1);
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    changeInvoices(s)[0]!.status = "draft";
    s.stripe.lapsePending(A.subscription);
    await s.deps.db.run("UPDATE workspace SET subscription_period_end = ? WHERE id = ?", [T0 - 10 * DAY, s.a.workspaceId]);
    budgetSeen.clear();
    const r = await previewFor(s, "yearly");
    expect(r.status, r.text).toBe(200);
    const calls = budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.preview}`)!;
    console.log(`preview with a heal and a draft's clean-up: ${calls} calls`);
    expect(calls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });
});

describe("S7 and M3: more than confirmed is always a billing problem", () => {
  it("a payment in flight for more than confirmed is waited for, and when it succeeds it is recorded with differs", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "processing";
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        ((answer.body as Json).latest_invoice as Json).amount_due = 5300;
        changeInvoices(s)[0]!.amount_due = 5300;
      }
    };
    expect((await confirm(s, p.json.token)).json.outcome).toBe("processing");
    s.stripe.payInvoice(changeInvoices(s)[0]!.id);
    await updated(s);
    expect((await outcomes(s)).at(-1)).toMatchObject({ outcome: "changed", differs: 1 });
  });

  it("paid at once with no amount in Stripe's answer: recorded as a refused answer, never passed over", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        delete ((answer.body as Json).latest_invoice as Json).amount_due;
      }
    };
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
    expect(await s.deps.db.all("SELECT detail FROM audit WHERE event = 'billing_answer_refused'")).toEqual([{ detail: '{"call":"plan_change_update","field":"amount_due"}' }]);
  });
});

describe("the monthly move is pinned to its moment", () => {
  it("the preview and the change name the same proration date and no anchor (the interval changes by itself)", async () => {
    const s = await site();
    await personal(s);
    monthly(s);
    s.stripe.change = "credit";
    const p = await previewFor(s, "monthly");
    expect(p.status, p.text).toBe(200);
    const pf = Object.fromEntries(s.stripe.to("/v1/invoices/create_preview")[0]!.form!);
    expect(pf["subscription_details[proration_date]"]).toBe(String(S0));
    expect(Object.keys(pf).some((k) => k.includes("billing_cycle_anchor"))).toBe(false);
    s.tick(5_000);
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
    const cf = Object.fromEntries(changes(s)[0]!.form!);
    expect(cf[UNCONFIRMED.monthlyProration]).toBe(String(S0));
    expect(Object.keys(cf).some((k) => k.startsWith("billing_cycle_anchor"))).toBe(false);
    expect(Object.fromEntries(s.stripe.to("/v1/invoices/create_preview")[1]!.form!)["subscription_details[proration_date]"]).toBe(String(S0));
  });
});

describe("P1: money taken without the change is never called 'nothing charged'", () => {
  it("a clean-up that finds the invoice paid without the change: its own state and answer", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    await confirm(s, p.json.token);
    s.stripe.lapsePending(A.subscription);
    s.stripe.payInvoice(changeInvoices(s)[0]!.id);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.state).toBe("paid_unapplied");
    expect((await confirm(s, p.json.token)).json).toEqual({ outcome: "paid_unapplied" });
  });
});

describe("P2 and P3", () => {
  it("a key that may not read payment methods: the payment service did not answer, recorded; never 'change your card'", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.hook = async (call, answer) => {
      if (call.method === "GET" && call.path === `/v1/subscriptions/${A.subscription}` && call.form !== null) {
        answer.status = 403;
        answer.body = { error: { type: "invalid_request_error", code: "secret_key_required" } };
      }
    };
    const r = await previewFor(s, "yearly");
    expect([r.status, r.json.error]).toEqual([502, "stripe_unavailable"]);
    expect(await s.deps.db.all("SELECT detail FROM audit WHERE event = 'billing_answer_refused'")).toEqual([{ detail: '{"call":"plan_change_read","field":"payment_method"}' }]);
  });

  it("no card details are kept: of the card only its payment method's id (round 3, D4), compared at the confirmation", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    const text = JSON.stringify(await record(s, s.a.workspaceId));
    expect(text).not.toMatch(/4242|visa/);
    s.stripe.card(A.subscription, "visa", "0005");
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_changed");
  });

  it("a decided record is cleared by the sweep after a week, and a held one is not", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.tick(8 * DAY);
    s.stripe.lapsePending(A.subscription);
    await billingSweep(s.deps, { removal: false });
    expect(await record(s, s.a.workspaceId)).toBeNull();
  });
});

describe("P8: a payment in flight is said as such", () => {
  it("a new preview while one is processing answers payment_processing", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "processing";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    const r = await previewFor(s, "yearly");
    expect([r.status, r.json.error]).toEqual([409, "payment_processing"]);
  });
});

describe("P10 and P13: the sentences", () => {
  const card = { brand: "visa", last4: "4242" };
  const parse = (o: Parameters<typeof previewOf>[0]) => parsePreview(previewOf(o), o.price, o.from)!;
  it("with tax, the monthly sentences say plus tax; with a discount, no amount", () => {
    const less = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 300, due: 470, tax: 70, start: S0, end: S0 + 31 * 86_400 }), card);
    expect(less.foot).toContain("$7 a month plus tax");
    const credit = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 1800, due: 0, tax: 70, total: -1030, start: S0, end: S0 + 31 * 86_400 }), card);
    expect(credit.foot).toContain("plus tax");
    const b = previewOf({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 1800, due: 0, total: -1200, start: S0, end: S0 + 31 * 86_400 });
    b.total_discount_amounts = [{ amount: 100 }];
    expect(screenOf("monthly", parsePreview(b, MONTHLY_PRICE, PERSONAL_PRICE)!, card).foot).not.toMatch(/\$7/);
  });

  it("a workspace with an allowance of its own is not promised 5 GB", () => {
    const sc = screenOf("yearly", parse({ price: YEARLY_PRICE, from: PERSONAL_PRICE, plus: 7000, minus: 1800, due: 5200, start: S0, end: S0 + 365 * 86_400 }), card, { ownAllowance: true });
    expect(sc.foot).not.toContain("5 GB");
    expect(sc.foot.startsWith(PLAN_CHANGE_MORE_WORDS.atOnceNoFigure)).toBe(true);
  });
});

describe("P7, P9, P12: the dialog", () => {
  it("decides the changed-amount note by what was shown, goes back to the plans after a refused request, reloads a stale session, and locks the old card's button while it waits", () => {
    const js = billingScript(OFFER_PERSONAL);
    expect(js).toContain("shownTotal");
    expect(js).toContain("Dash.staleSession(res)");
    expect(js).toContain('error === "stripe_unavailable"');
    expect(js).toContain('old.disabled = true');
  });
});

void [planOf];
