// The second review's points, on both targets: the 409 path is counted like every checkout; a
// difference is an alarm only when it is one (an owner moving subscribers to the price sold now, a
// resubscribe, a switch at Stripe before a late notice are not); two writers of the paid columns
// cannot both record; the billing state and the billing script never wait for Stripe, and cold
// requests at once make one read and one log line; the sweep's price comparison is a step of its own,
// within its own share of the budget, reaching more than 25 subscriptions over runs; the product
// rule with three products; and the choice of each Subscribe page as its one script reads it.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS, repairPaidCheckout } from "../src/billing.ts";
import { PRICE_CACHE_MS, PRICE_READ_FAILED } from "../src/billing-prices.ts";
import { LOOKUP_KEYS, offerOf, type BillingSettings } from "../src/billing-rules.ts";
import { CALLS_AT_THE_END, PRICE_STEP_RESERVE, billingSweep } from "../src/billing-sweep.ts";
import { SUBSCRIBE_JS, subscribeHtml } from "../src/dash/billing.ts";
import { SUBREQUEST_BUDGET } from "../src/budget.ts";
import type { Deps } from "../src/ports.ts";
import { send, type Json } from "./bundle.ts";
import { BILLING_LOOKUP, OFFER_MONTHLY, OFFER_PERSONAL, OFFER_PERSONAL_NO_YEARLY, OFFER_YEARLY, checkoutBody, eventOf, notify, sessionOf, withBilling, type FakeStripe } from "./fake-stripe.ts";
import { FakeDocument } from "./pages-dom.ts";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const KEYS = LOOKUP_KEYS;
const MONTHLY_PRODUCT = "prod_FAKE_MONTHLY";
const YEARLY_PRODUCT = "prod_FAKE_YEARLY";
const PERSONAL_PRODUCT = "prod_FAKE_PERSONAL";

afterEach(() => vi.restoreAllMocks());

async function site(billing: BillingSettings = BILLING_LOOKUP) {
  const ctx = await makeDeps({});
  let now = T0;
  ctx.deps.now = () => now;
  const stripe = withBilling(ctx.deps, billing);
  await seedAccount(ctx.deps, { username: "siteadmin", admin: true });
  const a = await seedAccount(ctx.deps, { username: "alpha" });
  const sa = await sessionOf(ctx.deps, a.userId);
  return { ...ctx, stripe: stripe as FakeStripe, a, sa, advance: (ms: number) => (now += ms) };
}
type Site = Awaited<ReturnType<typeof site>>;

/** The three prices, each on a product of its own. */
function keyAll(stripe: FakeStripe): void {
  stripe.keyPrice(KEYS.monthly, "price_M1", 700, "month", { product: MONTHLY_PRODUCT });
  stripe.keyPrice(KEYS.yearly, "price_Y1", 7000, "year", { product: YEARLY_PRODUCT });
  stripe.keyPrice(KEYS.personal, "price_P1", 3600, "year", { product: PERSONAL_PRODUCT });
}
const checkout = (s: Site, body: string) => send(s.deps, "POST", BILLING_PATHS.checkout, { headers: { ...s.sa.headers, "content-type": "application/json" }, body });
const page = async (deps: Deps) => (await send(deps, "GET", "/billing/subscribe")).text;
const rowOf = (deps: Deps, id: string) => deps.db.first<Json>("SELECT * FROM workspace WHERE id = ?", [id]);
const mismatches = (deps: Deps) => deps.db.all<Json>("SELECT detail FROM audit WHERE event = 'billing_price_mismatch' ORDER BY at, id");
type Price = { id: string; interval: "month" | "year"; amount: number; lookupKey?: string | null; product?: string };

