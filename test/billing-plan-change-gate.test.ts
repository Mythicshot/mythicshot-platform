// Changing plan (Plan 14), the merge-gate review's activation points, on both targets: an overcharge over the cap is
// kept and mailed until a person clears it; money found paid in the window is never called cleaned up; a change that
// settles drops its stuck mark; a delete voids the change's own open invoice; the sweep re-checks a change found failed
// within its hour. Fake Stripe only.
import { describe, expect, it } from "vitest";
import { prepareDeletion } from "../src/billing.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { billingPricesCheck } from "../src/monitor-checks.ts";
import type { CheckContext } from "../src/monitor.ts";
import { CLAIM_STALE_MS } from "../src/plan-change-rules.ts";
import { type Json } from "./bundle.ts";
import { YEARLY_PRICE } from "./fake-stripe.ts";
import { A, DAY, S0, audits, confirm, personal, previewFor, record, site, updated, yearly, type Site } from "./plan-change-world.ts";

const changeInvoices = (s: Site) => [...s.stripe.invoices.values()].filter((i) => i.id.startsWith("in_1Change"));
const lose = (s: Site) => {
  s.stripe.hook = async (call) => {
    if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
      s.stripe.hook = null;
      throw new Error("connection reset");
    }
  };
};
const all = () => true;

describe("B1: an overcharge over the cap", () => {
  it("is kept on the record, mailed to the operator, and never cleared by the weekly clearing", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    const p = await previewFor(s, "yearly");
    s.stripe.hook = async (call, answer) => {
      if (call.method === "POST" && call.path === `/v1/subscriptions/${A.subscription}`) {
        s.stripe.hook = null;
        ((answer.body as Json).latest_invoice as Json).amount_due = 5200 + 150;
      }
    };
    expect((await confirm(s, p.json.token)).json.outcome).toBe("changed");
    expect((await record(s, s.a.workspaceId))!.overDue).toBe(150);
    const report = await billingPricesCheck.run({ deps: s.deps, now: s.deps.now() + 3 * DAY, billing: true } as unknown as CheckContext);
    expect(report.key).toContain(`plan_change:${s.a.workspaceId}`);
    s.tick(8 * DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.overDue).toBe(150);
  });
});

describe("B3 and B4", () => {
  it("B3: a change's invoice found paid in the window while the price did not change: money taken without the change, with its amount", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    const i = changeInvoices(s)[0]!;
    Object.assign(i, { status: "paid", amount_paid: i.amount_due });
    s.stripe.lapsePending(A.subscription);
    s.tick(CLAIM_STALE_MS + 1000);
    await updated(s);
    const rec = (await record(s, s.a.workspaceId))!;
    expect([rec.state, rec.charged, rec.invoice]).toEqual(["paid_unapplied", 5200, i.id]);
  });

  it("B4: a change marked stuck that later settles itself drops the mark", async () => {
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
    await updated(s);
    s.tick(25 * 3_600_000);
    await updated(s);
    expect((await record(s, s.a.workspaceId))!.stuck).toBe(1);
    s.stripe.failing.clear();
    await updated(s);
    const rec = (await record(s, s.a.workspaceId))!;
    expect(rec.state).toBe("failed");
    expect(rec).not.toHaveProperty("stuck");
  });
});

describe("B5: a delete voids the change's own open invoice, with its started row", () => {
  it("while the bank's approval waits, also when the change was on a subscription the record no longer names", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    s.stripe.subscription("sub_NEW", A.customer, "active", { price: YEARLY_PRICE, periodEnd: S0 + 300 * 86_400 });
    await s.deps.db.run("UPDATE workspace SET stripe_subscription_id = 'sub_NEW' WHERE id = ?", [s.a.workspaceId]);
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.a.userId, all, true)).toBe("ok");
    expect(changeInvoices(s).map((i) => i.status)).toEqual(["void"]);
    const started = await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'action_started' AND workspace_id = ?", [s.a.workspaceId]);
    expect(started.map((r) => JSON.parse(r.detail).action)).toContain("plan_change_void");
  });
});

describe("B6: the sweep re-checks a change found failed within its hour", () => {
  it("with no notice: a slow first sending that completed is written changed by the sweep", async () => {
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
    s.stripe.subscription(A.subscription, A.customer, "active", { price: YEARLY_PRICE, periodEnd: S0 + 365 * 86_400 });
    s.tick(60_000);
    await billingSweep(s.deps, { removal: false });
    expect((await record(s, s.a.workspaceId))!.state).toBe("changed");
    expect((await audits(s, s.a.workspaceId)).at(-1)![0]).toBe("plan_change_outcome");
  });
});

