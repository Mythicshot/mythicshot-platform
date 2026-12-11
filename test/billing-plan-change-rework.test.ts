// Changing plan (Plan 14, step 2), rework round 1, on both targets: the sandbox's shapes (no pinned moment), nothing
// left payable at Stripe without a record, every state settled by Stripe's own facts (a notice, a preview, the daily
// sweep), one claim per confirmation, a card only, a payment in flight waited for, the second preview compared in full,
// the monthly sentence only where its arithmetic holds, and the dialog's modal rules. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { billingSweep } from "../src/billing-sweep.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import { billingScript } from "../src/dash/billing.ts";
import { CLAIM_STALE_MS, PLAN_CHANGE_PATHS, previewOf as parsePreview, screenOf, dayWords, monthsAfter } from "../src/plan-change.ts";
import { PLAN_CHANGE_MORE_WORDS } from "../src/plan-change-rules.ts";
import { budgetSeen, send, type Json } from "./bundle.ts";
import { BILLING_ALL, OFFER_PERSONAL, PERSONAL_PRICE, YEARLY_PRICE, eventOf, notify, previewOf } from "./fake-stripe.ts";
import { A, DAY, MONTHLY_PRICE, S0, T0, audits, changes, confirm, personal, planOf, previewFor, record, site, updated, yearly, type Site } from "./plan-change-world.ts";

const changeInvoices = (s: Site) => [...s.stripe.invoices.values()].filter((i) => i.billing_reason === "subscription_update");
const openLeft = (s: Site) => [...s.stripe.invoices.values()].filter((i) => i.status === "open");
/** The next POST of the change reaches Stripe, which acts on it, and its answer is lost. */
function loseNextAnswer(s: Site) {
  s.stripe.hook = async (call) => {
    if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
      s.stripe.hook = null;
      throw new Error("connection reset");
    }
  };
}
const outcomes = async (s: Site) => (await audits(s, s.a.workspaceId)).filter((a) => a[0] === "plan_change_outcome").map((a) => (a[1] as Json).outcome);

describe("B1: nothing payable is ever left at Stripe without a record", () => {
  it("the answer is lost and Stripe did act (the bank's approval): no new preview while Stripe holds it, and once it lapses its invoice is voided before one", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    loseNextAnswer(s);
    expect((await confirm(s, p.json.token)).status).toBe(502);
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["open"]);
    s.tick(CLAIM_STALE_MS + 1000);
    const blocked = await previewFor(s, "yearly");
    expect(blocked.status).toBe(409);
    expect(blocked.json.error).toBe("plan_change_blocked");
    expect((await record(s, s.a.workspaceId))!.token).toBe(p.json.token);
    s.stripe.lapsePending(A.subscription);
    const again = await previewFor(s, "yearly");
    expect(again.status, again.text).toBe(200);
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
    expect(await outcomes(s)).toContain("cleaned_up");
  });

  it("the answer is lost and the card failed: Stripe's notice after its pending update lapsed voids the invoice, with no resend", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    loseNextAnswer(s);
    expect((await confirm(s, p.json.token)).status).toBe(502);
    s.tick(CLAIM_STALE_MS + 1000);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(openLeft(s)).toEqual([]);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: null, mark: 1 });
  });

  it("402 and the void fails: the invoice is not known, yet the next notice finds and voids it; the subscriber is not told nothing can be charged", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "card_error";
    s.stripe.voidDown = true;
    const p = await previewFor(s, "yearly");
    const r = await confirm(s, p.json.token);
    expect(r.json).toEqual({ outcome: "failed", closed: false });
    expect((await record(s, s.a.workspaceId))!.state).toBe("void_due");
    s.stripe.voidDown = false;
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(openLeft(s)).toEqual([]);
  });

  it("Stripe never got the change (no answer, nothing done): after the claim goes stale a new preview finds nothing to clean and goes on", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    s.stripe.failing.add(`/v1/subscriptions/${A.subscription}`);
    const r = await confirm(s, p.json.token);
    expect(r.status).toBe(502);
    s.stripe.failing.clear();
    s.tick(CLAIM_STALE_MS + 1000);
    expect((await previewFor(s, "yearly")).status).toBe(200);
    expect(s.stripe.changesMade).toBe(0);
  });

  it("an open invoice of the subscription not tagged as a change is never voided (rework round 4, F1): the change waits; one made before is left", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.invoices.set("in_1Olderaaaaaaaaaaaaaaaaa", { id: "in_1Olderaaaaaaaaaaaaaaaaa", object: "invoice", customer: A.customer, parent: { type: "subscription_details", subscription_details: { subscription: A.subscription } }, status: "open", billing_reason: "manual", created: S0 - 3600 });
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    loseNextAnswer(s);
    await confirm(s, p.json.token);
    for (const i of changeInvoices(s)) i.billing_reason = "subscription_create";
    s.tick(CLAIM_STALE_MS + 1000);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(s.stripe.invoices.get("in_1Olderaaaaaaaaaaaaaaaaa")!.status).toBe("open");
    expect(changeInvoices(s)).toEqual([]);
    expect([...s.stripe.invoices.values()].filter((i) => i.billing_reason === "subscription_create").map((i) => i.status)).toEqual(["open"]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("unknown");
  });
});