/** A checkout of `plan` at `shown`; then, before or with the completed notice, Stripe says the subscription is on `price`. */
async function subscribe(s: Site, plan: "monthly" | "yearly" | "personal", shown: string, price: Price, sub = "sub_A") {
  const r = await checkout(s, checkoutBody(plan, shown));
  expect(r.status, r.text).toBe(200);
  const cs = (await rowOf(s.deps, s.a.workspaceId))!.checkout_session_id as string;
  s.stripe.subscription(sub, "cus_A", "active", { price, periodEnd: (T0 + 300 * DAY) / 1000 });
  expect((await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: s.a.workspaceId, customer: "cus_A", subscription: sub, payment_status: "paid" }))).status).toBe(200);
  return cs;
}
const updated = async (s: Site, price: Price, sub = "sub_A") => {
  s.stripe.subscription(sub, "cus_A", "active", { price, periodEnd: (T0 + 300 * DAY) / 1000 });
  expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: sub, customer: "cus_A" }))).status).toBe(200);
};

describe("the 409 path", () => {
  it("is counted like every checkout: past the hour's count it answers 429", async () => {
    const s = await site();
    keyAll(s.stripe);
    let last = 0;
    for (let i = 0; i < 25; i++) last = (await checkout(s, checkoutBody("monthly", "price_OLD"))).status;
    expect(last).toBe(429);
  });
});

describe("a difference is an alarm only when it is one", () => {
  it("an owner moving a subscriber to the price sold now is no alarm", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "yearly", "price_Y1", { id: "price_Y1", interval: "year", amount: 7000, lookupKey: KEYS.yearly, product: YEARLY_PRODUCT });
    s.stripe.keyPrice(KEYS.yearly, "price_Y2", 9000, "year", { product: YEARLY_PRODUCT });
    s.advance(PRICE_CACHE_MS + 1);
    await page(s.deps);
    await updated(s, { id: "price_Y2", interval: "year", amount: 9000, lookupKey: KEYS.yearly, product: YEARLY_PRODUCT });
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_amount).toBe(9000);
    expect(await mismatches(s.deps)).toEqual([]);
  });

  it("a resubscribe (a new subscription linked by its checkout or the repair) is no 'changed'; its checkout is still compared", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "monthly", "price_M1", { id: "price_M1", interval: "month", amount: 700, lookupKey: KEYS.monthly, product: MONTHLY_PRODUCT });
    await updated(s, { id: "price_M1", interval: "month", amount: 700, lookupKey: KEYS.monthly, product: MONTHLY_PRODUCT });
    s.stripe.subscriptions.get("sub_A")!.status = "canceled";
    expect((await notify(s.deps, eventOf("customer.subscription.deleted", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    // A new subscription at the price shown: nothing.
    await subscribe(s, "monthly", "price_M1", { id: "price_M1", interval: "month", amount: 700, lookupKey: KEYS.monthly, product: MONTHLY_PRODUCT }, "sub_B");
    expect(await mismatches(s.deps)).toEqual([]);
    s.stripe.subscriptions.get("sub_B")!.status = "canceled";
    expect((await notify(s.deps, eventOf("customer.subscription.deleted", { id: "sub_B", customer: "cus_A" }))).status).toBe(200);
    // Another, charged otherwise than shown, linked by the sweep's repair (its notice never came): the checkout is compared.
    const r = await checkout(s, checkoutBody("monthly", "price_M1"));
    expect(r.status).toBe(200);
    const cs = (await rowOf(s.deps, s.a.workspaceId))!.checkout_session_id as string;
    s.stripe.subscription("sub_C", "cus_A", "active", { price: { id: "price_M9", interval: "month", amount: 900, lookupKey: null, product: MONTHLY_PRODUCT }, periodEnd: (T0 + 300 * DAY) / 1000 });
    s.stripe.complete(cs, "cus_A", "sub_C");
    expect(await repairPaidCheckout(s.deps, s.a.workspaceId, cs)).toBe("linked");
    const rows = (await mismatches(s.deps)).map((r) => JSON.parse(r.detail).kind);
    expect(rows).toEqual(["checkout"]);
  });

  it("a switch at Stripe to another plan before a late completed notice is no alarm", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "monthly", "price_M1", { id: "price_Y1", interval: "year", amount: 7000, lookupKey: KEYS.yearly, product: YEARLY_PRODUCT });
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    expect(await mismatches(s.deps)).toEqual([]);
  });
});

