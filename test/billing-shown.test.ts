// "The amount shown is the amount charged", on both targets: the Subscribe page carries the price
// id of each plan it offers; a checkout names the plan and that price id, and is refused with 409
// prices_changed when the price sold now is another (never a silent fall back or swap); a pending
// checkout is offered again only for the same price; what each subscriber pays is stored from the
// site's own read-back and shown on the Billing card; a difference between what was shown or stored
// and what Stripe charges is recorded once and reaches the operator (digest and monitor); a failed
// price read always leaves a line in the log; STRIPE_PLANS; a read that hangs poisons nothing;
// Stripe's own decimals. Stripe is the fake of test/fake-stripe.ts: no test reaches any network.
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS } from "../src/billing.ts";
import { PRICE_CACHE_MS, PRICE_READ_FAILED, PRICE_READ_FORBIDDEN, PRICE_RETRY_MS, clearPriceCache, priceUnusable } from "../src/billing-prices.ts";
import { LOOKUP_KEYS, billingFromSettings, priceWordsOf, stripeDecimals, ZERO_DECIMAL_CURRENCIES, type BillingSettings } from "../src/billing-rules.ts";
import { billingSweep } from "../src/billing-sweep.ts";
import { PRICES_CHANGED, PRICES_UNKNOWN } from "../src/dash/billing.ts";
import { billingPricesCheck } from "../src/monitor-checks.ts";
import { digestLines } from "../src/monitor-digest.ts";
import { Notes, type CheckContext } from "../src/monitor.ts";
import type { Deps } from "../src/ports.ts";
import { STRIPE_JS_URL } from "../src/stripe.ts";
import { send, type Json } from "./bundle.ts";
import { BILLING, BILLING_ALL, BILLING_LOOKUP, CS, ESSENTIALS_PRODUCT, PERSONAL_PRODUCT, checkoutBody, eventOf, notify, sessionOf, withBilling, type FakeStripe } from "./fake-stripe.ts";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const KEYS = LOOKUP_KEYS;

afterEach(() => vi.restoreAllMocks());

async function site(billing: BillingSettings = BILLING_LOOKUP) {
  const ctx = await makeDeps({});
  let now = T0;
  ctx.deps.now = () => now;
  const stripe = withBilling(ctx.deps, billing);
  const admin = await seedAccount(ctx.deps, { username: "siteadmin", admin: true });
  const a = await seedAccount(ctx.deps, { username: "alpha" });
  const b = await seedAccount(ctx.deps, { username: "bravo" });
  const sa = await sessionOf(ctx.deps, a.userId);
  const sb = await sessionOf(ctx.deps, b.userId);
  return { ...ctx, stripe: stripe as FakeStripe, admin, a, b, sa, sb, advance: (ms: number) => (now += ms) };
}
type Site = Awaited<ReturnType<typeof site>>;

function keyAll(stripe: FakeStripe): void {
  stripe.keyPrice(KEYS.monthly, "price_M1", 700, "month");
  stripe.keyPrice(KEYS.yearly, "price_Y1", 7000, "year");
  stripe.keyPrice(KEYS.personal, "price_P1", 3600, "year");
}
const checkout = (deps: Deps, headers: Record<string, string>, body?: string) =>
  send(deps, "POST", BILLING_PATHS.checkout, body === undefined ? { headers } : { headers: { ...headers, "content-type": "application/json" }, body });
const page = async (deps: Deps, query = "") => (await send(deps, "GET", `/billing/subscribe${query}`)).text;
const rowOf = (deps: Deps, id: string) => deps.db.first<Json>("SELECT * FROM workspace WHERE id = ?", [id]);
const sessions = (stripe: FakeStripe) => stripe.to("/v1/checkout/sessions");
const priceSent = (stripe: FakeStripe, n: number) => Object.fromEntries(sessions(stripe)[n].form!)["line_items[0][price]"];
const mismatches = (deps: Deps) => deps.db.all<Json>("SELECT workspace_id, detail FROM audit WHERE event = 'billing_price_mismatch' ORDER BY at, id");

/** A checkout of `plan` at `shown`, then Stripe's completed notice for a live subscription of `price`. */
async function subscribe(s: Site, plan: "monthly" | "yearly" | "personal", shown: string, price: { id: string; interval: "month" | "year"; amount: number; lookupKey?: string | null; product?: string }) {
  const r = await checkout(s.deps, s.sa.headers, checkoutBody(plan, shown));
  expect(r.status, r.text).toBe(200);
  const cs = (await rowOf(s.deps, s.a.workspaceId))!.checkout_session_id as string;
  s.stripe.subscription("sub_A", "cus_A", "active", { price, periodEnd: (T0 + 300 * DAY) / 1000 });
  const n = await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: s.a.workspaceId, customer: "cus_A", subscription: "sub_A", payment_status: "paid" }));
  expect(n.status, n.text).toBe(200);
}

