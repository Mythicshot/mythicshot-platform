// Prices found by their lookup key in Stripe, on both targets: billing is on with the two keys and
// the signing secret alone; the site asks Stripe for the prices of the three fixed lookup keys in
// one call, keeps the answer in memory for a short time, and reads it again when it runs out or a
// checkout's price is refused; a STRIPE_PRICE_ID* setting wins for its plan; a plan's identity no
// longer hangs on an amount (the price, then its lookup key, then the plan stored); the pages state
// the amounts Stripe gives, never a constant; and nothing at the start asks Stripe.
// Stripe is the fake of test/fake-stripe.ts: no test reaches any network.
/// <reference types="vite/client" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS, priceSummaryOf } from "../src/billing.ts";
import { PRICE_CACHE_MS, PRICE_MONTHLY_NOT_FOUND, PRICE_RETRY_MS, pricesOf } from "../src/billing-prices.ts";
import { BILLING_SETTINGS, LOOKUP_KEYS, billingFromSettings, offerOf, priceWordsOf, type BillingSettings } from "../src/billing-rules.ts";
import { PRICES_UNKNOWN, billingScript, subscribeHtml } from "../src/dash/billing.ts";
import type { Deps } from "../src/ports.ts";
import { warningMail } from "../src/removal-mail.ts";
import { send, type Json } from "./bundle.ts";
import { BILLING, BILLING_ALL, BILLING_LOOKUP, PERSONAL_PRICE, YEARLY_PRICE, checkoutBody, eventOf, notify, sessionOf, withBilling, type FakeStripe } from "./fake-stripe.ts";

const T0 = 1_800_000_000_000;
const KEYS = LOOKUP_KEYS;
const THREE = { STRIPE_API_KEY: "rk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE", STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE" };

afterEach(() => vi.restoreAllMocks());

/** A site with billing on with these settings (none of the prices named by default), a clock that moves when told, and A and B signed in. */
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

/** The three prices of the product, each with its lookup key, as the owner sets them up in Stripe. */
function keyAll(stripe: FakeStripe): void {
  stripe.keyPrice(KEYS.monthly, "price_M1", 700, "month");
  stripe.keyPrice(KEYS.yearly, "price_Y1", 7000, "year");
  stripe.keyPrice(KEYS.personal, "price_P1", 3600, "year");
}

function checkout(deps: Deps, headers: Record<string, string>, body?: string) {
  return send(deps, "POST", BILLING_PATHS.checkout, body === undefined ? { headers } : { headers: { ...headers, "content-type": "application/json" }, body });
}
const lookups = (stripe: FakeStripe) => stripe.to("/v1/prices");
const asked = (stripe: FakeStripe, n = 0) => lookups(stripe)[n].form!.filter(([k]) => k === "lookup_keys[]").map(([, v]) => v);
const priceSent = (stripe: FakeStripe, n: number) => Object.fromEntries(stripe.to("/v1/checkout/sessions")[n].form!)["line_items[0][price]"];
const rowOf = (deps: Deps, id: string) => deps.db.first<Json>("SELECT * FROM workspace WHERE id = ?", [id]);
const page = async (deps: Deps) => (await send(deps, "GET", "/billing/subscribe")).text;

/** Chooses a plan and pays: Stripe's completed notice for a live subscription of this price object. */
async function subscribe(s: Site, plan: "monthly" | "yearly" | "personal", ids: { customer: string; subscription: string }, price: { id: string; interval: "month" | "year"; amount: number; lookupKey: string | null }) {
  // The price the page shows for the plan (the browser sends it with the plan).
  const shown = new RegExp(`id="plan-${plan}" value="${plan}" data-price="(price_[A-Za-z0-9_]+)"`).exec(await page(s.deps))![1];
  const r = await checkout(s.deps, s.sa.headers, checkoutBody(plan, shown));
  expect(r.status, r.text).toBe(200);
  const cs = (await rowOf(s.deps, s.a.workspaceId))!.checkout_session_id as string;
  s.stripe.subscription(ids.subscription, ids.customer, "active", { price });
  const n = await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: s.a.workspaceId, customer: ids.customer, subscription: ids.subscription, payment_status: "paid" }));
  expect(n.status, n.text).toBe(200);
}
const planOf = async (s: Site) => {
  const r = (await rowOf(s.deps, s.a.workspaceId))!;
  return r.subscription_plan_personal === 1 && r.subscription_plan === null ? "personal" : r.subscription_plan;
};
const updated = (s: Site, sub: string, cus: string) => notify(s.deps, eventOf("customer.subscription.updated", { id: sub, customer: cus }));

