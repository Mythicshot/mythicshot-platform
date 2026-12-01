// The yearly plan (0.1.76), on both targets: the optional STRIPE_PRICE_ID_YEARLY (an override of
// the price with the yearly lookup key, test/billing-lookup.test.ts), the yearly price read by its
// id for the pages, the checkout made with the plan the person chose (only one of the site's own
// prices, never one a request names), the plan stored from Stripe's read-back (in any order,
// twice, and for a subscription stored before the plan was), the state's `interval`, the warning
// mails' wording, and one workspace's plan never reaching another.
// Stripe is the fake of test/fake-stripe.ts: no test reaches any network.
/// <reference types="vite/client" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS, priceSummaryOf } from "../src/billing.ts";
import { PRICE_MISSING, PRICE_YEARLY_MISSING, clearPriceCache, priceUnusable, pricesOf } from "../src/billing-prices.ts";
import { PRICES_UNKNOWN } from "../src/dash/billing.ts";
import { LIMITS_BILLING } from "../src/rate.ts";
import { BILLING_COLUMNS_SQL, billingFromSettings, overrideOf, planOfPriceIn, plansChargeable, type BillingSettings } from "../src/billing-rules.ts";
import type { Deps } from "../src/ports.ts";
import { warningMail } from "../src/removal-mail.ts";
import { BILLING, BILLING_YEARLY, CS, OFFER_MONTHLY, OFFER_YEARLY, SECRET, YEARLY_PRICE, eventOf, notify, sessionOf, withBilling, type FakeStripe, checkoutBody } from "./fake-stripe.ts";
import { send, type Json } from "./bundle.ts";

const T0 = 1_800_000_000_000;
const FOUR = { STRIPE_API_KEY: "rk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE", STRIPE_PRICE_ID: "price_FAKE", STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE" };

afterEach(() => vi.restoreAllMocks());

/** A monthly price as Stripe answers it, the one the pages state. */
const RIGHT_MONTHLY = { id: "price_FAKE", object: "price", active: true, type: "recurring", billing_scheme: "per_unit", currency: "usd", unit_amount: 700, recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } };

/** A site with billing on (the yearly price sold unless `yearly` is false), a still clock, and A and B signed in. */
async function site(opts: { yearly?: boolean } = {}) {
  const ctx = await makeDeps({});
  let now = T0;
  ctx.deps.now = () => now;
  const stripe = withBilling(ctx.deps, opts.yearly === false ? BILLING : BILLING_YEARLY);
  await seedAccount(ctx.deps, { username: "siteadmin", admin: true });
  const a = await seedAccount(ctx.deps, { username: "alpha" });
  const b = await seedAccount(ctx.deps, { username: "bravo" });
  const sa = await sessionOf(ctx.deps, a.userId);
  const sb = await sessionOf(ctx.deps, b.userId);
  return { ...ctx, stripe: stripe as FakeStripe, a, b, sa, sb, advance: (ms: number) => (now += ms) };
}

/** POST /api/v1/billing/checkout as this session, with this body (none when undefined). */
/** POST /api/v1/billing/checkout with this body, as the Subscribe page sends it (checkoutBody: the plan and the price the page showed), or none. */
function checkout(deps: Deps, headers: Record<string, string>, body?: string) {
  return send(deps, "POST", BILLING_PATHS.checkout, body === undefined ? { headers } : { headers: { ...headers, "content-type": "application/json" }, body });
}
const state = (deps: Deps, headers: Record<string, string>) => send(deps, "GET", BILLING_PATHS.state, { headers });
const rowOf = (deps: Deps, id: string) => deps.db.first<Json>("SELECT * FROM workspace WHERE id = ?", [id]);
const priceSent = (stripe: FakeStripe, n: number) => Object.fromEntries(stripe.to("/v1/checkout/sessions")[n].form!)["line_items[0][price]"];

/** Chooses a plan, then Stripe's completed notice for a live subscription of `price`. */
async function subscribeTo(s: Awaited<ReturnType<typeof site>>, side: "a" | "b", plan: "monthly" | "yearly", ids: { customer: string; subscription: string }, price: string) {
  const r = await checkout(s.deps, side === "a" ? s.sa.headers : s.sb.headers, checkoutBody(plan));
  expect(r.status, r.text).toBe(200);
  const ws = side === "a" ? s.a.workspaceId : s.b.workspaceId;
  const cs = (await rowOf(s.deps, ws))!.checkout_session_id as string;
  s.stripe.subscription(ids.subscription, ids.customer, "active", { price });
  const n = await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: ws, customer: ids.customer, subscription: ids.subscription, payment_status: "paid" }));
  expect(n.status, n.text).toBe(200);
  return cs;
}