describe("the page carries the price it shows", () => {
  it("each plan's option names the price id stated beside it; a page of one plan names it on the box", async () => {
    const s = await site();
    keyAll(s.stripe);
    const html = await page(s.deps);
    expect(html).toContain('id="plan-yearly" value="yearly" data-price="price_Y1"');
    expect(html).toContain('id="plan-monthly" value="monthly" data-price="price_M1"');
    expect(html).toContain('id="plan-personal" value="personal" data-price="price_P1"');
    const t = await site(BILLING);
    expect(await page(t.deps)).toContain('<div class="checkout" id="checkout" data-plan="monthly" data-price="price_FAKE"></div>');
  });

  it("the prices-unknown page loads no Stripe script", async () => {
    const s = await site();
    s.stripe.down = true;
    const html = await page(s.deps);
    expect(html).toContain(PRICES_UNKNOWN);
    expect(html).not.toContain(STRIPE_JS_URL);
  });
});

describe("a checkout names the plan and the price the page showed", () => {
  it("an empty body, a plan alone or a malformed price is refused 400; the price shown is charged and recorded with the checkout", async () => {
    const s = await site();
    keyAll(s.stripe);
    for (const body of [undefined, '{"plan":"monthly"}', '{"plan":"monthly","price":"prod_X"}', '{"price":"price_M1"}', '{"plan":"monthly","price":"price_M1","x":1}']) {
      const r = await checkout(s.deps, s.sa.headers, body);
      expect([r.status, r.json.error], String(body)).toEqual([400, "bad_request"]);
    }
    expect(sessions(s.stripe)).toEqual([]);
    const r = await checkout(s.deps, s.sa.headers, checkoutBody("yearly", "price_Y1"));
    expect(r.status, r.text).toBe(200);
    expect(priceSent(s.stripe, 0)).toBe("price_Y1");
    expect(await s.deps.db.all("SELECT plan, price_id, price_amount, price_currency, price_interval FROM stripe_checkout")).toEqual([{ plan: "yearly", price_id: "price_Y1", price_amount: 7000, price_currency: "usd", price_interval: "year" }]);
  });

  it("a price that is no longer the one sold, or a plan not on sale, is refused 409 prices_changed and nothing is charged; the page then shows the new amount with one plain sentence", async () => {
    const s = await site();
    keyAll(s.stripe);
    expect(await page(s.deps)).toContain("$7 a month");
    s.stripe.keyPrice(KEYS.monthly, "price_M2", 900, "month");
    s.advance(PRICE_CACHE_MS + 1);
    const r = await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M1"));
    expect([r.status, r.json.error]).toEqual([409, "prices_changed"]);
    s.stripe.keyed.delete(KEYS.personal);
    s.advance(PRICE_CACHE_MS + 1);
    const gone = await checkout(s.deps, s.sa.headers, checkoutBody("personal", "price_P1"));
    expect([gone.status, gone.json.error]).toEqual([409, "prices_changed"]);
    expect(sessions(s.stripe)).toEqual([]);
    const again = await page(s.deps, "?changed=1");
    expect(again).toContain(PRICES_CHANGED);
    expect(again).toContain("$9 a month");
    expect(again).not.toContain("$7 a month");
    expect(await page(s.deps)).not.toContain(PRICES_CHANGED);
  });

  it("a price Stripe refuses at checkout reads the prices again and answers prices_changed: never a silent swap to another amount", async () => {
    const s = await site();
    keyAll(s.stripe);
    expect(await page(s.deps)).toContain("$7 a month");
    s.stripe.refusedPrices.add("price_M1");
    s.stripe.keyPrice(KEYS.monthly, "price_M2", 800, "month");
    const r = await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M1"));
    expect([r.status, r.json.error]).toEqual([409, "prices_changed"]);
    expect(sessions(s.stripe).map((_, n) => priceSent(s.stripe, n))).toEqual(["price_M1"]);
    expect(await page(s.deps)).toContain("$8 a month");
    // The new price, named, is charged.
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M2"))).status).toBe(200);
    expect(priceSent(s.stripe, 1)).toBe("price_M2");
  });

  it("a pending checkout is offered again only for the same price id", async () => {
    const s = await site();
    keyAll(s.stripe);
    const first = (await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M1"))).json.client_secret;
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M1"))).json.client_secret).toBe(first);
    s.stripe.keyPrice(KEYS.monthly, "price_M2", 900, "month");
    s.advance(PRICE_CACHE_MS + 1);
    const second = await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M2"));
    expect(second.status).toBe(200);
    expect(second.json.client_secret).not.toBe(first);
    expect(sessions(s.stripe).map((_, n) => priceSent(s.stripe, n))).toEqual(["price_M1", "price_M2"]);
  });
});

describe("what a subscriber pays", () => {
  it("is stored from the read-back (amount, currency, period, price, product) and shown on the Billing card's answer", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "yearly", "price_Y1", { id: "price_Y1", interval: "year", amount: 7000, lookupKey: KEYS.yearly, product: ESSENTIALS_PRODUCT });
    const row = (await rowOf(s.deps, s.a.workspaceId))!;
    expect([row.subscription_price_id, row.subscription_product_id, row.subscription_amount, row.subscription_currency, row.subscription_interval]).toEqual(["price_Y1", ESSENTIALS_PRODUCT, 7000, "usd", "year"]);
    const state = await send(s.deps, "GET", BILLING_PATHS.state, { headers: s.sa.headers });
    expect(state.json).toMatchObject({ state: "subscribed", plan: "Mythicshot Essentials", interval: "year", price: "$70 a year" });
    // A subscriber on an old price keeps seeing what it pays, after the key moved to a dearer price.
    s.stripe.keyPrice(KEYS.yearly, "price_Y2", 9000, "year");
    s.advance(PRICE_CACHE_MS + 1);
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_Y1", interval: "year", amount: 7000, lookupKey: null, product: ESSENTIALS_PRODUCT }, periodEnd: (T0 + 300 * DAY) / 1000 });
    expect((await notify(s.deps, eventOf("invoice.paid", { customer: "cus_A" }))).status).toBe(200);
    expect((await send(s.deps, "GET", BILLING_PATHS.state, { headers: s.sa.headers })).json.price).toBe("$70 a year");
    expect(await mismatches(s.deps)).toEqual([]);
  });

  it("a checkout whose charged price differs from the one the page showed is recorded, reaches the digest and fails the monitor's billing-prices check", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "yearly", "price_Y1", { id: "price_Y1", interval: "year", amount: 9000, lookupKey: KEYS.yearly, product: ESSENTIALS_PRODUCT });
    const rows = await mismatches(s.deps);
    expect(rows).toHaveLength(1);
    expect(rows[0].workspace_id).toBe(s.a.workspaceId);
    expect(JSON.parse(rows[0].detail)).toMatchObject({ kind: "checkout", amount: 9000, amount_was: 7000, currency: "usd", interval: "year" });
    const d = await digestLines(s.deps, Math.floor(T0 / DAY) * DAY);
    expect(d.prices).toHaveLength(1);
    expect(d.prices[0]).toMatchObject({ workspace: s.a.workspaceId, subscription: "sub_A", now: "$90 a year", was: "$70 a year", kind: "checkout" });
    const ctx = { deps: s.deps, now: T0 + 60_000, notes: new Notes([]), store: "disk", billing: true, mailOn: false, jobs: new Map(), monitorIntervalMs: null, cache: new Map() } as unknown as CheckContext;
    const report = await billingPricesCheck.run(ctx);
    expect(report.result).toBe("failed");
    expect(report.text).toContain(s.a.workspaceId);
    expect(report.text).toContain("sub_A");
    expect(report.text).not.toMatch(/@/);
    expect((await billingPricesCheck.run({ ...ctx, now: T0 + 2 * DAY } as CheckContext)).result).toBe("ok");
  });

  it("the sweep compares each live subscription with Stripe: a difference updates what is stored and is recorded once", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "yearly", "price_Y1", { id: "price_Y1", interval: "year", amount: 7000, lookupKey: KEYS.yearly, product: ESSENTIALS_PRODUCT });
    // At Stripe the subscription is now on another yearly price, of another amount, with no notice.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_YX", interval: "year", amount: 8400, lookupKey: null, product: ESSENTIALS_PRODUCT }, periodEnd: (T0 + 300 * DAY) / 1000 });
    s.advance(DAY);
    await billingSweep(s.deps, { removal: false });
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_amount).toBe(8400);
    expect(await mismatches(s.deps)).toHaveLength(1);
    expect(JSON.parse((await mismatches(s.deps))[0].detail)).toMatchObject({ kind: "changed", amount: 8400, amount_was: 7000 });
    s.advance(DAY);
    await billingSweep(s.deps, { removal: false });
    expect(await mismatches(s.deps)).toHaveLength(1);
  });
});