describe("B2: an unfinished bank approval is voided as soon as Stripe's pending update is gone, without waiting on a clock", () => {
  it("the next notice after Stripe discarded it voids the invoice at once", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    await confirm(s, p.json.token);
    s.stripe.lapsePending(A.subscription);
    await updated(s);
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("expired");
  });

  it("with no notice at all, the daily billing sweep settles it", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    await confirm(s, p.json.token);
    s.stripe.lapsePending(A.subscription);
    s.tick(DAY);
    await billingSweep(s.deps, { removal: false });
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
  });
});

describe("B3 and B9: one claim per confirmation", () => {
  it("two requests re-taking a stale claim while the first still runs: one change, and the first's lost write keeps the invoice", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    let inner: Awaited<ReturnType<typeof confirm>>[] = [];
    s.stripe.hook = async (call) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        s.tick(CLAIM_STALE_MS + 1000);
        inner = await Promise.all([confirm(s, p.json.token), confirm(s, p.json.token)]);
      }
    };
    const outer = await confirm(s, p.json.token);
    expect(outer.json.outcome).toBe("bank");
    // One re-take wins; the other finds it taken (409), or comes after and gets the same outcome (200).
    expect(inner.map((r) => r.status)).toContain(200);
    expect(inner.every((r) => r.status === 200 || r.json.error === "plan_change_busy")).toBe(true);
    expect(s.stripe.changesMade).toBe(1);
    const rec = (await record(s, s.a.workspaceId))!;
    expect([rec.state, typeof rec.invoice, typeof rec.url]).toEqual(["bank", "string", "string"]);
    expect((await audits(s, s.a.workspaceId)).filter((a) => a[0] === "plan_change_requested")).toHaveLength(2);
  });

  it("an answer lost a moment ago is busy, not sent again at once", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    loseNextAnswer(s);
    await confirm(s, p.json.token);
    expect((await confirm(s, p.json.token)).json.error).toBe("plan_change_busy");
    s.tick(CLAIM_STALE_MS + 1000);
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
    expect(s.stripe.changesMade).toBe(1);
  });
});

describe("B4: a card only, and a payment in flight is waited for", () => {
  it("a default payment method that is not a card: refused before any preview", async () => {
    const s = await site();
    await personal(s);
    s.stripe.subscriptions.get(A.subscription)!.default_payment_method = { id: "pm_1Link", object: "payment_method", type: "link", link: {} };
    yearly(s);
    const r = await previewFor(s, "yearly");
    expect(r.status).toBe(409);
    expect(r.json.error).toBe("plan_change_card_needed");
    expect(s.stripe.to("/v1/invoices/create_preview")).toEqual([]);
  });

  it("a payment still processing: nothing voided, the plan follows when Stripe says it was paid", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "processing";
    const p = await previewFor(s, "yearly");
    expect((await confirm(s, p.json.token)).json).toEqual({ outcome: "processing", plan: "yearly" });
    expect(s.stripe.calls.filter((c) => c.path.endsWith("/void"))).toEqual([]);
    expect((await record(s, s.a.workspaceId))!.state).toBe("processing");
    await updated(s);
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["open"]);
    s.stripe.payInvoice(changeInvoices(s)[0]!.id);
    await updated(s);
    expect(await planOf(s.deps, s.a.workspaceId)).toEqual({ plan: "yearly", mark: null });
    expect((await record(s, s.a.workspaceId))!.state).toBe("changed");
  });
});