describe("the setting", () => {
  it("is optional beside the three: absent, empty or spaces is the settings of before, key for key", () => {
    for (const absent of [{}, { STRIPE_PRICE_ID_YEARLY: undefined }, { STRIPE_PRICE_ID_YEARLY: "" }, { STRIPE_PRICE_ID_YEARLY: "  \n" }, { STRIPE_PRICE_ID_YEARLY: null }]) {
      const r = billingFromSettings({ ...FOUR, ...absent });
      expect(r).toEqual({ ok: true, billing: BILLING });
      if (r.ok) expect(Object.keys(r.billing!)).toEqual(["apiKey", "webhookSecret", "priceId", "publishableKey"]);
    }
    expect(billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_YEARLY: ` ${YEARLY_PRICE} ` })).toEqual({ ok: true, billing: BILLING_YEARLY });
    expect(overrideOf(BILLING, "yearly")).toBeUndefined();
    expect(overrideOf(BILLING_YEARLY, "yearly")).toBe(YEARLY_PRICE);
  });

  it("a value of the wrong shape, the monthly price again, or the yearly price without the three is a problem naming the setting and never a value", () => {
    for (const bad of ["prod_FAKE_123", "price_", "price_FAKE YEAR", "price_FAKE/../x", 42, true]) {
      const r = billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_YEARLY: bad });
      expect(r.ok, String(bad)).toBe(false);
      if (r.ok) continue;
      expect(r.problem).toBe("billing: STRIPE_PRICE_ID_YEARLY is not the id of a Stripe price, which starts with price_. Fix it, or remove it to use the price with the lookup key mythicshot_essentials_yearly.");
    }
    const same = billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_YEARLY: "price_FAKE" });
    expect(same).toEqual({ ok: false, problem: "billing: STRIPE_PRICE_ID_YEARLY names the same price as STRIPE_PRICE_ID. Set it to the id of the yearly price, or remove it to use the price with the lookup key mythicshot_essentials_yearly." });
    const alone = billingFromSettings({ STRIPE_PRICE_ID_YEARLY: YEARLY_PRICE });
    expect(alone.ok).toBe(false);
    if (!alone.ok) {
      expect(alone.problem).toContain("STRIPE_API_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PUBLISHABLE_KEY are missing");
      expect(alone.problem).not.toContain(YEARLY_PRICE);
    }
    // The monthly price is no longer a setting that must be there: without it, its lookup key finds it.
    const noMonthly = billingFromSettings({ ...FOUR, STRIPE_PRICE_ID: undefined, STRIPE_PRICE_ID_YEARLY: YEARLY_PRICE });
    expect(noMonthly).toEqual({ ok: true, billing: { apiKey: "rk_test_FAKE", webhookSecret: "whsec_FAKE", publishableKey: "pk_test_FAKE", priceIdYearly: YEARLY_PRICE } });
  });

  it("each plan's price is one of the site's own, and a price is a plan only when it is the site's price of it", async () => {
    const s = await site();
    const list = await pricesOf(s.deps);
    expect([list.prices.yearly?.id, list.prices.monthly?.id]).toEqual([YEARLY_PRICE, "price_FAKE"]);
    expect([planOfPriceIn(list, "price_FAKE"), planOfPriceIn(list, YEARLY_PRICE), planOfPriceIn(list, "price_OTHER")]).toEqual(["monthly", "yearly", null]);
    // Without the yearly price (no setting, and no price with its lookup key) the yearly plan is not sold, and its old price is no plan.
    const t = await site({ yearly: false });
    const without = await pricesOf(t.deps);
    expect(plansChargeable(without)).toEqual(["monthly"]);
    expect(planOfPriceIn(without, YEARLY_PRICE)).toBeNull();
  });

  it("the Worker takes it as a var beside the three, and refuses one of the wrong shape on every request, naming it and never a value", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as {
      billingFromWorkerEnv(env: Record<string, unknown>): { ok: true; billing: BillingSettings | null } | { ok: false; problem: string };
      default: { fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Response | Promise<Response> };
    };
    expect(entry.billingFromWorkerEnv({ ...FOUR, STRIPE_PRICE_ID_YEARLY: YEARLY_PRICE })).toEqual({ ok: true, billing: BILLING_YEARLY });
    expect(entry.billingFromWorkerEnv(FOUR)).toEqual({ ok: true, billing: BILLING });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const asked = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 500 }));
    const bindings = { DB: {}, DRAFTS: {}, PUB: {}, PUBLIC_IMAGE_BASE: "", SITE_HOST: "tours.example.com" };
    const res = await entry.default.fetch(new Request("https://tours.example.com/healthz"), { ...bindings, ...FOUR, STRIPE_PRICE_ID_YEARLY: "wrong_FAKE_value" }, {});
    expect([res.status, await res.text()]).toEqual([500, '{"error":"misconfigured"}']);
    const lines = logged.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(lines).toContain("STRIPE_PRICE_ID_YEARLY");
    for (const v of [...Object.values(FOUR), "wrong_FAKE_value"]) expect(lines).not.toContain(v);
    expect(asked).not.toHaveBeenCalled();
  });

  it("the Worker keeps serving when Stripe says the yearly price does not exist: its line once, and the Subscribe page sells the monthly price only", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { default: { fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Response | Promise<Response> } };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const asked: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      asked.push(url);
      if (url.startsWith("https://api.stripe.com/v1/prices?")) return new Response('{"object":"list","data":[],"has_more":false}', { status: 200 });
      return url.includes("/v1/prices/price_FAKE?")
        ? new Response(JSON.stringify(RIGHT_MONTHLY), { status: 200 })
        : new Response('{"error":{"code":"resource_missing","type":"invalid_request_error"}}', { status: 404 });
    });
    const env = { DB: {}, DRAFTS: {}, PUB: {}, PUBLIC_IMAGE_BASE: "", SITE_HOST: "tours.example.com", ...FOUR, STRIPE_PRICE_ID_YEARLY: "price_GONE_YEARLY" };
    for (let i = 0; i < 2; i++) {
      const res = await entry.default.fetch(new Request("https://tours.example.com/billing/subscribe"), env, {});
      expect(res.status).toBe(200);
      const page = await res.text();
      expect(page).toContain("$7 a month, plus tax where it applies.");
      expect(page).not.toContain('id="plan-choice"');
    }
    // Read once and kept: each named price by its id (nothing looked up by key on a site that names its prices); the line said once.
    expect(asked.map((u) => u.split("?")[0]).sort()).toEqual(["https://api.stripe.com/v1/prices/price_FAKE", "https://api.stripe.com/v1/prices/price_GONE_YEARLY"]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.filter((l) => l === PRICE_YEARLY_MISSING)).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("price_GONE_YEARLY");
  });

  it("the Worker states the amount Stripe gives for the monthly price, whatever it is, and nothing answers misconfigured", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { default: { fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Response | Promise<Response> } };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      if (url.startsWith("https://api.stripe.com/v1/prices?")) return new Response('{"object":"list","data":[],"has_more":false}', { status: 200 });
      return new Response(JSON.stringify({ ...RIGHT_MONTHLY, id: "price_OTHER_AMOUNT", unit_amount: 900 }), { status: 200 });
    });
    const env = { DB: {}, DRAFTS: {}, PUB: {}, PUBLIC_IMAGE_BASE: "", SITE_HOST: "tours.example.com", ...FOUR, STRIPE_PRICE_ID: "price_OTHER_AMOUNT" };
    for (const path of ["/billing/subscribe", "/dash/billing.js", "/billing/return"]) {
      const res = await entry.default.fetch(new Request(`https://tours.example.com${path}`), env, {});
      expect(res.status, path).toBe(200);
      const text = await res.text();
      expect(text, path).not.toContain("misconfigured");
      if (path !== "/billing/return") expect(text, path).toContain("$9 a month");
    }
    expect(logged.mock.calls.map((c) => c.join(" ")).join("\n")).not.toMatch(/price_OTHER_AMOUNT|900/);
  });
});