describe("rework round 1 of step 3: items 8 and 9", () => {
  it("8: a delete finding the change's invoice PAID records a billing problem (amount only) and goes on", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "bank";
    await confirm(s, (await previewFor(s, "yearly")).json.token);
    const i = changeInvoices(s)[0]!;
    Object.assign(i, { status: "paid", amount_paid: i.amount_due });
    expect(await prepareDeletion(s.deps, s.a.workspaceId, s.a.userId, all, true)).toBe("ok");
    const rows = await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'plan_change_outcome' AND workspace_id = ? AND json_extract(detail, '$.at_deletion') = 1", [s.a.workspaceId]);
    expect(rows.map((r) => JSON.parse(r.detail))).toEqual([{ outcome: "paid_unapplied", plan: "yearly", plan_was: "personal", at_deletion: 1, amount: 5200, currency: "usd" }]);
    expect(JSON.stringify(rows)).not.toMatch(/in_|sub_|cus_/);
  });

  it("9: every paid change invoice in the window is summed, more than one is flagged, and one of 0 is no payment", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    const i = changeInvoices(s)[0]!;
    Object.assign(i, { status: "paid", amount_paid: 100 });
    s.stripe.invoices.set("in_1Changebbbbbbbbbbbbbbb", { ...JSON.parse(JSON.stringify(i)), id: "in_1Changebbbbbbbbbbbbbbb", amount_paid: 200 });
    s.stripe.invoices.set("in_1Changeccccccccccccccc", { ...JSON.parse(JSON.stringify(i)), id: "in_1Changeccccccccccccccc", amount_paid: 0 });
    s.stripe.lapsePending(A.subscription);
    s.tick(CLAIM_STALE_MS + 1000);
    await updated(s);
    const rec = (await record(s, s.a.workspaceId))!;
    expect([rec.state, rec.charged]).toEqual(["paid_unapplied", 300]);
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", expect.objectContaining({ outcome: "paid_unapplied", several: 1 })]);
    // Only a 0-amount one: no payment, cleaned up as before.
    const t = await site();
    await personal(t);
    yearly(t);
    t.stripe.change = "fails";
    const q = await previewFor(t, "yearly");
    lose(t);
    await confirm(t, q.json.token);
    Object.assign(changeInvoices(t)[0]!, { status: "paid", amount_paid: 0 });
    t.stripe.lapsePending(A.subscription);
    t.tick(CLAIM_STALE_MS + 1000);
    await updated(t);
    expect((await record(t, t.a.workspaceId))!.state).not.toBe("paid_unapplied");
  });
});

describe("rework round 2 of step 3: R1", () => {
  it("a change invoice paid from the customer's credit (amount_paid 0, total over 0) is money taken: the card's part and the credit's are both recorded; only a true zero invoice is no payment", async () => {
    const s = await site();
    await personal(s);
    yearly(s);
    s.stripe.change = "fails";
    const p = await previewFor(s, "yearly");
    lose(s);
    await confirm(s, p.json.token);
    Object.assign(changeInvoices(s)[0]!, { status: "paid", amount_paid: 0, total: 5200, starting_balance: -5200, ending_balance: 0 });
    s.stripe.lapsePending(A.subscription);
    s.tick(CLAIM_STALE_MS + 1000);
    await updated(s);
    const rec = (await record(s, s.a.workspaceId))!;
    expect([rec.state, rec.charged, rec.creditUsed]).toEqual(["paid_unapplied", 0, 5200]);
    expect((await audits(s, s.a.workspaceId)).at(-1)).toEqual(["plan_change_outcome", expect.objectContaining({ outcome: "paid_unapplied", credit_used: 5200 })]);
    const t = await site();
    await personal(t);
    yearly(t);
    t.stripe.change = "fails";
    const q = await previewFor(t, "yearly");
    lose(t);
    await confirm(t, q.json.token);
    Object.assign(changeInvoices(t)[0]!, { status: "paid", amount_paid: 0, total: 0, starting_balance: 0, ending_balance: 0 });
    t.stripe.lapsePending(A.subscription);
    t.tick(CLAIM_STALE_MS + 1000);
    await updated(t);
    expect((await record(t, t.a.workspaceId))!.state).not.toBe("paid_unapplied");
  });
});