describe("B5: after a refused card, Stripe may or may not keep its pending update", () => {
  for (const clears of [false, true]) {
    it(`voiding ${clears ? "clears" : "keeps"} it: ${clears ? "a new preview at once" : "blocked with its own message until it lapses"}`, async () => {
      const s = await site();
      await personal(s);
      yearly(s);
      s.stripe.voidClearsPending = clears;
      s.stripe.change = "fails";
      const p = await previewFor(s, "yearly");
      expect((await confirm(s, p.json.token)).json).toEqual({ outcome: "failed" });
      s.stripe.change = "paid";
      const next = await previewFor(s, "yearly");
      if (clears) expect(next.status).toBe(200);
      else {
        expect([next.status, next.json.error]).toEqual([409, "plan_change_blocked"]);
        s.stripe.lapsePending(A.subscription);
        expect((await previewFor(s, "yearly")).status).toBe(200);
      }
      expect(openLeft(s)).toEqual([]);
    });
  }
});

describe("B6: the second preview is compared in full", () => {
  const cases: [string, (s: Site) => void][] = [
    ["tax", (s) => yearly(s, { tax: 500, due: 5700 })],
    ["the credit left after it", (s) => yearly(s, { startingBalance: -100, due: 5100 })],
    ["the card's last four", (s) => s.stripe.card(A.subscription, "visa", "0005")],
    ["the currency", (s) => (s.stripe.preview = { ...s.stripe.preview!, currency: "eur" })],
    ["the start day (a confirmation across UTC midnight)", (s) => yearly(s, { start: S0 + 86_400, end: S0 + 366 * 86_400 })],
    ["the renewal day", (s) => yearly(s, { end: S0 + 366 * 86_400 })],
  ];
  for (const [what, change] of cases) {
    it(`${what} differs: refused, nothing sent to change`, async () => {
      const s = await site();
      await personal(s);
      yearly(s);
      const p = await previewFor(s, "yearly");
      change(s);
      const r = await confirm(s, p.json.token);
      expect([r.status, r.json.error]).toEqual([409, "plan_change_changed"]);
      expect(changes(s)).toHaveLength(0);
    });
  }
});