describe("the prices the settings name", () => {
  it("are read by their ids when a page first needs them, never at the start, and kept; the pages state Stripe's amounts", async () => {
    const s = await site();
    expect(s.stripe.calls).toEqual([]);
    const page = (await send(s.deps, "GET", "/billing/subscribe")).text;
    expect(page).toContain("$7 a month or $70 a year, plus tax where it applies.");
    // The site names its prices and has no STRIPE_PLANS: exactly those are read, nothing is looked up by key.
    expect(s.stripe.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual(["GET /v1/prices/price_FAKE", `GET /v1/prices/${YEARLY_PRICE}`].sort());
    const calls = s.stripe.calls.length;
    await send(s.deps, "GET", "/billing/subscribe");
    await send(s.deps, "GET", "/dash/billing.js");
    expect(s.stripe.calls.length).toBe(calls);
    expect(priceSummaryOf({ billing: BILLING_YEARLY })).toBe("ok");
  });

  it("a price the pages cannot state is not sold, with a fixed line naming the setting and no value; an amount or a currency of its own is stated as Stripe gives it", async () => {
    const kinds: Record<string, Record<string, unknown>> = {
      "no amount": { unit_amount: null },
      inactive: { active: false },
      "not recurring": { type: "one_time", recurring: null },
      interval: { recurring: { interval: "week", interval_count: 1, usage_type: "licensed" } },
      count: { recurring: { interval: "month", interval_count: 3, usage_type: "licensed" } },
      metered: { recurring: { interval: "month", interval_count: 1, usage_type: "metered" } },
      tiered: { billing_scheme: "tiered" },
    };
    for (const [kind, w] of Object.entries(kinds)) {
      clearPriceCache();
      const logged = vi.spyOn(console, "error").mockImplementation(() => {});
      // The monthly price: nothing is sold.
      const s = await site();
      s.stripe.priceOverrides = new Map([["price_FAKE", w]]);
      expect((await send(s.deps, "GET", "/billing/subscribe")).text, kind).toContain(PRICES_UNKNOWN);
      expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).json.error, kind).toBe("prices_unknown");
      expect(s.stripe.to("/v1/checkout/sessions"), kind).toEqual([]);
      // The yearly price: the monthly one alone.
      // Another site of the same settings in this one process: its prices kept in memory are not this one's.
      clearPriceCache();
      const yearlyKind = kind === "interval" || kind === "count" || kind === "metered" ? { recurring: { ...(w.recurring as object), interval: (w.recurring as Json).interval === "month" ? "year" : (w.recurring as Json).interval } } : w;
      const t = await site();
      t.stripe.priceOverrides = new Map([[YEARLY_PRICE, yearlyKind]]);
      const page = (await send(t.deps, "GET", "/billing/subscribe")).text;
      expect(page, kind).toContain("$7 a month, plus tax where it applies.");
      expect(page, kind).not.toContain('id="plan-choice"');
      const lines = logged.mock.calls.map((c) => c.join(" "));
      expect(lines, kind).toContain(priceUnusable("monthly", true));
      expect(lines, kind).toContain(priceUnusable("yearly", true));
      expect(lines.join("\n"), kind).not.toMatch(/price_FAKE|rk_|pk_/);
      vi.restoreAllMocks();
    }
    expect(priceUnusable("monthly", true)).toBe("billing: the price STRIPE_PRICE_ID names is not one the pages can state, so nothing is sold. Use an active recurring price of one amount per unit, billed one month at a time.");
    expect(priceUnusable("yearly", false)).toBe("billing: the price with the lookup key mythicshot_essentials_yearly is not one the pages can state, so the yearly price is not sold. Use an active recurring price of one amount per unit, billed one year at a time.");
    // Another amount, or another currency: stated as Stripe gives it, and sold.
    clearPriceCache();
    const u = await site();
    u.stripe.priceOverrides = new Map([["price_FAKE", { unit_amount: 900, currency: "eur" }], [YEARLY_PRICE, { unit_amount: 8400, currency: "eur" }]]);
    const page = (await send(u.deps, "GET", "/billing/subscribe")).text;
    expect(page).toContain("€9 a month or €84 a year, plus tax where it applies.");
    // Twelve months' worth: no note of months free.
    expect(page).not.toContain("months free");
    expect((await checkout(u.deps, u.sa.headers, checkoutBody("yearly"))).status).toBe(200);
  }, 120_000);

  it("a named price Stripe has not: the yearly one is not sold, with its line; the monthly one sells nothing, with its line; the start never stops", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await site();
    s.stripe.prices.set(YEARLY_PRICE, "missing");
    expect((await send(s.deps, "GET", "/billing/subscribe")).text).not.toContain('id="plan-choice"');
    clearPriceCache();
    const t = await site();
    t.stripe.prices.set("price_FAKE", "missing");
    expect((await send(t.deps, "GET", "/billing/subscribe")).text).toContain(PRICES_UNKNOWN);
    expect(priceSummaryOf({ billing: BILLING_YEARLY })).toBe("missing");
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines).toContain(PRICE_YEARLY_MISSING);
    expect(lines).toContain(PRICE_MISSING);
    for (const l of [PRICE_YEARLY_MISSING, PRICE_MISSING]) expect(l).not.toMatch(/price_[A-Za-z0-9]|rk_|pk_/);
  });
});

