// End to end, on both targets: a monthly subscriber switches to the yearly plan at Stripe, billing
// stores it from Stripe's notice (storeSubscription, src/billing.ts) with `plan` and `plan_was` on
// its audit row, and the monitor's digest of that day names the switch. Stripe is the fake of
// test/fake-stripe.ts: no test reaches any network.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS } from "../src/billing.ts";
import { digestLines } from "../src/monitor-digest.ts";
import { BILLING_YEARLY, YEARLY_PRICE, eventOf, notify, sessionOf, withBilling, checkoutBody } from "./fake-stripe.ts";
import { send, type Json } from "./bundle.ts";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;

describe("a switch from monthly to yearly, stored by billing, named by the digest", () => {
  it("the audit row carries the plan before and after, and the day's digest says monthly to yearly", async () => {
    const ctx = await makeDeps({});
    let now = T0;
    ctx.deps.now = () => now;
    const stripe = withBilling(ctx.deps, BILLING_YEARLY);
    await seedAccount(ctx.deps, { username: "siteadmin", admin: true });
    const a = await seedAccount(ctx.deps, { username: "alpha" });
    const sa = await sessionOf(ctx.deps, a.userId);
    // Subscribes monthly.
    const r = await send(ctx.deps, "POST", BILLING_PATHS.checkout, { headers: { ...sa.headers, "content-type": "application/json" }, body: checkoutBody("monthly") });
    expect(r.status, r.text).toBe(200);
    const cs = (await ctx.deps.db.first<Json>("SELECT checkout_session_id FROM workspace WHERE id = ?", [a.workspaceId]))!.checkout_session_id as string;
    stripe.subscription("sub_A", "cus_A", "active", { price: "price_FAKE", periodEnd: (T0 + 30 * DAY) / 1000 });
    expect((await notify(ctx.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: a.workspaceId, customer: "cus_A", subscription: "sub_A", payment_status: "paid" }))).status).toBe(200);
    // The next day, the switch at Stripe: the yearly price, a new period.
    now = T0 + DAY;
    stripe.subscription("sub_A", "cus_A", "active", { price: YEARLY_PRICE, periodEnd: (T0 + 366 * DAY) / 1000 });
    expect((await notify(ctx.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    const rows = await ctx.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'billing_changed' AND workspace_id = ? ORDER BY at, id", [a.workspaceId]);
    expect(rows.map((x) => JSON.parse(x.detail)).map((d) => [d.plan_was, d.plan])).toEqual([
      ["none", "monthly"],
      ["monthly", "yearly"],
    ]);
    const day = Math.floor((T0 + DAY) / DAY) * DAY;
    const lines = await digestLines(ctx.deps, day);
    expect(lines.changes).toEqual([{ kind: "plan", address: a.email, from: "monthly", to: "yearly" }]);
    expect(lines.totals).toEqual({ accounts: 2, paying: 1, byPlan: [{ plan: "yearly", n: 1 }, { plan: "monthly", n: 0 }] });
  });
});