describe("the plan of a price the site does not know", () => {
  it("is decided by its product: Personal's product is Personal, Essentials' product Essentials of its period; a lookup key of the wrong period is not taken", async () => {
    const s = await site();
    keyAll(s.stripe);
    await page(s.deps);
    await subscribe(s, "monthly", "price_M1", { id: "price_M1", interval: "month", amount: 700, lookupKey: KEYS.monthly, product: ESSENTIALS_PRODUCT });
    const plan = async () => {
      const r = (await rowOf(s.deps, s.a.workspaceId))!;
      return r.subscription_plan_personal === 1 && r.subscription_plan === null ? "personal" : r.subscription_plan;
    };
    const says = async (price: Json) => {
      s.stripe.subscription("sub_A", "cus_A", "active", { price: price as never, periodEnd: (T0 + 300 * DAY) / 1000 });
      expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
      return plan();
    };
    expect(await says({ id: "price_OLD_P", interval: "year", amount: 3000, lookupKey: null, product: PERSONAL_PRODUCT })).toBe("personal");
    expect(await says({ id: "price_OLD_E", interval: "year", amount: 3000, lookupKey: null, product: ESSENTIALS_PRODUCT })).toBe("yearly");
    // The monthly key on a yearly price is no monthly price: its product decides (Personal).
    expect(await says({ id: "price_ODD", interval: "year", amount: 700, lookupKey: KEYS.monthly, product: PERSONAL_PRODUCT })).toBe("personal");
  });
});