describe("a site whose price is not sold", () => {
  it("a monthly price the pages cannot state makes no checkout, for either plan; the state, the portal and the notices still work", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await site();
    await subscribeTo(s, "b", "yearly", { customer: "cus_B", subscription: "sub_B" }, YEARLY_PRICE);
    s.stripe.priceOverrides = new Map([["price_FAKE", { billing_scheme: "tiered", unit_amount: null }]]);
    s.advance(11 * 60_000);
    for (const body of [checkoutBody("monthly"), checkoutBody("yearly")]) {
      const r = await checkout(s.deps, s.sa.headers, body);
      expect([r.status, r.json.error], String(body)).toEqual([503, "prices_unknown"]);
    }
    expect(await s.deps.db.all("SELECT id FROM stripe_checkout WHERE workspace_id = ?", [s.a.workspaceId])).toEqual([]);
    // The subscriber's own state, its notices and Stripe's page work as before.
    expect((await state(s.deps, s.sb.headers)).json).toMatchObject({ state: "subscribed", interval: "year" });
    s.stripe.subscription("sub_B", "cus_B", "past_due", { price: YEARLY_PRICE });
    expect((await notify(s.deps, eventOf("invoice.payment_failed", { customer: "cus_B" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.b.workspaceId))!.subscription_status).toBe("past_due");
    expect((await send(s.deps, "POST", BILLING_PATHS.portal, { headers: s.sb.headers })).status).toBe(200);
    expect((await state(s.deps, s.sa.headers)).json.state).toBe("trial");
  });

  it("a yearly price Stripe has not sells the monthly one only, as without the setting; a yearly subscriber keeps its plan and title", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await site();
    await subscribeTo(s, "b", "yearly", { customer: "cus_B", subscription: "sub_B" }, YEARLY_PRICE);
    s.stripe.prices.set(YEARLY_PRICE, "missing");
    s.advance(11 * 60_000);
    // A yearly choice is refused (never charged as monthly); the monthly price shown is charged.
    const yearly = await checkout(s.deps, s.sa.headers, checkoutBody("yearly"));
    expect([yearly.status, yearly.json.error]).toEqual([409, "prices_changed"]);
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly"))).status).toBe(200);
    expect(priceSent(s.stripe, s.stripe.to("/v1/checkout/sessions").length - 1)).toBe("price_FAKE");
    expect(Object.keys((await state(s.deps, s.sa.headers)).json)).not.toContain("interval");
    // The yearly subscriber's next notice keeps yearly, and its answer its year.
    expect((await notify(s.deps, eventOf("invoice.paid", { customer: "cus_B" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.b.workspaceId))!.subscription_plan).toBe("yearly");
    expect((await state(s.deps, s.sb.headers)).json.interval).toBe("year");
    // The Subscribe page and scripts are the ones without the setting.
    expect((await send(s.deps, "GET", "/billing/subscribe")).text).not.toContain('id="plan-choice"');
  });
});

describe("the checkout of the chosen plan", () => {
  it("is made with the yearly price for yearly and the monthly one for monthly or no body, the plan recorded with the checkout", async () => {
    const s = await site();
    const y = await checkout(s.deps, s.sa.headers, checkoutBody("yearly"));
    expect([y.status, y.json]).toEqual([200, { client_secret: SECRET(1), publishable_key: "pk_test_FAKE" }]);
    expect(priceSent(s.stripe, 0)).toBe(YEARLY_PRICE);
    // Every other parameter is the one of before.
    expect(Object.keys(Object.fromEntries(s.stripe.to("/v1/checkout/sessions")[0].form!)).sort()).toEqual(["client_reference_id", "customer_email", "expires_at", "line_items[0][price]", "line_items[0][quantity]", "managed_payments[enabled]", "mode", "return_url", "ui_mode"]);
    expect(await s.deps.db.all("SELECT id, workspace_id, plan FROM stripe_checkout")).toEqual([{ id: CS(1), workspace_id: s.a.workspaceId, plan: "yearly" }]);
    const m = await checkout(s.deps, s.sb.headers, checkoutBody("monthly"));
    expect(m.status).toBe(200);
    expect(priceSent(s.stripe, 1)).toBe("price_FAKE");
    // No body: the monthly price, as every request of before.
    const c = await seedAccount(s.deps, { username: "charlie" });
    const none = await checkout(s.deps, (await sessionOf(s.deps, c.userId)).headers, checkoutBody("monthly"));
    expect(none.status).toBe(200);
    expect(priceSent(s.stripe, 2)).toBe("price_FAKE");
    expect(await s.deps.db.all("SELECT plan FROM stripe_checkout ORDER BY created_at, id")).toHaveLength(3);
    expect((await s.deps.db.first<Json>("SELECT plan FROM stripe_checkout WHERE workspace_id = ?", [c.workspaceId]))!.plan).toBe("monthly");
  });

  it("refuses any other body with 400 before a checkout is made: a price id, another key, another word, not JSON, too large", async () => {
    const s = await site();
    // A price that is not the plan's own: 409 prices_changed, and nothing made either.
    const other = await checkout(s.deps, s.sa.headers, '{"plan":"yearly","price":"price_OTHER"}');
    expect([other.status, other.json.error]).toEqual([409, "prices_changed"]);
    for (const body of [`{"plan":"${YEARLY_PRICE}"}`, '{"price":"price_FAKE"}', '{"plan":"yearly","price":"prod_OTHER"}', '{"plan":"annual"}', '{"plan":["yearly"]}', '{"plan":null}', '["yearly"]', '"yearly"', "yearly", "{", `{"plan":"yearly","x":"${"a".repeat(300)}"}`]) {
      const r = await checkout(s.deps, s.sa.headers, body);
      expect([r.status, r.json.error], body).toEqual([400, "bad_request"]);
    }
    // Stripe is asked for the prices only (to know the plans on sale), never for a checkout.
    expect(s.stripe.calls.every((c) => c.method === "GET" && c.path.startsWith("/v1/prices"))).toBe(true);
    expect(s.stripe.to("/v1/checkout/sessions")).toEqual([]);
    expect(await s.deps.db.all("SELECT * FROM stripe_checkout")).toEqual([]);
    expect((await rowOf(s.deps, s.a.workspaceId))!.checkout_session_id).toBeNull();
  });

  it("without the yearly price a yearly choice is refused, never charged as monthly; the monthly price shown is recorded as before with no plan", async () => {
    const s = await site({ yearly: false });
    for (const [body, want] of [[checkoutBody("yearly"), 409], [`{"plan":"${YEARLY_PRICE}"}`, 400], ["not json", 400], [checkoutBody("monthly"), 200]] as const) {
      const r = await checkout(s.deps, s.sa.headers, body);
      expect(r.status, body).toBe(want);
    }
    for (let i = 0; i < s.stripe.to("/v1/checkout/sessions").length; i++) expect(priceSent(s.stripe, i)).toBe("price_FAKE");
    expect(await s.deps.db.all("SELECT plan FROM stripe_checkout")).toEqual([{ plan: null }]);
  });

  it("a pending checkout is offered again only for its own plan: another plan closes it at Stripe first and makes a new one", async () => {
    const s = await site();
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).json.client_secret).toBe(SECRET(1));
    // The same plan again: the same checkout, Stripe only asked whether it is still open.
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).json.client_secret).toBe(SECRET(1));
    expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(1);
    // Monthly: the yearly one is expired at Stripe, then the monthly one made and stored in its place.
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly"))).json.client_secret).toBe(SECRET(2));
    expect(s.stripe.to(`/v1/checkout/sessions/${CS(1)}/expire`)).toHaveLength(1);
    expect(s.stripe.sessions.get(CS(1))!.status).toBe("expired");
    expect(priceSent(s.stripe, 1)).toBe("price_FAKE");
    expect((await rowOf(s.deps, s.a.workspaceId))!.checkout_session_id).toBe(CS(2));
    // No body is the monthly plan: that one again.
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly"))).json.client_secret).toBe(SECRET(2));
    // And back to yearly.
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).json.client_secret).toBe(SECRET(3));
    expect(priceSent(s.stripe, 2)).toBe(YEARLY_PRICE);
    expect(await s.deps.db.all("SELECT id, plan FROM stripe_checkout ORDER BY created_at, id")).toEqual(
      [{ id: CS(1), plan: "yearly" }, { id: CS(2), plan: "monthly" }, { id: CS(3), plan: "yearly" }].sort((x, y) => (x.id < y.id ? -1 : 1)),
    );
    // A checkout of another plan that Stripe says was paid meanwhile is linked, never replaced.
    s.stripe.complete(CS(3), "cus_A", "sub_A");
    s.stripe.subscription("sub_A", "cus_A", "active", { price: YEARLY_PRICE });
    const paid = await checkout(s.deps, s.sa.headers, checkoutBody("monthly"));
    expect([paid.status, paid.json.error]).toEqual([409, "already_subscribed"]);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(3);
  });

  it("the hour's count is taken only by a request that makes a new checkout: the open one offered again is not counted, and the 21st new one is refused", async () => {
    const s = await site();
    const most = LIMITS_BILLING.checkout.most;
    expect(most).toBe(20);
    // The open checkout, asked for many more times than the count: never refused by it.
    for (let i = 0; i < most + 5; i++) expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).status).toBe(200);
    expect(LIMITS_BILLING.checkoutReuse.most).toBeGreaterThan(5 * most);
    expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(1);
    // Each switch of plan makes a new checkout and is counted: one made already, so 19 more, then refused.
    const plans = ["monthly", "yearly"] as const;
    for (let i = 0; i < most - 1; i++) expect((await checkout(s.deps, s.sa.headers, checkoutBody(plans[i % 2]))).status, String(i)).toBe(200);
    const over = await checkout(s.deps, s.sa.headers, checkoutBody("yearly"));
    expect([over.status, over.json.error]).toEqual([429, "rate_limited"]);
    expect(Number(over.headers.get("retry-after"))).toBeGreaterThan(0);
    expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(most);
    // Refused before Stripe is asked to close anything: the open checkout is still the stored one, and still offered.
    expect((await rowOf(s.deps, s.a.workspaceId))!.checkout_session_id).toBe(CS(most));
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly"))).status).toBe(200);
    // Another workspace's count is its own.
    expect((await checkout(s.deps, s.sb.headers, checkoutBody("yearly"))).status).toBe(200);
  });

  it("a checkout of before the plan was recorded counts as the monthly one", async () => {
    const s = await site();
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly"))).status).toBe(200);
    await s.deps.db.run("UPDATE stripe_checkout SET plan = NULL WHERE id = ?", [CS(1)]);
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly"))).json.client_secret).toBe(SECRET(1));
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).json.client_secret).toBe(SECRET(2));
  });
});