describe("two writers of what a subscriber pays", () => {
  it("a sweep's older read-back neither overwrites a notice's newer one nor records a second difference", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "yearly", "price_Y1", { id: "price_Y1", interval: "year", amount: 7000, lookupKey: KEYS.yearly, product: YEARLY_PRODUCT });
    // Stripe now says 84.00; while the sweep reads it, Stripe changes to 90.00 and its notice is taken first.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_YX", interval: "year", amount: 8400, lookupKey: null, product: YEARLY_PRODUCT }, periodEnd: (T0 + 300 * DAY) / 1000 });
    let raced = false;
    s.stripe.hook = async (call) => {
      if (raced || call.path !== "/v1/subscriptions/sub_A") return;
      raced = true;
      s.stripe.hook = null;
      await updated(s, { id: "price_YZ", interval: "year", amount: 9000, lookupKey: null, product: YEARLY_PRODUCT });
    };
    s.advance(DAY);
    await billingSweep(s.deps, { removal: false });
    expect(raced).toBe(true);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_amount).toBe(9000);
    expect((await mismatches(s.deps)).map((r) => JSON.parse(r.detail).amount)).toEqual([9000]);
  });
});

describe("never waiting for Stripe", () => {
  it("the billing state answers at once with Stripe hung, and reads the prices in the background", async () => {
    const s = await site();
    keyAll(s.stripe);
    s.stripe.hook = async (call) => {
      if (call.path === "/v1/prices") await new Promise(() => {});
    };
    const started = Date.now();
    // Not waiting for the background read either: it is let to give up by itself.
    const r = await send(s.deps, "GET", BILLING_PATHS.state, { headers: s.sa.headers, settle: false });
    expect(r.status).toBe(200);
    expect(Date.now() - started).toBeLessThan(2500);
    await new Promise((r) => setTimeout(r, 3500));
  }, 20_000);

  it("cold requests at once make one read of Stripe and one line in the log", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await site();
    keyAll(s.stripe);
    s.stripe.failing.add("/v1/prices");
    await Promise.all([page(s.deps), page(s.deps), page(s.deps), page(s.deps), page(s.deps), send(s.deps, "GET", "/dash/billing.js"), send(s.deps, "GET", BILLING_PATHS.state, { headers: s.sa.headers })]);
    expect(s.stripe.to("/v1/prices")).toHaveLength(1);
    expect(logged.mock.calls.map((c) => c.join(" ")).filter((l) => l === PRICE_READ_FAILED)).toHaveLength(1);
  });
});

describe("the sweep's price comparison", () => {
  it("is a step of its own: with the earlier steps out of budget it still compares within its own share", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "yearly", "price_Y1", { id: "price_Y1", interval: "year", amount: 7000, lookupKey: KEYS.yearly, product: YEARLY_PRODUCT });
    s.advance(DAY);
    const before = s.stripe.to("/v1/subscriptions/sub_A").length;
    const summary = await billingSweep(s.deps, { removal: false, calls: () => SUBREQUEST_BUDGET - CALLS_AT_THE_END - PRICE_STEP_RESERVE });
    expect(summary.pricesChecked).toBe(1);
    expect(s.stripe.to("/v1/subscriptions/sub_A").length).toBe(before + 1);
  });

  it("reaches more than 25 subscriptions over runs, those compared longest ago first", async () => {
    const s = await site();
    keyAll(s.stripe);
    for (let i = 0; i < 30; i++) {
      const w = await seedAccount(s.deps, { username: `payer${i}` });
      const sub = `sub_P${i}`;
      await s.deps.db.run(
        "UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = 'active', subscription_plan = 'monthly', subscription_period_end = ?, subscription_amount = 700, subscription_currency = 'usd', subscription_interval = 'month', subscription_price_id = 'price_M1' WHERE id = ?",
        [`cus_P${i}`, sub, T0 + 300 * DAY, w.workspaceId],
      );
      s.stripe.subscription(sub, `cus_P${i}`, "active", { price: { id: "price_M1", interval: "month", amount: 700, lookupKey: KEYS.monthly, product: MONTHLY_PRODUCT }, periodEnd: (T0 + 300 * DAY) / 1000 });
    }
    const reads = () => s.stripe.calls.filter((c) => c.path.startsWith("/v1/subscriptions/sub_P")).length;
    expect((await billingSweep(s.deps, { removal: false })).pricesChecked).toBe(25);
    expect(reads()).toBe(25);
    s.advance(3_600_000);
    expect((await billingSweep(s.deps, { removal: false })).pricesChecked).toBe(5);
    expect(reads()).toBe(30);
    s.advance(DAY);
    expect((await billingSweep(s.deps, { removal: false })).pricesChecked).toBe(25);
  }, 60_000);
});