describe("the settings", () => {
  it("billing is on with the two keys and the signing secret alone; a price setting is an optional override", () => {
    expect([...BILLING_SETTINGS]).toEqual(["STRIPE_API_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PUBLISHABLE_KEY"]);
    expect(billingFromSettings(THREE)).toEqual({ ok: true, billing: BILLING_LOOKUP });
    expect(billingFromSettings({ ...THREE, STRIPE_PRICE_ID: "price_FAKE" })).toEqual({ ok: true, billing: BILLING });
    // A price setting alone is not billing, and a missing key is named.
    const alone = billingFromSettings({ STRIPE_PRICE_ID: "price_FAKE" });
    expect(alone.ok).toBe(false);
    expect(!alone.ok && alone.problem).toMatch(/STRIPE_API_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PUBLISHABLE_KEY are missing/);
    const some = billingFromSettings({ ...THREE, STRIPE_WEBHOOK_SECRET: "" });
    expect(!some.ok && some.problem).toMatch(/STRIPE_WEBHOOK_SECRET is missing\. Set all three Stripe settings/);
    expect(KEYS).toEqual({ monthly: "mythicshot_essentials_monthly", yearly: "mythicshot_essentials_yearly", personal: "mythicshot_personal_yearly" });
  });

  it("an amount is written from what Stripe gives, never a constant", () => {
    expect(priceWordsOf({ amount: 700, currency: "usd", interval: "month" })).toBe("$7 a month");
    expect(priceWordsOf({ amount: 7000, currency: "usd", interval: "year" })).toBe("$70 a year");
    expect(priceWordsOf({ amount: 950, currency: "usd", interval: "month" })).toBe("$9.50 a month");
    expect(priceWordsOf({ amount: 900, currency: "eur", interval: "month" })).toBe("€9 a month");
    expect(priceWordsOf({ amount: 1200, currency: "jpy", interval: "year" })).toBe("¥1,200 a year");
  });
});