describe("the plan stored from Stripe", () => {
  it("a yearly subscription is stored yearly, the monthly one monthly, each workspace its own, and the state says each its own interval", async () => {
    const s = await site();
    await subscribeTo(s, "a", "yearly", { customer: "cus_A", subscription: "sub_A" }, YEARLY_PRICE);
    await subscribeTo(s, "b", "monthly", { customer: "cus_B", subscription: "sub_B" }, "price_FAKE");
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    expect((await rowOf(s.deps, s.b.workspaceId))!.subscription_plan).toBe("monthly");
    const ra = await state(s.deps, s.sa.headers);
    const rb = await state(s.deps, s.sb.headers);
    expect([ra.json.state, ra.json.plan, ra.json.interval]).toEqual(["subscribed", "Mythicshot Essentials", "year"]);
    expect([rb.json.state, rb.json.plan, rb.json.interval]).toEqual(["subscribed", "Mythicshot Essentials", "month"]);
    // Nothing of the other workspace's plan in either answer: the same keys, each its own value.
    expect(Object.keys(ra.json)).toEqual(Object.keys(rb.json));
    // A trial has no interval.
    const c = await seedAccount(s.deps, { username: "charlie" });
    expect((await state(s.deps, (await sessionOf(s.deps, c.userId)).headers)).json.interval).toBeNull();
  });

  it("notices out of order or twice end as Stripe says now: held before its checkout, then yearly; a repeat or a read-back without a price keeps it; a change of price follows it", async () => {
    const s = await site();
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).status).toBe(200);
    s.stripe.subscription("sub_A", "cus_A", "active", { price: YEARLY_PRICE });
    const early = eventOf("customer.subscription.created", { id: "sub_A", customer: "cus_A", created: T0 / 1000 });
    expect((await notify(s.deps, early)).status).toBe(500);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBeNull();
    const done = eventOf("checkout.session.completed", { id: CS(1), client_reference_id: s.a.workspaceId, customer: "cus_A", subscription: "sub_A", payment_status: "paid" });
    expect((await notify(s.deps, done)).status).toBe(200);
    expect((await notify(s.deps, early)).status).toBe(200);
    expect((await notify(s.deps, done)).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    // The price given as its id alone is read too.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: YEARLY_PRICE } });
    expect((await notify(s.deps, eventOf("invoice.paid", { customer: "cus_A" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    // An answer that names no price keeps the plan stored.
    s.stripe.subscription("sub_A", "cus_A", "active");
    expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    // Stripe says the monthly price now (changed in Stripe's own page): monthly, with no audit row for the plan alone.
    const audits = async () => (await s.deps.db.all<Json>("SELECT event FROM audit WHERE workspace_id = ? AND event = 'billing_changed'", [s.a.workspaceId])).length;
    const before = await audits();
    s.stripe.subscription("sub_A", "cus_A", "active", { price: "price_FAKE" });
    expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("monthly");
    expect((await state(s.deps, s.sa.headers)).json.interval).toBe("month");
    expect(await audits()).toBe(before);
    // A price the settings do not name: Stripe's own period of it says the plan.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: "price_SOMETHING_ELSE" });
    expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("monthly");
    // One the settings do not name, given as its id alone (no period to read): the plan stored is kept, never none.
    s.stripe.subscription("sub_A", "cus_A", "active", { price: { id: "price_SOMETHING_ELSE" } });
    expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("monthly");
  });

  it("the yearly setting removed while yearly subscribers exist: their plan stays yearly, their title their own, and nothing else of the site changes", async () => {
    const s = await site();
    await subscribeTo(s, "a", "yearly", { customer: "cus_A", subscription: "sub_A" }, YEARLY_PRICE);
    await subscribeTo(s, "b", "monthly", { customer: "cus_B", subscription: "sub_B" }, "price_FAKE");
    s.deps.config = { ...s.deps.config, billing: BILLING };
    for (const [sub, cus] of [["sub_A", "cus_A"], ["sub_B", "cus_B"]]) expect((await notify(s.deps, eventOf("invoice.paid", { subscription: sub, customer: cus }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    expect((await rowOf(s.deps, s.b.workspaceId))!.subscription_plan).toBe("monthly");
    // A's answer says its year, so its card keeps "..., $70 a year"; B's answer is the one of before, key for key.
    expect((await state(s.deps, s.sa.headers)).json.interval).toBe("year");
    expect("interval" in (await state(s.deps, s.sb.headers)).json).toBe(false);
  });

  it("the yearly setting pointed at a new price: subscribers on the old yearly price stay yearly, new ones are yearly on the new one", async () => {
    const s = await site();
    await subscribeTo(s, "a", "yearly", { customer: "cus_A", subscription: "sub_A" }, YEARLY_PRICE);
    s.deps.config = { ...s.deps.config, billing: { ...BILLING, priceIdYearly: "price_FAKE_YEARLY_2027" } };
    s.stripe.priceOverrides.set("price_FAKE_YEARLY_2027", { unit_amount: 7000, recurring: { interval: "year", interval_count: 1, usage_type: "licensed" } });
    expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    expect((await checkout(s.deps, s.sb.headers, '{"plan":"yearly","price":"price_FAKE_YEARLY_2027"}')).status).toBe(200);
    expect(priceSent(s.stripe, 1)).toBe("price_FAKE_YEARLY_2027");
  });

  it("a yearly checkout paid after the yearly setting was removed is stored yearly from Stripe's own period", async () => {
    const s = await site();
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).status).toBe(200);
    s.deps.config = { ...s.deps.config, billing: BILLING };
    s.stripe.subscription("sub_A", "cus_A", "active", { price: YEARLY_PRICE });
    expect((await notify(s.deps, eventOf("checkout.session.completed", { id: CS(1), client_reference_id: s.a.workspaceId, customer: "cus_A", subscription: "sub_A", payment_status: "paid" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    expect((await state(s.deps, s.sa.headers)).json).toMatchObject({ state: "subscribed", interval: "year" });
  });

  it("an existing monthly subscriber, stored before the plan was, reads as monthly and takes its plan at its next notice", async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_OLD', stripe_subscription_id = 'sub_OLD', subscription_status = 'active', subscription_period_end = ? WHERE id = ?", [T0 + 20 * 86_400_000, s.a.workspaceId]);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBeNull();
    expect((await state(s.deps, s.sa.headers)).json.interval).toBe("month");
    s.stripe.subscription("sub_OLD", "cus_OLD", "active", { price: "price_FAKE", periodEnd: (T0 + 20 * 86_400_000) / 1000 });
    expect((await notify(s.deps, eventOf("invoice.paid", { customer: "cus_OLD" }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("monthly");
    // Nothing else of the row changed, and no audit row says it did.
    expect(await s.deps.db.all("SELECT event FROM audit WHERE workspace_id = ? AND event = 'billing_changed'", [s.a.workspaceId])).toEqual([]);
    expect((await state(s.deps, s.sa.headers)).json).toMatchObject({ state: "subscribed", interval: "month" });
  });

  it("a write whose row changed meanwhile stores no plan, records no notice and answers 500, and Stripe's retry stores it", async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_OLD', stripe_subscription_id = 'sub_OLD', subscription_status = 'active', subscription_period_end = ? WHERE id = ?", [T0 + 20 * 86_400_000, s.a.workspaceId]);
    s.stripe.subscription("sub_OLD", "cus_OLD", "active", { price: YEARLY_PRICE, periodEnd: (T0 + 20 * 86_400_000) / 1000 });
    // While Stripe answers, another request stores the plan first: this one's read is stale.
    s.stripe.hook = async (call) => {
      if (call.path === "/v1/subscriptions/sub_OLD") {
        s.stripe.hook = null;
        await s.deps.db.run("UPDATE workspace SET subscription_plan = 'monthly' WHERE id = ?", [s.a.workspaceId]);
      }
    };
    const e = eventOf("invoice.paid", { customer: "cus_OLD" });
    expect((await notify(s.deps, e)).status).toBe(500);
    expect(await s.deps.db.all("SELECT id FROM stripe_event")).toEqual([]);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("monthly");
    expect((await notify(s.deps, e)).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("yearly");
    expect(await s.deps.db.all("SELECT id FROM stripe_event")).toEqual([{ id: e.id }]);
  });

  it("one workspace's notice never stores a plan on another, and the billing row reads the plan of its own checkout only", async () => {
    const s = await site();
    await subscribeTo(s, "a", "yearly", { customer: "cus_A", subscription: "sub_A" }, YEARLY_PRICE);
    expect((await checkout(s.deps, s.sb.headers, checkoutBody("monthly"))).status).toBe(200);
    // A notice for A's subscription changes nothing of B's record.
    const before = await rowOf(s.deps, s.b.workspaceId);
    s.stripe.subscription("sub_A", "cus_A", "active", { price: "price_FAKE" });
    expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    expect(await rowOf(s.deps, s.b.workspaceId)).toEqual(before);
    // B's billing row names B's own checkout's plan; A's has none pending.
    const rows = await s.deps.db.all<Json>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id IN (?, ?) ORDER BY workspace.id`, [s.a.workspaceId, s.b.workspaceId]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect([byId[s.a.workspaceId].plan, byId[s.a.workspaceId].checkout_plan]).toEqual(["monthly", null]);
    expect([byId[s.b.workspaceId].plan, byId[s.b.workspaceId].checkout_plan]).toEqual([null, "monthly"]);
    // A checkout of A's that someone recorded against B's checkout id is never read as B's.
    await s.deps.db.run("UPDATE stripe_checkout SET workspace_id = ? WHERE workspace_id = ?", [s.a.workspaceId, s.b.workspaceId]);
    const moved = await s.deps.db.first<Json>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id = ?`, [s.b.workspaceId]);
    expect(moved!.checkout_plan).toBeNull();
  });

  it("without the yearly price the state answer has the keys of before, a monthly subscription included, which is stored monthly", async () => {
    const s = await site({ yearly: false });
    const keys = ["state", "plan", "used_bytes", "allowance_bytes", "trial_ends_at", "days_left", "next_payment_at", "ends_at", "ended_at", "links_until", "removed_at", "manage", "confirming", "checkout"];
    expect(Object.keys((await state(s.deps, s.sa.headers)).json)).toEqual(keys);
    await subscribeTo(s, "a", "monthly", { customer: "cus_A", subscription: "sub_A" }, "price_FAKE");
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan).toBe("monthly");
    // A subscription's answer also says what it pays (migration 0045), after its plan.
    expect(Object.keys((await state(s.deps, s.sa.headers)).json)).toEqual([...keys.slice(0, 2), "price", ...keys.slice(2)]);
    expect((await state(s.deps, s.sa.headers)).json.price).toBe("$7 a month");
  });
});

describe("the warning mails with the yearly price", () => {
  const ORIGIN = "https://tours.example.com";
  const SUBSCRIBE = `${ORIGIN}/billing/subscribe`;
  const removalAt = Date.UTC(2027, 3, 11);
  const cases = [
    { kind: "trial", stage: 30, removalAt, endedAt: null },
    { kind: "ended", stage: 30, removalAt, endedAt: Date.UTC(2027, 0, 11) },
    { kind: "trial", stage: 7, removalAt, endedAt: null },
    { kind: "ended", stage: 7, removalAt, endedAt: Date.UTC(2027, 0, 11) },
  ] as const;

  it("the 30-day and 7-day mails name both prices in the approved line, and nothing else of them changes", () => {
    for (const w of cases) {
      const before = warningMail("a@example.com", w, ORIGIN, OFFER_MONTHLY);
      const now = warningMail("a@example.com", w, ORIGIN, OFFER_YEARLY);
      expect(before.text, JSON.stringify(w)).toContain(`To keep them, subscribe for $7 a month: ${SUBSCRIBE}`);
      expect(now.text, JSON.stringify(w)).toContain(`To keep them, subscribe for $7 a month or $70 a year: ${SUBSCRIBE}`);
      expect(now).toEqual({ ...before, text: before.text.replace(`To keep them, subscribe for $7 a month: ${SUBSCRIBE}`, `To keep them, subscribe for $7 a month or $70 a year: ${SUBSCRIBE}`) });
    }
    // The 1-day mail names no price: the same either way.
    for (const kind of ["trial", "ended"] as const) {
      const w = { kind, stage: 1, removalAt, endedAt: kind === "ended" ? Date.UTC(2027, 0, 11) : null } as const;
      expect(warningMail("a@example.com", w, ORIGIN, OFFER_YEARLY)).toEqual(warningMail("a@example.com", w, ORIGIN, OFFER_MONTHLY));
    }
    expect(() => warningMail("a@example.com", cases[0], "javascript:alert(1)", OFFER_YEARLY)).toThrow("bad origin");
  });
});

describe("the billing sweep with the yearly price", () => {
  it("sends the warning mails with the line that names both prices", async () => {
    const world = await import("./removal-world.ts");
    const s = await world.site();
    s.deps.config = { ...s.deps.config, billing: BILLING_YEARLY };
    await world.daily(s, world.at3(2, 11), world.at3(2, 12));
    const sent = world.mailsTo(s, s.a.email);
    expect(sent.map((m) => m.subject)).toEqual(["Your Mythicshot trial ends in 30 days"]);
    expect(sent[0].text).toContain(`To keep them, subscribe for $7 a month or $70 a year: ${world.SUBSCRIBE}`);
    expect(sent[0].text).not.toContain("$7 a month:");
  });
});