describe("the product rule with three products", () => {
  it("a keyless price on the yearly product is yearly, on the monthly product monthly, on Personal's Personal", async () => {
    const s = await site();
    keyAll(s.stripe);
    await page(s.deps);
    await subscribe(s, "monthly", "price_M1", { id: "price_M1", interval: "month", amount: 700, lookupKey: KEYS.monthly, product: MONTHLY_PRODUCT });
    const plan = async () => {
      const r = (await rowOf(s.deps, s.a.workspaceId))!;
      return r.subscription_plan_personal === 1 && r.subscription_plan === null ? "personal" : r.subscription_plan;
    };
    await updated(s, { id: "price_OLD_Y", interval: "year", amount: 6000, lookupKey: null, product: YEARLY_PRODUCT });
    expect(await plan()).toBe("yearly");
    await updated(s, { id: "price_OLD_P", interval: "year", amount: 3000, lookupKey: null, product: PERSONAL_PRODUCT });
    expect(await plan()).toBe("personal");
    await updated(s, { id: "price_OLD_M", interval: "month", amount: 600, lookupKey: null, product: MONTHLY_PRODUCT });
    expect(await plan()).toBe("monthly");
  });
});

describe("the one script's choice on each page", () => {
  it("reads the plan and the price each page carries", () => {
    const body = SUBSCRIBE_JS.match(/  var OPTIONS = [\s\S]*?\n  function chosen\(\) \{[\s\S]*?\n  }\n/)![0];
    const choiceOf = (html: string, check?: string) => {
      const doc = new FakeDocument(html);
      const $ = (id: string) => {
        const el = doc.getElementById(id);
        if (el === null) return null;
        const checked = check === undefined ? el.getAttribute("checked") !== null : id === check;
        return { checked, getAttribute: (n: string) => el.getAttribute(n) };
      };
      return new Function("$", `${body}\nreturn chosen();`)($);
    };
    expect(choiceOf(subscribeHtml(OFFER_MONTHLY))).toEqual({ plan: "monthly", price: "price_FAKE" });
    expect(choiceOf(subscribeHtml(OFFER_YEARLY))).toEqual({ plan: "yearly", price: "price_FAKE_YEARLY" });
    expect(choiceOf(subscribeHtml(OFFER_YEARLY), "plan-monthly")).toEqual({ plan: "monthly", price: "price_FAKE" });
    expect(choiceOf(subscribeHtml(OFFER_PERSONAL))).toEqual({ plan: "yearly", price: "price_FAKE_YEARLY" });
    expect(choiceOf(subscribeHtml(OFFER_PERSONAL), "plan-personal")).toEqual({ plan: "personal", price: "price_FAKE_PERSONAL" });
    expect(choiceOf(subscribeHtml(OFFER_PERSONAL_NO_YEARLY))).toEqual({ plan: "monthly", price: "price_FAKE" });
    expect(choiceOf(subscribeHtml(null))).toBeNull();
    void offerOf;
  });
});