describe("prices found by lookup key", () => {
  it("one call asks for the three keys, active only; the pages state Stripe's amounts and the checkout charges the price found", async () => {
    const s = await site();
    keyAll(s.stripe);
    const html = await page(s.deps);
    expect(lookups(s.stripe)).toHaveLength(1);
    expect(asked(s.stripe)).toEqual([KEYS.monthly, KEYS.yearly, KEYS.personal]);
    expect(lookups(s.stripe)[0].form).toContainEqual(["active", "true"]);
    for (const words of ["$7 a month", "$70 a year", "$36 a year", "2 months free"]) expect(html).toContain(words);
    expect(html).toContain('id="plan-personal"');
    expect(subscribeHtml(offerOf(await pricesOf(s.deps)))).toContain("$36 a year");
    for (const [plan, id] of [["yearly", "price_Y1"], ["personal", "price_P1"], ["monthly", "price_M1"]] as const) {
      const r = await checkout(s.deps, s.sb.headers, checkoutBody(plan, id));
      expect(r.status, r.text).toBe(200);
      expect(priceSent(s.stripe, s.stripe.to("/v1/checkout/sessions").length - 1)).toBe(id);
    }
    // Still one call: the answer is kept.
    expect(lookups(s.stripe)).toHaveLength(1);
    // The billing script's trial sentence names Stripe's amounts too.
    const js = (await send(s.deps, "GET", "/dash/billing.js")).text;
    expect(js).toBe(billingScript(offerOf(await pricesOf(s.deps))));
    expect(js).toContain("Mythicshot Personal for $36 a year (1 GB) or Mythicshot Essentials for $7 a month or $70 a year (5 GB)");
  });

  it("a plan whose key has no active price is not offered, and its choice is refused", async () => {
    const s = await site();
    s.stripe.keyPrice(KEYS.monthly, "price_M1", 700, "month");
    s.stripe.keyPrice(KEYS.yearly, "price_Y1", 7000, "year", { active: false });
    const html = await page(s.deps);
    expect(html).toContain("$7 a month, plus tax where it applies.");
    expect(html).not.toContain('id="plan-choice"');
    // The yearly plan is not on sale: its choice is refused, never charged as monthly; the monthly price shown is.
    const y = await checkout(s.deps, s.sa.headers, checkoutBody("yearly", "price_Y1"));
    expect([y.status, y.json.error]).toEqual([409, "prices_changed"]);
    const r = await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M1"));
    expect(r.status, r.text).toBe(200);
    expect(priceSent(s.stripe, 0)).toBe("price_M1");
    expect(priceSummaryOf(s.deps.config)).toBe("ok");
  });

  it("without the monthly price nothing is sold: the page says so plainly, the checkout refuses before any checkout is made, and the log and the admin say why", async () => {
    const s = await site();
    s.stripe.keyPrice(KEYS.yearly, "price_Y1", 7000, "year");
    s.stripe.keyPrice(KEYS.personal, "price_P1", 3600, "year");
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const html = await page(s.deps);
    expect(html).toContain(PRICES_UNKNOWN);
    expect(html).not.toContain('id="checkout"');
    expect(html).not.toMatch(/\$\d/);
    const r = await checkout(s.deps, s.sa.headers, checkoutBody("yearly", "price_Y1"));
    expect([r.status, r.json.error]).toEqual([503, "prices_unknown"]);
    expect(s.stripe.to("/v1/checkout/sessions")).toEqual([]);
    expect(logged.mock.calls.map((c) => c.join(" "))).toContain(PRICE_MONTHLY_NOT_FOUND);
    expect(PRICE_MONTHLY_NOT_FOUND).toContain(KEYS.monthly);
    expect(priceSummaryOf(s.deps.config)).toBe("missing");
    const summary = await send(s.deps, "GET", "/api/v1/admin/summary", { headers: (await sessionOf(s.deps, s.admin.userId)).headers });
    expect(summary.json.billing_price).toBe("missing");
  });

  it("the answer is kept for a short time, then read again: a price change in Stripe (the key moved to a new price) shows with no restart", async () => {
    const s = await site();
    keyAll(s.stripe);
    expect(await page(s.deps)).toContain("$7 a month");
    s.advance(PRICE_CACHE_MS - 1000);
    // The owner makes a new monthly price at 9.00 and moves the key to it.
    s.stripe.keyPrice(KEYS.monthly, "price_M2", 900, "month");
    expect(await page(s.deps)).toContain("$7 a month");
    expect(lookups(s.stripe)).toHaveLength(1);
    s.advance(2000);
    const html = await page(s.deps);
    expect(html).toContain("$9 a month");
    expect(html).not.toContain("$7 a month");
    expect(lookups(s.stripe)).toHaveLength(2);
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M2"))).status).toBe(200);
    expect(priceSent(s.stripe, 0)).toBe("price_M2");
    // Yearly is no longer two months free of the new monthly price: the note is left out.
    expect(html).not.toContain("months free");
  });

  it("a checkout whose price Stripe refuses reads the prices again: the new price is never charged in place of the one shown (prices_changed), the page shows it", async () => {
    const s = await site();
    keyAll(s.stripe);
    expect(await page(s.deps)).toContain("$7 a month");
    // Within the time the answer is kept, the old price is archived and the key moved.
    s.stripe.refusedPrices.add("price_M1");
    s.stripe.keyPrice(KEYS.monthly, "price_M2", 800, "month");
    const r = await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M1"));
    expect([r.status, r.json.error]).toEqual([409, "prices_changed"]);
    expect(s.stripe.to("/v1/checkout/sessions").map((_, n) => priceSent(s.stripe, n))).toEqual(["price_M1"]);
    expect(lookups(s.stripe)).toHaveLength(2);
    expect(await page(s.deps)).toContain("$8 a month");
    // Refused again after a fresh read that finds the same price (the key not moved yet): the plain refusal, never a loop.
    s.stripe.refusedPrices.add("price_M2");
    s.advance(PRICE_RETRY_MS + 1);
    const again = await checkout(s.deps, s.sb.headers, checkoutBody("monthly", "price_M2"));
    expect([again.status, again.json.error]).toEqual([503, "prices_unknown"]);
    expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(2);
  });

  it("a STRIPE_PRICE_ID* setting wins for its plan: that price is charged and no lookup is made for it", async () => {
    // STRIPE_PLANS lists the three: the plans not named are looked up by their keys.
    const s = await site({ ...BILLING, plans: ["monthly", "yearly", "personal"] });
    keyAll(s.stripe);
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_FAKE"))).status).toBe(200);
    expect(priceSent(s.stripe, 0)).toBe("price_FAKE");
    expect(asked(s.stripe)).toEqual([KEYS.yearly, KEYS.personal]);
    // The page states the override's own amount, read from Stripe by its id.
    expect(await page(s.deps)).toContain("$7 a month");
    expect(s.stripe.to("/v1/prices/price_FAKE")).toHaveLength(1);
    // Every price named: no lookup at all, and each override charged.
    const t = await site(BILLING_ALL);
    keyAll(t.stripe);
    for (const [plan, id] of [["yearly", YEARLY_PRICE], ["personal", PERSONAL_PRICE], ["monthly", "price_FAKE"]] as const) {
      expect((await checkout(t.deps, t.sb.headers, checkoutBody(plan, id))).status).toBe(200);
      expect(priceSent(t.stripe, t.stripe.to("/v1/checkout/sessions").length - 1)).toBe(id);
    }
    expect(await page(t.deps)).toContain("$36 a year");
    expect(lookups(t.stripe)).toEqual([]);
  });
});