describe("B7: the exact sentences only where their arithmetic holds", () => {
  const card = { brand: "visa", last4: "4242" };
  const parse = (o: Parameters<typeof previewOf>[0]) => parsePreview(previewOf(o), o.price, o.from)!;
  it("credit that pays whole months exactly", () => {
    const sc = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 2100, due: 0, start: S0, end: S0 + 31 * 86_400 }), card);
    expect(sc.foot).toBe(`Your plan changes at once: 5 GB from today. The credit pays the first three months; your Visa ending 4242 is charged $7.00 on ${dayWords(monthsAfter(T0, 3))} and $7 a month after that.`);
  });
  it("less than a month of credit: charged today", () => {
    const sc = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 300, due: 400, start: S0, end: S0 + 31 * 86_400 }), card);
    expect(sc.total).toEqual(["Charged today to Visa ending 4242", "$4.00"]);
    expect(sc.lines).toEqual([["Mythicshot Essentials, monthly", "$7.00 a month"], ["Unused part of your Personal year", "-$3.00"]]);
  });
  it("credit already on the account: no months worked out, and the unused part is not said to be kept as credit unless it is", () => {
    const sc = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 1800, due: 0, start: S0, end: S0 + 31 * 86_400, startingBalance: -500 }), card);
    expect(sc.foot).toBe(PLAN_CHANGE_MORE_WORDS.creditFallback("Visa ending 4242", "$7"));
    const used = screenOf("yearly", parse({ price: YEARLY_PRICE, from: PERSONAL_PRICE, plus: 7000, minus: 1800, due: 0, start: S0, end: S0 + 365 * 86_400, startingBalance: -6000 }), card);
    expect(used.lines.map((l) => l[0])).toContain("Paid from your credit");
  });
  it("an anchor on 31 January: the charge falls on the last day of a shorter month", () => {
    const start = Date.UTC(2027, 0, 31) / 1000;
    const sc = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 1000, due: 0, start, end: start + 28 * 86_400 }), card);
    // 3.00 left after the first month: part of the second, charged on 28 February.
    expect(sc.foot).toContain("on 28 February 2027 and");
  });
  it("tax on top: never a sentence that leaves it out", () => {
    const y = screenOf("yearly", parse({ price: YEARLY_PRICE, from: PERSONAL_PRICE, plus: 7000, minus: 1800, due: 5900, tax: 700, start: S0, end: S0 + 365 * 86_400 }), card);
    expect(y.foot).toBe(PLAN_CHANGE_MORE_WORDS.renewsPlusTax(dayWords(T0 + 365 * DAY), "$70"));
    const m = screenOf("monthly", parse({ price: MONTHLY_PRICE, from: PERSONAL_PRICE, plus: 700, minus: 1800, due: 0, tax: 70, total: -1030, start: S0, end: S0 + 31 * 86_400 }), card);
    // Rework round 2, P10: with tax on top it says so.
    expect(m.foot).toBe(PLAN_CHANGE_MORE_WORDS.creditFallbackPlusTax("Visa ending 4242", "$7"));
  });
  it("a discount: the figures do not add up, so no amount is worked out", () => {
    const b = previewOf({ price: YEARLY_PRICE, from: PERSONAL_PRICE, plus: 7000, minus: 1800, due: 4200, total: 4200, start: S0, end: S0 + 365 * 86_400 });
    b.total_discount_amounts = [{ amount: 1000, discount: "di_1" }];
    const y = screenOf("yearly", parsePreview(b, YEARLY_PRICE, PERSONAL_PRICE)!, card);
    expect(y.foot).toBe(PLAN_CHANGE_MORE_WORDS.renewsOnly(dayWords(T0 + 365 * DAY)));
  });
});

describe("B8: no state stuck forever", () => {
  it("a customer owing a balance can preview: the amount due is Stripe's, with the balance shown", async () => {
    const s = await site();
    await personal(s);
    yearly(s, { startingBalance: 500, due: 5700 });
    const r = await previewFor(s, "yearly");
    expect(r.status, r.text).toBe(200);
    expect(r.json.total[1]).toBe("$57.00");
    expect(r.json.lines.map((l: string[]) => l[0])).toContain("Balance on your account");
  });

  it("a change's invoice deleted at Stripe, or left a draft, is settled, never 'Stripe did not answer' forever", async () => {
    for (const how of ["deleted", "draft"] as const) {
      const s = await site();
      await personal(s);
      yearly(s);
      s.stripe.change = "bank";
      const p = await previewFor(s, "yearly");
      await confirm(s, p.json.token);
      const inv = changeInvoices(s)[0]!;
      if (how === "deleted") s.stripe.invoices.delete(inv.id);
      else inv.status = "draft";
      s.stripe.lapsePending(A.subscription);
      expect((await previewFor(s, "yearly")).status, how).toBe(200);
      expect(s.stripe.invoices.has(inv.id), how).toBe(false);
    }
  });

  it("the bank's approval with no amount in Stripe's answer: voided, never sent to a page for an unknown amount", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        delete ((answer.body as Json).latest_invoice as Json).amount_due;
      }
    };
    expect((await confirm(s, p.json.token)).json.outcome).toBe("failed");
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
  });

  it("Stripe's invoice for more than confirmed while the bank asks: voided, no page offered", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "more_bank";
    const p = await previewFor(s, "yearly");
    expect((await confirm(s, p.json.token)).json.outcome).toBe("failed");
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
  });
});