describe("a failed price read", () => {
  it("always leaves one fixed line, said again only after the 30-second wait", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await site();
    keyAll(s.stripe);
    s.stripe.failing.add("/v1/prices");
    await page(s.deps);
    await page(s.deps);
    const lines = () => logged.mock.calls.map((c) => c.join(" "));
    expect(lines().filter((l) => l === PRICE_READ_FAILED)).toHaveLength(1);
    s.advance(PRICE_RETRY_MS + 1);
    await page(s.deps);
    expect(lines().filter((l) => l === PRICE_READ_FAILED)).toHaveLength(2);
    // A key that may not read prices: its own line.
    clearPriceCache();
    const t = await site(BILLING);
    t.stripe.price = "forbidden";
    expect(await page(t.deps)).toContain(PRICES_UNKNOWN);
    expect(lines()).toContain(PRICE_READ_FORBIDDEN);
    for (const l of [PRICE_READ_FAILED, PRICE_READ_FORBIDDEN]) expect(l).not.toMatch(/rk_|price_[A-Z]/);
  });

  it("a read that hangs poisons nothing: it ends within the read's time, another request meanwhile answers at once without asking Stripe, and the next read after it reads again", async () => {
    const s = await site();
    keyAll(s.stripe);
    let first = true;
    s.stripe.hook = async (call) => {
      if (call.path === "/v1/prices" && first) {
        first = false;
        await new Promise(() => {});
      }
    };
    const started = Date.now();
    const stuck = page(s.deps);
    // One read per instance at a time, never shared: this one answers without the prices, at once.
    const other = await page(s.deps);
    expect(other).toContain(PRICES_UNKNOWN);
    expect(Date.now() - started).toBeLessThan(2500);
    expect(await stuck).toContain(PRICES_UNKNOWN);
    expect(Date.now() - started).toBeLessThan(10_000);
    // The hung read gave up (its no answer kept the usual 30 seconds); then Stripe is asked again.
    s.advance(PRICE_RETRY_MS + 1);
    expect(await page(s.deps)).toContain("$7 a month");
    expect(s.stripe.to("/v1/prices")).toHaveLength(2);
  }, 20_000);

  it("prices the pages cannot state are not sold: a quantity transform, a zero amount, other currencies", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    for (const more of [{ transform_quantity: { divide_by: 10, round: "up" } }, { unit_amount: 0 }, { currency_options: { usd: { unit_amount: 700 }, eur: { unit_amount: 650 } } }]) {
      clearPriceCache();
      const s = await site();
      s.stripe.keyPrice(KEYS.monthly, "price_M1", 700, "month");
      s.stripe.keyPrice(KEYS.yearly, "price_Y1", 7000, "year", more);
      const html = await page(s.deps);
      expect(html, JSON.stringify(more)).not.toContain('id="plan-yearly"');
      expect(logged.mock.calls.map((c) => c.join(" ")), JSON.stringify(more)).toContain(priceUnusable("yearly", false));
      expect(s.stripe.to("/v1/prices")[0].form).toContainEqual(["expand[]", "data.currency_options"]);
    }
  });
});