describe("Stripe unreachable", () => {
  it("at page load: the page and the billing script say so plainly, nothing fails; once Stripe answers again the prices show", async () => {
    const s = await site();
    keyAll(s.stripe);
    s.stripe.down = true;
    const r = await send(s.deps, "GET", "/billing/subscribe");
    expect(r.status).toBe(200);
    expect(r.text).toContain(PRICES_UNKNOWN);
    expect(r.text).not.toContain('id="checkout"');
    const js = await send(s.deps, "GET", "/dash/billing.js");
    expect(js.status).toBe(200);
    expect(js.text).toBe(billingScript(null));
    expect(js.text).not.toMatch(/\$\d/);
    expect(priceSummaryOf(s.deps.config)).toBe("could_not_check");
    // The state answer needs no price.
    expect((await send(s.deps, "GET", BILLING_PATHS.state, { headers: s.sa.headers })).status).toBe(200);
    s.stripe.down = false;
    s.advance(PRICE_RETRY_MS + 1);
    expect(await page(s.deps)).toContain("$7 a month");
  });

  it("at checkout: a plain refusal, no checkout made; a site that names its prices still sells while Stripe's price list cannot be read", async () => {
    const s = await site();
    keyAll(s.stripe);
    s.stripe.failing.add("/v1/prices");
    const r = await checkout(s.deps, s.sa.headers, checkoutBody("monthly", "price_M1"));
    expect([r.status, r.json.error]).toEqual([503, "prices_unknown"]);
    expect(r.json.detail).toMatch(/could not be read from Stripe/);
    expect(s.stripe.to("/v1/checkout/sessions")).toEqual([]);
    // The page script shows the plain sentence for that refusal.
    expect(subscribeHtml(null)).toContain(PRICES_UNKNOWN);
    const t = await site(BILLING);
    t.stripe.failing.add("/v1/prices");
    expect((await checkout(t.deps, t.sa.headers, checkoutBody("monthly", "price_FAKE"))).status).toBe(200);
    expect(priceSent(t.stripe, 0)).toBe("price_FAKE");
  });

  it("the Worker serves with billing on and Stripe unreachable: the start asks Stripe nothing and fails nothing, the page says so plainly", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as {
      billingFromWorkerEnv(env: Record<string, unknown>): { ok: true; billing: BillingSettings | null } | { ok: false; problem: string };
      default: { fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Response | Promise<Response> };
    };
    expect(entry.billingFromWorkerEnv(THREE)).toEqual({ ok: true, billing: BILLING_LOOKUP });
    vi.spyOn(console, "error").mockImplementation(() => {});
    const fetched: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      fetched.push(String(input instanceof Request ? input.url : input));
      throw new TypeError("network down");
    });
    const env = { DB: {}, DRAFTS: {}, PUB: {}, PUBLIC_IMAGE_BASE: "", SITE_HOST: "tours.example.com", ...THREE };
    // A page that needs no price: served, and Stripe not asked.
    const health = await entry.default.fetch(new Request("https://tours.example.com/billing/return"), env, {});
    expect(health.status).toBe(200);
    expect(fetched).toEqual([]);
    const res = await entry.default.fetch(new Request("https://tours.example.com/billing/subscribe"), env, {});
    expect(res.status).toBe(200);
    expect(await res.text()).toContain(PRICES_UNKNOWN);
    expect(fetched.every((u) => u.startsWith("https://api.stripe.com/v1/prices?"))).toBe(true);
  });
});