describe("B10, B11, B12 and C3", () => {
  it("a void that cannot be confirmed stops Stripe's own collection of that invoice (auto_advance false)", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    s.stripe.voidDown = true;
    const p = await previewFor(s, "yearly");
    expect((await confirm(s, p.json.token)).json).toEqual({ outcome: "failed", closed: false });
    expect(changeInvoices(s)[0]!.auto_advance).toBe(false);
  });

  it("a failed plan-change payment is recorded with its own stage", async () => {
    const s = await site();
    await personal(s);
    await notify(s.deps, eventOf("invoice.payment_failed", { id: "in_1x", customer: A.customer, billing_reason: "subscription_update" }));
    expect(await s.deps.db.all("SELECT detail FROM audit WHERE event = 'billing_payment_failed'")).toEqual([{ detail: '{"stage":"plan_change"}' }]);
  });

  it("a delete recorded while the confirmation runs: nothing is sent to change", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call) => {
      if (call.path === "/v1/invoices/create_preview") {
        s.stripe.hook = null;
        await s.deps.db.run("INSERT INTO account_removal (user_id, workspace_id, started_at, started_by, total) VALUES (?, ?, ?, ?, 0)", [s.a.userId, s.a.workspaceId, T0, s.a.userId]).catch(async () => s.deps.db.run("UPDATE user SET status = 'disabled' WHERE id = ?", [s.a.userId]));
      }
    };
    expect((await confirm(s, p.json.token)).status).toBe(409);
    expect(changes(s)).toHaveLength(0);
  });

  it("Stripe refuses the change request itself: 502 every time, never the failed card's step", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.refuseChange = true;
    const p = await previewFor(s, "yearly");
    expect((await confirm(s, p.json.token)).status).toBe(502);
    expect((await confirm(s, p.json.token)).status).toBe(502);
    expect((await record(s, s.a.workspaceId))!.state).toBe("stripe_refused");
  });
});

describe("C2, C4, C5: the dialog's modal rules", () => {
  it("traps Tab, makes the page behind inert, ignores Escape and Cancel while a request runs, and notes a changed amount only for plan_change_changed", () => {
    const js = billingScript(OFFER_PERSONAL);
    expect(js).toContain('setAttribute("inert", "")');
    expect(js).toContain('e.key === "Tab"');
    expect(js).toMatch(/function dismiss\(\) \{\s*if \(busy\) return;/);
    // Rework round 2, P7: the note is decided by what was shown, not by the error code.
    expect(js).toContain("preview(true)");
    expect(js).toContain("shownTotal");
    // After the wait for Stripe's notice, the card is drawn without Change plan and the focus goes to its message.
    expect(js).toContain("changeDone = true");
    expect(js).toContain("l.focus()");
  });
});

describe("C6: metered", () => {
  it("a 402 with three open invoices to void, and a preview that heals a stale status, stay in the budget", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "card_error";
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        for (const n of [1, 2]) s.stripe.invoices.set(`in_1Extra${n}aaaaaaaaaaaaaaaa`, { id: `in_1Extra${n}aaaaaaaaaaaaaaaa`, object: "invoice", customer: A.customer, parent: { type: "subscription_details", subscription_details: { subscription: A.subscription } }, status: "open", billing_reason: "subscription_update", created: Math.floor(s.deps.now() / 1000) });
      }
    };
    budgetSeen.clear();
    expect((await confirm(s, p.json.token)).json.outcome).toBe("failed");
    expect(openLeft(s)).toEqual([]);
    const confirmCalls = budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.confirm}`)!;
    // A stale live status, read back first.
    s.stripe.lapsePending(A.subscription);
    await s.deps.db.run("UPDATE workspace SET subscription_period_end = ? WHERE id = ?", [T0 - 10 * DAY, s.a.workspaceId]);
    s.stripe.change = "paid";
    budgetSeen.clear();
    const healed = await previewFor(s, "yearly");
    expect(healed.status, healed.text).toBe(200);
    const previewCalls = budgetSeen.get(`POST ${PLAN_CHANGE_PATHS.preview}`)!;
    console.log(`402 with three voids: ${confirmCalls} calls; preview with a heal: ${previewCalls} calls`);
    expect(confirmCalls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
    expect(previewCalls).toBeLessThanOrEqual(SUBREQUEST_BUDGET);
  });
});

void [BILLING_ALL, send];