describe("the settings", () => {
  it("STRIPE_PLANS lists the plans sold; without it a site that names a price sells exactly the plans it names", async () => {
    const three = { STRIPE_API_KEY: "rk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE", STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE" };
    expect(billingFromSettings({ ...three, STRIPE_PLANS: " monthly, yearly " })).toEqual({ ok: true, billing: { ...BILLING_LOOKUP, plans: ["monthly", "yearly"] } });
    for (const bad of ["yearly", "monthly,annual", "monthly,monthly", ""]) {
      const r = billingFromSettings({ ...three, STRIPE_PLANS: bad });
      if (bad === "") expect(r.ok).toBe(true);
      else expect(r.ok, bad).toBe(false);
    }
    const named = billingFromSettings({ ...three, STRIPE_PRICE_ID_YEARLY: "price_FAKE_YEARLY", STRIPE_PLANS: "monthly" });
    expect(named.ok).toBe(false);
    // A site that names its monthly price, without STRIPE_PLANS: no lookup at all, the monthly price alone.
    const s = await site(BILLING);
    keyAll(s.stripe);
    const html = await page(s.deps);
    expect(html).not.toContain('id="plan-choice"');
    expect(s.stripe.to("/v1/prices")).toEqual([]);
    // With STRIPE_PLANS it looks up the plans it does not name.
    clearPriceCache();
    const t = await site({ ...BILLING, plans: ["monthly", "yearly"] });
    keyAll(t.stripe);
    expect(await page(t.deps)).toContain('data-price="price_Y1"');
    expect(t.stripe.to("/v1/prices")[0].form!.filter(([k]) => k === "lookup_keys[]").map(([, v]) => v)).toEqual([KEYS.yearly]);
    void BILLING_ALL;
  });
});

describe("amounts", () => {
  it("are written with Stripe's own decimals for the currency", () => {
    const words = (amount: number, currency: string) => priceWordsOf({ amount, currency, interval: "month" }).replace(/ /g, " ");
    expect([stripeDecimals("usd"), stripeDecimals("jpy"), stripeDecimals("kwd"), stripeDecimals("huf"), stripeDecimals("isk")]).toEqual([2, 0, 3, 2, 2]);
    expect(words(950, "usd")).toBe("$9.50 a month");
    expect(words(1200, "jpy")).toBe("¥1,200 a month");
    expect(words(12500, "kwd")).toMatch(/^KWD 12\.500 a month$/);
    expect(words(150000, "huf")).toMatch(/^HUF 1,500 a month$/);
    expect(words(150000, "isk")).toMatch(/^ISK 1,500 a month$/);
  });

  it("of ISK and UGX are given with two decimals and written in whole units; HUF and TWD keep two", () => {
    const words = (amount: number, currency: string) => priceWordsOf({ amount, currency, interval: "month" }).replace(/ /g, " ");
    expect([stripeDecimals("isk"), stripeDecimals("ugx"), stripeDecimals("huf"), stripeDecimals("twd")]).toEqual([2, 2, 2, 2]);
    expect(ZERO_DECIMAL_CURRENCIES).not.toContain("ugx");
    expect(words(500000, "ugx")).toMatch(/^UGX 5,000 a month$/);
    expect(words(500000, "isk")).toMatch(/^ISK 5,000 a month$/);
    expect(words(500, "ugx")).toMatch(/^UGX 5 a month$/);
    expect(words(150050, "huf")).toMatch(/^HUF 1,500.50 a month$/);
    expect(words(29950, "twd")).toBe("NT$299.50 a month");
  });
});

describe("what does not vary by instance", () => {
  it("the admin summary and the dashboard's billing script ask for the prices; the script never waits for Stripe with nothing kept", async () => {
    const s = await site();
    keyAll(s.stripe);
    const summary = await send(s.deps, "GET", "/api/v1/admin/summary", { headers: (await sessionOf(s.deps, s.admin.userId)).headers });
    expect(summary.json.billing_price).toBe("ok");
    clearPriceCache();
    s.stripe.hook = async () => {
      await new Promise((r) => setTimeout(r, 50));
    };
    const js = await send(s.deps, "GET", "/dash/billing.js");
    expect(js.status).toBe(200);
    expect(js.text).toContain("Subscribe to keep everything.");
    // The read it started in the background fills what is kept: the next script names the amounts.
    await new Promise((r) => setTimeout(r, 200));
    expect((await send(s.deps, "GET", "/dash/billing.js")).text).toContain("$7 a month");
    void CS;
  });
});