describe("the plan of a subscription", () => {
  it("a subscriber on a replaced price keeps the plan through customer.subscription.updated: old prices carry no key, the stored plan wins", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "personal", { customer: "cus_A", subscription: "sub_A" }, { id: "price_P1", interval: "year", amount: 3600, lookupKey: KEYS.personal });
    expect(await planOf(s)).toBe("personal");
    // A new Personal price at 48.00; the key moves to it, so the old one has none.
    s.stripe.keyPrice(KEYS.personal, "price_P2", 4800, "year");
    s.advance(PRICE_CACHE_MS + 1);
    expect(await page(s.deps)).toContain("$48 a year");
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_P1", interval: "year", amount: 3600, lookupKey: null } });
    expect((await updated(s, "sub_A", "cus_A")).status).toBe(200);
    // A year on an unknown price would be yearly by its period alone: the stored Personal plan wins.
    expect(await planOf(s)).toBe("personal");
    // A new subscriber pays the new price, and is Personal by it.
    const r = await checkout(s.deps, s.sb.headers, checkoutBody("personal", "price_P2"));
    expect(r.status).toBe(200);
    expect(priceSent(s.stripe, 1)).toBe("price_P2");
  });

  it("the price found decides first, its lookup key next: a switch at Stripe to another plan's price follows it", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "monthly", { customer: "cus_A", subscription: "sub_A" }, { id: "price_M1", interval: "month", amount: 700, lookupKey: KEYS.monthly });
    expect(await planOf(s)).toBe("monthly");
    // Switched in Stripe to the yearly price: the price is the one the site found for yearly.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_Y1", interval: "year", amount: 7000, lookupKey: KEYS.yearly } });
    expect((await updated(s, "sub_A", "cus_A")).status).toBe(200);
    expect(await planOf(s)).toBe("yearly");
    // To a price the site has not seen (made after its last read) that carries the Personal key: Personal by the key, whatever its amount.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_P9", interval: "year", amount: 7000, lookupKey: KEYS.personal } });
    expect((await updated(s, "sub_A", "cus_A")).status).toBe(200);
    expect(await planOf(s)).toBe("personal");
    // An amount alone decides nothing: a yearly price of no key at Personal's old amount keeps the plan stored.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_X", interval: "year", amount: 3600, lookupKey: null } });
    expect((await updated(s, "sub_A", "cus_A")).status).toBe(200);
    expect(await planOf(s)).toBe("personal");
    // A month never keeps a yearly plan: the plan of its period.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_X2", interval: "month", amount: 1234, lookupKey: null } });
    expect((await updated(s, "sub_A", "cus_A")).status).toBe(200);
    expect(await planOf(s)).toBe("monthly");
  });

  it("the plan first written is the checkout's, from the price found for it, and one workspace's notice never writes another's", async () => {
    const s = await site();
    keyAll(s.stripe);
    await subscribe(s, "yearly", { customer: "cus_A", subscription: "sub_A" }, { id: "price_Y1", interval: "year", amount: 7000, lookupKey: KEYS.yearly });
    expect(await planOf(s)).toBe("yearly");
    expect((await rowOf(s.deps, s.b.workspaceId))!.subscription_plan).toBeNull();
  });
});

describe("the mails", () => {
  it("the warning mails name the prices Stripe gives, and with none known the line names no amount", () => {
    const w = { kind: "trial" as const, stage: 30 as const, removalAt: Date.UTC(2027, 3, 11), endedAt: null };
    const origin = "https://app.example.com";
    expect(warningMail("a@example.com", w, origin, { monthly: "$9 a month" }).text).toContain(`To keep them, subscribe for $9 a month: ${origin}/billing/subscribe`);
    expect(warningMail("a@example.com", w, origin, { monthly: "$9 a month", yearly: "$90 a year" }).text).toContain(`To keep them, subscribe for $9 a month or $90 a year: ${origin}/billing/subscribe`);
    const none = warningMail("a@example.com", w, origin, null).text;
    expect(none).toContain(`To keep them, subscribe: ${origin}/billing/subscribe`);
    expect(none).not.toMatch(/\$\d/);
  });
});
