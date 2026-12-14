// The Personal plan, on both targets: the optional STRIPE_PRICE_ID_PERSONAL (an override of the
// price with the Personal lookup key, test/billing-lookup.test.ts), its price read by its id for
// the pages, the checkout made with the plan the person chose (only one of the site's own
// prices, never one a request names), the plan stored from Stripe's read-back, the allowance of
// 1 GB that follows it everywhere the allowance is used (a workspace that comes to Personal over
// 1 GB is over its allowance, and nothing is deleted), the state's name and interval, the mails'
// wording, the digest's totals, and one workspace's plan never reaching another. Without it (and
// without a price with the Personal lookup key) no Personal plan is sold: the pages are pinned byte
// for byte, and every allowance is the one of before. Stripe is the fake of test/fake-stripe.ts: no test reaches any network.
/// <reference types="vite/client" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { BILLING_PATHS, priceSummaryOf } from "../src/billing.ts";
import { PRICE_PERSONAL_MISSING, clearPriceCache, priceUnusable, pricesOf } from "../src/billing-prices.ts";
import { billingScript, trialTextOf } from "../src/dash/billing.ts";
import {
  BILLING_COLUMNS_SQL,
  LAPSED_STATUSES,
  LIVE_STATUSES,
  PERSONAL_BYTES,
  LOOKUP_KEYS,
  PERSONAL_PLAN_NAME,
  PLANS,
  PLAN_BYTES,
  PLAN_NAME,
  TRIAL_BYTES,
  WORKSPACE_IS_ADMIN_SQL,
  allowanceSqlOf,
  billingFromSettings,
  overrideOf,
  planOfPriceIn,
  plansOnSale,
  type BillingSettings,
} from "../src/billing-rules.ts";
import { digestLines } from "../src/monitor-digest.ts";
import type { Deps } from "../src/ports.ts";
import { warningMail } from "../src/removal-mail.ts";
import { checkStorage, storageSweep } from "../src/storage-alert.ts";
import { storageMail } from "../src/storage-mail.ts";
import { usageOf } from "../src/usage.ts";
import { BILLING, BILLING_ALL, BILLING_PERSONAL, BILLING_YEARLY, OFFER_MONTHLY, OFFER_PERSONAL, OFFER_PERSONAL_NO_YEARLY, OFFER_YEARLY, PERSONAL_PRICE, YEARLY_PRICE, eventOf, notify, sessionOf, withBilling, type FakeStripe, checkoutBody } from "./fake-stripe.ts";
import { createUpload, fixtures, send, type Json } from "./bundle.ts";

const T0 = 1_800_000_000_000;
const DAY = 86_400_000;
const GB = 1024 * 1024 * 1024;
const FOUR = { STRIPE_API_KEY: "rk_test_FAKE", STRIPE_WEBHOOK_SECRET: "whsec_FAKE", STRIPE_PRICE_ID: "price_FAKE", STRIPE_PUBLISHABLE_KEY: "pk_test_FAKE" };

afterEach(() => vi.restoreAllMocks());

/** A site with billing on (Personal and yearly sold unless told otherwise), a still clock, and A and B signed in. */
async function site(billing: BillingSettings = BILLING_ALL) {
  const ctx = await makeDeps({ siteHost: "tours.example.com" });
  ctx.deps.now = () => T0;
  const stripe = withBilling(ctx.deps, billing);
  await seedAccount(ctx.deps, { username: "siteadmin", admin: true });
  const a = await seedAccount(ctx.deps, { username: "alpha" });
  const b = await seedAccount(ctx.deps, { username: "bravo" });
  const sa = await sessionOf(ctx.deps, a.userId);
  const sb = await sessionOf(ctx.deps, b.userId);
  return { ...ctx, stripe: stripe as FakeStripe, a, b, sa, sb };
}
type Site = Awaited<ReturnType<typeof site>>;

/** POST /api/v1/billing/checkout with this body, as the Subscribe page sends it (checkoutBody: the plan and the price the page showed), or none. */
function checkout(deps: Deps, headers: Record<string, string>, body?: string) {
  return send(deps, "POST", BILLING_PATHS.checkout, body === undefined ? { headers } : { headers: { ...headers, "content-type": "application/json" }, body });
}
const state = (deps: Deps, headers: Record<string, string>) => send(deps, "GET", BILLING_PATHS.state, { headers });
const rowOf = (deps: Deps, id: string) => deps.db.first<Json>("SELECT * FROM workspace WHERE id = ?", [id]);
const priceSent = (stripe: FakeStripe, n: number) => Object.fromEntries(stripe.to("/v1/checkout/sessions")[n].form!)["line_items[0][price]"];
const lastPriceSent = (stripe: FakeStripe) => priceSent(stripe, stripe.to("/v1/checkout/sessions").length - 1);

/** Chooses a plan, then Stripe's completed notice for a live subscription of `price`. */
async function subscribeTo(s: Site, side: "a" | "b", plan: "monthly" | "yearly" | "personal", ids: { customer: string; subscription: string }, price: string) {
  const r = await checkout(s.deps, side === "a" ? s.sa.headers : s.sb.headers, checkoutBody(plan));
  expect(r.status, r.text).toBe(200);
  const ws = side === "a" ? s.a.workspaceId : s.b.workspaceId;
  const cs = (await rowOf(s.deps, ws))!.checkout_session_id as string;
  s.stripe.subscription(ids.subscription, ids.customer, "active", { price, periodEnd: (T0 + 300 * DAY) / 1000 });
  const n = await notify(s.deps, eventOf("checkout.session.completed", { id: cs, object: "checkout.session", client_reference_id: ws, customer: ids.customer, subscription: ids.subscription, payment_status: "paid" }));
  expect(n.status, n.text).toBe(200);
  return cs;
}

/** Stripe says the subscription is on `price` now (a switch made on Stripe's page), and its notice comes. */
async function switchTo(s: Site, ids: { customer: string; subscription: string }, price: string, status = "active") {
  s.stripe.subscription(ids.subscription, ids.customer, status, { price, periodEnd: (T0 + 300 * DAY) / 1000 });
  const n = await notify(s.deps, eventOf("customer.subscription.updated", { id: ids.subscription, customer: ids.customer }));
  expect(n.status, n.text).toBe(200);
}

let mediaN = 0;
/** One online shared item of `bytes` bytes in the workspace. */
async function item(deps: Deps, ws: string, bytes: number): Promise<void> {
  mediaN += 1;
  const id = "med_" + mediaN.toString(16).padStart(24, "0");
  const link = Array.from(crypto.getRandomValues(new Uint8Array(20)), (b) => "abcdefghijklmnopqrstuvwxyz234567"[b % 32]).join("");
  await deps.db.run(
    "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', ?, 1, 1, 1, NULL, 'online', 1, 1)",
    [id, ws, link, bytes],
  );
}

describe("the setting", () => {
  it("is optional beside the three: absent, empty or spaces is the settings of before, key for key", () => {
    for (const absent of [{}, { STRIPE_PRICE_ID_PERSONAL: undefined }, { STRIPE_PRICE_ID_PERSONAL: "" }, { STRIPE_PRICE_ID_PERSONAL: "  \n" }, { STRIPE_PRICE_ID_PERSONAL: null }]) {
      expect(billingFromSettings({ ...FOUR, ...absent })).toEqual({ ok: true, billing: BILLING });
      const r = billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_YEARLY: YEARLY_PRICE, ...absent });
      expect(r).toEqual({ ok: true, billing: BILLING_YEARLY });
      if (r.ok) expect(Object.keys(r.billing!)).toEqual(["apiKey", "webhookSecret", "priceId", "publishableKey", "priceIdYearly"]);
    }
    expect(billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_PERSONAL: ` ${PERSONAL_PRICE} ` })).toEqual({ ok: true, billing: BILLING_PERSONAL });
    const all = billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_YEARLY: YEARLY_PRICE, STRIPE_PRICE_ID_PERSONAL: PERSONAL_PRICE });
    expect(all).toEqual({ ok: true, billing: BILLING_ALL });
    if (all.ok) expect(Object.keys(all.billing!)).toEqual(["apiKey", "webhookSecret", "priceId", "publishableKey", "priceIdYearly", "priceIdPersonal"]);
    expect([BILLING, BILLING_YEARLY, BILLING_PERSONAL, BILLING_ALL].map((b) => overrideOf(b, "personal"))).toEqual([undefined, undefined, PERSONAL_PRICE, PERSONAL_PRICE]);
  });

  it("a value of the wrong shape, another setting's price again, or the price without the three is a problem naming the setting and never a value", () => {
    for (const bad of ["prod_FAKE_123", "price_", "price_FAKE PERSONAL", "price_FAKE/../x", 42, true]) {
      const r = billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_PERSONAL: bad });
      expect(r, String(bad)).toEqual({ ok: false, problem: "billing: STRIPE_PRICE_ID_PERSONAL is not the id of a Stripe price, which starts with price_. Fix it, or remove it to use the price with the lookup key mythicshot_personal_yearly." });
    }
    expect(billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_PERSONAL: "price_FAKE" })).toEqual({ ok: false, problem: "billing: STRIPE_PRICE_ID_PERSONAL names the same price as STRIPE_PRICE_ID. Set it to the id of the Personal price, or remove it to use the price with the lookup key mythicshot_personal_yearly." });
    expect(billingFromSettings({ ...FOUR, STRIPE_PRICE_ID_YEARLY: YEARLY_PRICE, STRIPE_PRICE_ID_PERSONAL: YEARLY_PRICE })).toEqual({
      ok: false,
      problem: "billing: STRIPE_PRICE_ID_PERSONAL names the same price as STRIPE_PRICE_ID_YEARLY. Set it to the id of the Personal price, or remove it to use the price with the lookup key mythicshot_personal_yearly.",
    });
    const alone = billingFromSettings({ STRIPE_PRICE_ID_PERSONAL: PERSONAL_PRICE });
    expect(alone.ok).toBe(false);
    if (!alone.ok) {
      expect(alone.problem).toContain("STRIPE_API_KEY, STRIPE_WEBHOOK_SECRET, STRIPE_PUBLISHABLE_KEY are missing");
      expect(alone.problem).not.toContain(PERSONAL_PRICE);
    }
  });

  it("the Personal plan is charged only the site's Personal price, and that price is the Personal plan only while it is the site's", async () => {
    expect(PLANS).toEqual(["monthly", "yearly", "personal"]);
    expect([PERSONAL_PLAN_NAME, PERSONAL_BYTES, LOOKUP_KEYS.personal]).toEqual(["Mythicshot Personal", 1_073_741_824, "mythicshot_personal_yearly"]);
    const all = await pricesOf((await site(BILLING_ALL)).deps);
    expect(all.prices.personal?.id).toBe(PERSONAL_PRICE);
    expect([planOfPriceIn(all, PERSONAL_PRICE), planOfPriceIn(all, YEARLY_PRICE), planOfPriceIn(all, "price_FAKE")]).toEqual(["personal", "yearly", "monthly"]);
    expect((await pricesOf((await site(BILLING_PERSONAL)).deps)).prices.personal?.id).toBe(PERSONAL_PRICE);
    // Without the setting (and no price with the Personal lookup key) no Personal plan is sold, and its price is no plan.
    const yearly = await pricesOf((await site(BILLING_YEARLY)).deps);
    expect(plansOnSale(yearly)).toEqual(["yearly", "monthly"]);
    expect(planOfPriceIn(yearly, PERSONAL_PRICE)).toBeNull();
  });

  it("the Worker takes it as a var beside the three, and refuses one of the wrong shape on every request, naming it and never a value", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as {
      billingFromWorkerEnv(env: Record<string, unknown>): { ok: true; billing: BillingSettings | null } | { ok: false; problem: string };
      default: { fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Response | Promise<Response> };
    };
    expect(entry.billingFromWorkerEnv({ ...FOUR, STRIPE_PRICE_ID_PERSONAL: PERSONAL_PRICE })).toEqual({ ok: true, billing: BILLING_PERSONAL });
    expect(entry.billingFromWorkerEnv({ ...FOUR, STRIPE_PRICE_ID_YEARLY: YEARLY_PRICE, STRIPE_PRICE_ID_PERSONAL: PERSONAL_PRICE })).toEqual({ ok: true, billing: BILLING_ALL });
    expect(entry.billingFromWorkerEnv(FOUR)).toEqual({ ok: true, billing: BILLING });
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const asked = vi.spyOn(globalThis, "fetch").mockImplementation(async () => new Response("{}", { status: 500 }));
    const bindings = { DB: {}, DRAFTS: {}, PUB: {}, PUBLIC_IMAGE_BASE: "", SITE_HOST: "tours.example.com" };
    const res = await entry.default.fetch(new Request("https://tours.example.com/healthz"), { ...bindings, ...FOUR, STRIPE_PRICE_ID_PERSONAL: "wrong_FAKE_value" }, {});
    expect([res.status, await res.text()]).toEqual([500, '{"error":"misconfigured"}']);
    const lines = logged.mock.calls.map((c) => c.join(" ")).join("\n");
    expect(lines).toContain("STRIPE_PRICE_ID_PERSONAL");
    for (const v of [...Object.values(FOUR), "wrong_FAKE_value"]) expect(lines).not.toContain(v);
    expect(asked).not.toHaveBeenCalled();
  });

  it("the Worker keeps serving when Stripe says the Personal price does not exist: its line once, and the Subscribe page sells no Personal plan", async () => {
    const load = import.meta.glob("../src/cloudflare/entry.ts");
    const entry = (await load["../src/cloudflare/entry.ts"]()) as { default: { fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Response | Promise<Response> } };
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const asked: string[] = [];
    const right = { object: "price", active: true, type: "recurring", billing_scheme: "per_unit", currency: "usd", unit_amount: 700, recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } };
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input instanceof Request ? input.url : input);
      asked.push(url);
      if (url.startsWith("https://api.stripe.com/v1/prices?")) return new Response('{"object":"list","data":[],"has_more":false}', { status: 200 });
      return url.includes("/v1/prices/price_FAKE?")
        ? new Response(JSON.stringify({ ...right, id: "price_FAKE" }), { status: 200 })
        : new Response('{"error":{"code":"resource_missing","type":"invalid_request_error"}}', { status: 404 });
    });
    const env = { DB: {}, DRAFTS: {}, PUB: {}, PUBLIC_IMAGE_BASE: "", SITE_HOST: "tours.example.com", ...FOUR, STRIPE_PRICE_ID_PERSONAL: "price_GONE_PERSONAL" };
    for (let i = 0; i < 2; i++) {
      const res = await entry.default.fetch(new Request("https://tours.example.com/billing/subscribe"), env, {});
      expect(res.status).toBe(200);
      const page = await res.text();
      expect(page).toContain("$7 a month, plus tax where it applies.");
      expect(page).not.toContain('id="plan-choice"');
    }
    // Read once and kept: each named price by its id (the site names its prices: nothing is looked up by key).
    expect(asked.map((u) => u.split("?")[0]).sort()).toEqual(["https://api.stripe.com/v1/prices/price_FAKE", "https://api.stripe.com/v1/prices/price_GONE_PERSONAL"]);
    const lines = logged.mock.calls.map((c) => c.join(" "));
    expect(lines.filter((l) => l === PRICE_PERSONAL_MISSING)).toHaveLength(1);
    expect(lines.join("\n")).not.toContain("price_GONE_PERSONAL");
  });
});

describe("the Personal price read by its id", () => {
  it("is read when a page first needs it, never at the start; one Stripe has not, or the pages cannot state, is not sold, with its line, and never stops the site", async () => {
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const s = await site();
    expect(s.stripe.calls).toEqual([]);
    expect((await send(s.deps, "GET", "/billing/subscribe")).text).toContain('id="plan-personal"');
    expect(s.stripe.calls.map((c) => `${c.method} ${c.path}`).sort()).toEqual(["GET /v1/prices/price_FAKE", `GET /v1/prices/${YEARLY_PRICE}`, `GET /v1/prices/${PERSONAL_PRICE}`].sort());
    expect(priceSummaryOf({ billing: BILLING_ALL })).toBe("ok");
    for (const [how, line] of [["missing", PRICE_PERSONAL_MISSING], ["unusable", priceUnusable("personal", true)]] as const) {
      clearPriceCache();
      const t = await site();
      if (how === "missing") t.stripe.prices.set(PERSONAL_PRICE, "missing");
      else t.stripe.priceOverrides = new Map([[PERSONAL_PRICE, { recurring: { interval: "month", interval_count: 1, usage_type: "licensed" } }]]);
      const page = (await send(t.deps, "GET", "/billing/subscribe")).text;
      expect(page, how).not.toContain('id="plan-personal"');
      expect(page, how).toContain('id="plan-yearly"');
      expect(logged.mock.calls.map((c) => c.join(" ")), how).toContain(line);
      const refusedPersonal = await checkout(t.deps, t.sa.headers, checkoutBody("personal"));
      expect([refusedPersonal.status, refusedPersonal.json.error], how).toEqual([409, "prices_changed"]);
      expect((await checkout(t.deps, t.sb.headers, checkoutBody("yearly"))).status, how).toBe(200);
      expect(lastPriceSent(t.stripe), how).toBe(YEARLY_PRICE);
    }
    expect(PRICE_PERSONAL_MISSING).toBe("billing: Stripe has no price STRIPE_PRICE_ID_PERSONAL names that STRIPE_API_KEY can see, so the Personal plan is not sold. Use the id of a price of the same Stripe account, in the same mode as the key, or remove it to use the price with the lookup key mythicshot_personal_yearly.");
    // Another amount is stated as Stripe gives it.
    clearPriceCache();
    const u = await site();
    u.stripe.priceOverrides = new Map([[PERSONAL_PRICE, { unit_amount: 4800 }]]);
    expect((await send(u.deps, "GET", "/billing/subscribe")).text).toContain("$48 a year");
  });

  it("a site that names its prices, without STRIPE_PLANS, reads its named prices and looks up nothing (no Personal plan)", async () => {
    const s = await site(BILLING_YEARLY);
    await pricesOf(s.deps);
    expect(s.stripe.calls.map((c) => c.path).sort()).toEqual(["/v1/prices/price_FAKE", `/v1/prices/${YEARLY_PRICE}`].sort());
    // With STRIPE_PLANS listing Personal, its lookup key is asked for.
    clearPriceCache();
    const t = await site({ ...BILLING_YEARLY, plans: ["monthly", "yearly", "personal"] });
    await pricesOf(t.deps);
    expect(t.stripe.to("/v1/prices")[0].form!.filter(([k]) => k === "lookup_keys[]").map(([, v]) => v)).toEqual([LOOKUP_KEYS.personal]);
  });
});

describe("the checkout of the chosen plan", () => {
  it("is made with the Personal price for personal, the record marked; yearly, monthly and no body as before", async () => {
    const s = await site();
    const p = await checkout(s.deps, s.sa.headers, checkoutBody("personal"));
    expect(p.status, p.text).toBe(200);
    expect(priceSent(s.stripe, 0)).toBe(PERSONAL_PRICE);
    expect(Object.keys(Object.fromEntries(s.stripe.to("/v1/checkout/sessions")[0].form!)).sort()).toEqual(["client_reference_id", "customer_email", "expires_at", "line_items[0][price]", "line_items[0][quantity]", "managed_payments[enabled]", "mode", "return_url", "ui_mode"]);
    expect(await s.deps.db.all("SELECT workspace_id, plan, plan_personal FROM stripe_checkout")).toEqual([{ workspace_id: s.a.workspaceId, plan: null, plan_personal: 1 }]);
    expect((await checkout(s.deps, s.sb.headers, checkoutBody("yearly"))).status).toBe(200);
    expect(priceSent(s.stripe, 1)).toBe(YEARLY_PRICE);
    const c = await seedAccount(s.deps, { username: "charlie" });
    expect((await checkout(s.deps, (await sessionOf(s.deps, c.userId)).headers, checkoutBody("monthly"))).status).toBe(200);
    expect(priceSent(s.stripe, 2)).toBe("price_FAKE");
    expect(await s.deps.db.all("SELECT plan, plan_personal FROM stripe_checkout WHERE workspace_id = ?", [s.b.workspaceId])).toEqual([{ plan: "yearly", plan_personal: null }]);
    expect(await s.deps.db.all("SELECT plan, plan_personal FROM stripe_checkout WHERE workspace_id = ?", [c.workspaceId])).toEqual([{ plan: "monthly", plan_personal: null }]);
  });

  it("names only a plan on sale: Personal without the yearly price refuses yearly; yearly without Personal refuses personal; a price id or anything else is refused before a checkout is made", async () => {
    const p = await site(BILLING_PERSONAL);
    expect((await checkout(p.deps, p.sa.headers, checkoutBody("personal"))).status).toBe(200);
    expect(lastPriceSent(p.stripe)).toBe(PERSONAL_PRICE);
    expect((await checkout(p.deps, p.sb.headers, checkoutBody("monthly"))).status).toBe(200);
    expect(lastPriceSent(p.stripe)).toBe("price_FAKE");
    const made = p.stripe.to("/v1/checkout/sessions").length;
    for (const body of [checkoutBody("yearly"), `{"plan":"${PERSONAL_PRICE}"}`, '{"price":"price_FAKE_PERSONAL"}', '{"plan":"Personal"}', '{"plan":"personal","price":"price_OTHER"}', "personal"]) {
      const c = await seedAccount(p.deps, { username: `u${Math.abs(body.length * 7919) % 100000}${body.charCodeAt(2)}` });
      const r = await checkout(p.deps, (await sessionOf(p.deps, c.userId)).headers, body);
      // A plan not on sale, or a price that is not its own: 409 prices_changed; anything else malformed: 400.
      const changed = body === checkoutBody("yearly") || body.includes("price_OTHER");
      expect([r.status, r.json.error], body).toEqual(changed ? [409, "prices_changed"] : [400, "bad_request"]);
    }
    expect(p.stripe.to("/v1/checkout/sessions")).toHaveLength(made);
    const y = await site(BILLING_YEARLY);
    const r = await checkout(y.deps, y.sa.headers, checkoutBody("personal"));
    expect([r.status, r.json.error]).toEqual([409, "prices_changed"]);
    expect(y.stripe.to("/v1/checkout/sessions")).toEqual([]);
    // A Personal price Stripe has not: refused as on a site without it; the others are sold.
    vi.spyOn(console, "error").mockImplementation(() => {});
    // Another site in this one process: the prices the first ones read are not its own.
    clearPriceCache();
    const refused = await site(BILLING_ALL);
    refused.stripe.prices.set(PERSONAL_PRICE, "missing");
    expect((await checkout(refused.deps, refused.sa.headers, checkoutBody("personal"))).status).toBe(409);
    expect((await checkout(refused.deps, refused.sb.headers, checkoutBody("yearly"))).status).toBe(200);
    expect(lastPriceSent(refused.stripe)).toBe(YEARLY_PRICE);
  });

  it("without any optional price a personal choice is refused, never charged as monthly; the monthly price shown is recorded as before", async () => {
    const s = await site(BILLING);
    const personal = await checkout(s.deps, s.sa.headers, checkoutBody("personal"));
    expect([personal.status, personal.json.error]).toEqual([409, "prices_changed"]);
    expect(s.stripe.to("/v1/checkout/sessions")).toEqual([]);
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("monthly"))).status).toBe(200);
    expect(priceSent(s.stripe, 0)).toBe("price_FAKE");
    expect(await s.deps.db.all("SELECT plan, plan_personal FROM stripe_checkout")).toEqual([{ plan: null, plan_personal: null }]);
  });

  it("a pending checkout is offered again only for its own plan: a switch to or from Personal closes it at Stripe and makes a new one", async () => {
    const s = await site();
    const first = (await checkout(s.deps, s.sa.headers, checkoutBody("personal"))).json.client_secret;
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("personal"))).json.client_secret).toBe(first);
    expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(1);
    const yearly = (await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).json.client_secret;
    expect(yearly).not.toBe(first);
    expect(priceSent(s.stripe, 1)).toBe(YEARLY_PRICE);
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("personal"))).json.client_secret).not.toBe(yearly);
    expect(priceSent(s.stripe, 2)).toBe(PERSONAL_PRICE);
    expect(s.stripe.to("/v1/checkout/sessions")).toHaveLength(3);
  });
});

describe("the plan stored from Stripe", () => {
  it("a Personal subscription is stored as Personal, each workspace its own; the state names the plan, its year and its 1 GB", async () => {
    const s = await site();
    await subscribeTo(s, "a", "personal", { customer: "cus_A", subscription: "sub_A" }, PERSONAL_PRICE);
    await subscribeTo(s, "b", "monthly", { customer: "cus_B", subscription: "sub_B" }, "price_FAKE");
    expect([(await rowOf(s.deps, s.a.workspaceId))!.subscription_plan, (await rowOf(s.deps, s.a.workspaceId))!.subscription_plan_personal]).toEqual([null, 1]);
    expect([(await rowOf(s.deps, s.b.workspaceId))!.subscription_plan, (await rowOf(s.deps, s.b.workspaceId))!.subscription_plan_personal]).toEqual(["monthly", null]);
    const ra = (await state(s.deps, s.sa.headers)).json;
    const rb = (await state(s.deps, s.sb.headers)).json;
    expect([ra.state, ra.plan, ra.interval, ra.allowance_bytes]).toEqual(["subscribed", "Mythicshot Personal", "year", PERSONAL_BYTES]);
    expect([rb.state, rb.plan, rb.interval, rb.allowance_bytes]).toEqual(["subscribed", "Mythicshot Essentials", "month", PLAN_BYTES]);
    // The same keys, Change plan (Plan 14) included: Personal moves up, Essentials down to Personal (step 3).
    expect(ra.change_plan).toEqual(["yearly", "monthly"]);
    expect(rb.change_plan).toEqual(["personal"]);
    expect(Object.keys(ra)).toEqual(Object.keys(rb));
    const audit = await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'billing_changed' AND workspace_id = ?", [s.a.workspaceId]);
    expect(audit.map((r) => [JSON.parse(r.detail).plan_was, JSON.parse(r.detail).plan])).toEqual([["none", "personal"]]);
    // The billing row reads the plan as one value.
    const row = await s.deps.db.first<Json>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id = ?`, [s.a.workspaceId]);
    expect(row!.plan).toBe("personal");
  });

  it("follows a switch made at Stripe both ways, with plan and plan_was on the audit row, and nothing of the other plan's mark left", async () => {
    const s = await site();
    const A = { customer: "cus_A", subscription: "sub_A" };
    await subscribeTo(s, "a", "yearly", A, YEARLY_PRICE);
    await switchTo(s, A, PERSONAL_PRICE);
    expect([(await rowOf(s.deps, s.a.workspaceId))!.subscription_plan, (await rowOf(s.deps, s.a.workspaceId))!.subscription_plan_personal]).toEqual([null, 1]);
    expect((await state(s.deps, s.sa.headers)).json).toMatchObject({ plan: PERSONAL_PLAN_NAME, allowance_bytes: PERSONAL_BYTES });
    await switchTo(s, A, "price_FAKE");
    expect([(await rowOf(s.deps, s.a.workspaceId))!.subscription_plan, (await rowOf(s.deps, s.a.workspaceId))!.subscription_plan_personal]).toEqual(["monthly", null]);
    expect((await state(s.deps, s.sa.headers)).json).toMatchObject({ plan: PLAN_NAME, interval: "month", allowance_bytes: PLAN_BYTES });
    // A change of the plan alone writes no audit row (as between monthly and yearly); one with a new period does.
    s.stripe.subscription(A.subscription, A.customer, "active", { price: PERSONAL_PRICE, periodEnd: (T0 + 400 * DAY) / 1000 });
    expect((await notify(s.deps, eventOf("invoice.paid", { customer: A.customer }))).status).toBe(200);
    const plans = (await s.deps.db.all<{ detail: string }>("SELECT detail FROM audit WHERE event = 'billing_changed' AND workspace_id = ? ORDER BY at, id", [s.a.workspaceId])).map((r) => [JSON.parse(r.detail).plan_was, JSON.parse(r.detail).plan]);
    // Rows of one moment are in no set order: the switch is among them, after the first.
    expect(plans).toContainEqual(["monthly", "personal"]);
    expect(plans).toHaveLength(2);
  });

  it("the setting removed: a Personal subscriber stays Personal, with its name and its 1 GB, read from Stripe's own year when the price is no longer named", async () => {
    const s = await site();
    const A = { customer: "cus_A", subscription: "sub_A" };
    await subscribeTo(s, "a", "personal", A, PERSONAL_PRICE);
    s.deps.config = { ...s.deps.config, billing: BILLING_YEARLY };
    expect((await notify(s.deps, eventOf("invoice.paid", { customer: A.customer }))).status).toBe(200);
    expect((await rowOf(s.deps, s.a.workspaceId))!.subscription_plan_personal).toBe(1);
    expect((await state(s.deps, s.sa.headers)).json).toMatchObject({ plan: PERSONAL_PLAN_NAME, interval: "year", allowance_bytes: PERSONAL_BYTES });
    // A yearly subscriber whose price is no longer named stays yearly, as before.
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PERSONAL_BYTES);
  });

  it("a write whose row changed meanwhile stores nothing and answers 500; Stripe's retry stores Personal", async () => {
    const s = await site();
    await s.deps.db.run("UPDATE workspace SET stripe_customer_id = 'cus_OLD', stripe_subscription_id = 'sub_OLD', subscription_status = 'active', subscription_plan = 'yearly', subscription_period_end = ? WHERE id = ?", [T0 + 20 * DAY, s.a.workspaceId]);
    s.stripe.subscription("sub_OLD", "cus_OLD", "active", { price: PERSONAL_PRICE, periodEnd: (T0 + 20 * DAY) / 1000 });
    s.stripe.hook = async (call) => {
      if (call.path === "/v1/subscriptions/sub_OLD") {
        s.stripe.hook = null;
        await s.deps.db.run("UPDATE workspace SET subscription_plan = NULL, subscription_plan_personal = 1 WHERE id = ?", [s.a.workspaceId]);
      }
    };
    const e = eventOf("invoice.paid", { customer: "cus_OLD" });
    // The other request stored Personal already, so this one's write finds the row changed.
    expect((await notify(s.deps, e)).status).toBe(500);
    expect(await s.deps.db.all("SELECT id FROM stripe_event")).toEqual([]);
    await s.deps.db.run("UPDATE workspace SET subscription_plan = 'yearly', subscription_plan_personal = NULL WHERE id = ?", [s.a.workspaceId]);
    expect((await notify(s.deps, e)).status).toBe(200);
    expect([(await rowOf(s.deps, s.a.workspaceId))!.subscription_plan, (await rowOf(s.deps, s.a.workspaceId))!.subscription_plan_personal]).toEqual([null, 1]);
  });

  it("one workspace's notice never stores a plan on another, and each billing row reads its own checkout's plan only", async () => {
    const s = await site();
    await subscribeTo(s, "a", "personal", { customer: "cus_A", subscription: "sub_A" }, PERSONAL_PRICE);
    expect((await checkout(s.deps, s.sb.headers, checkoutBody("personal"))).status).toBe(200);
    const before = await rowOf(s.deps, s.b.workspaceId);
    await switchTo(s, { customer: "cus_A", subscription: "sub_A" }, YEARLY_PRICE);
    expect(await rowOf(s.deps, s.b.workspaceId)).toEqual(before);
    const rows = await s.deps.db.all<Json>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id IN (?, ?)`, [s.a.workspaceId, s.b.workspaceId]);
    const byId = Object.fromEntries(rows.map((r) => [r.id, r]));
    expect([byId[s.a.workspaceId].plan, byId[s.a.workspaceId].checkout_plan]).toEqual(["yearly", null]);
    expect([byId[s.b.workspaceId].plan, byId[s.b.workspaceId].checkout_plan]).toEqual([null, "personal"]);
    // B's allowance is still the trial's; A's the yearly plan's.
    expect((await usageOf(s.deps, s.b.workspaceId)).allowance).toBe(TRIAL_BYTES);
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PLAN_BYTES);
    // A's checkout record moved under B's id is never read as B's.
    await s.deps.db.run("UPDATE stripe_checkout SET workspace_id = ? WHERE workspace_id = ?", [s.a.workspaceId, s.b.workspaceId]);
    expect((await s.deps.db.first<Json>(`SELECT ${BILLING_COLUMNS_SQL} FROM workspace WHERE workspace.id = ?`, [s.b.workspaceId]))!.checkout_plan).toBeNull();
  });
});

describe("the allowance follows the plan", () => {
  it("a workspace that moves from Essentials to Personal holding more than 1 GB is over its allowance: uploads refused, nothing deleted, the full storage mail", async () => {
    const s = await site();
    const A = { customer: "cus_A", subscription: "sub_A" };
    await subscribeTo(s, "a", "yearly", A, YEARLY_PRICE);
    await item(s.deps, s.a.workspaceId, Math.round(1.5 * GB));
    expect((await createUpload(s.deps, s.a.token, fixtures.v2)).status).toBe(201);
    const before = await usageOf(s.deps, s.a.workspaceId);
    expect([before.allowance, before.over]).toEqual([PLAN_BYTES, false]);
    const media = await s.deps.db.all("SELECT * FROM media WHERE workspace_id = ? ORDER BY id", [s.a.workspaceId]);

    await switchTo(s, A, PERSONAL_PRICE);
    const after = await usageOf(s.deps, s.a.workspaceId);
    expect([after.allowance, after.over, after.used]).toEqual([PERSONAL_BYTES, true, before.used]);
    // Uploads are refused as for any workspace over its allowance; what it holds stays, online.
    const refused = await createUpload(s.deps, s.a.token, fixtures.v2);
    expect([refused.status, refused.json.error, refused.json.allowance_bytes]).toEqual([413, "storage_full", PERSONAL_BYTES]);
    expect(await s.deps.db.all("SELECT * FROM media WHERE workspace_id = ? ORDER BY id", [s.a.workspaceId])).toEqual(media);
    // The dashboard's numbers say 1 GB.
    const usage = await send(s.deps, "GET", "/api/v1/usage", { headers: s.sa.headers });
    expect([usage.status, usage.json.allowance_bytes, usage.json.over]).toEqual([200, PERSONAL_BYTES, true]);
    // The storage mail: the full one, once, naming 1 GB and never 5 GB; it is not read-only.
    expect(await checkStorage(s.deps, s.a.workspaceId)).toEqual({ did: "sent", stage: 100 });
    const mail = s.mail.sent.find((m) => m.to === s.a.email)!;
    expect(mail.subject).toBe("Your Mythicshot storage is full");
    expect(mail.text).toContain("has used all 1 GB of its storage.");
    // (What the workspace holds is 1.5 GB; the plan's 5 GB is named nowhere.)
    expect(`${mail.text}\n${mail.html}`).not.toMatch(/(?<![0-9.])5 GB/);
    expect((await checkout(s.deps, s.sa.headers, checkoutBody("yearly"))).json.error).toBe("already_subscribed");
    // B, on its trial, is untouched.
    expect((await usageOf(s.deps, s.b.workspaceId)).allowance).toBe(TRIAL_BYTES);
  });

  it("the storage sweep reaches a workspace that came over its allowance by a change of plan", async () => {
    const s = await site();
    const A = { customer: "cus_A", subscription: "sub_A" };
    await subscribeTo(s, "a", "monthly", A, "price_FAKE");
    await item(s.deps, s.a.workspaceId, Math.round(1.2 * GB));
    await switchTo(s, A, PERSONAL_PRICE);
    const swept = await storageSweep(s.deps);
    expect(swept).toMatchObject({ sentFull: 1 });
    expect(s.mail.sent.filter((m) => m.to === s.a.email).map((m) => m.subject)).toEqual(["Your Mythicshot storage is full"]);
  });

  it("an ended Personal subscription keeps 1 GB, read-only; an admin's own allowance wins; Essentials keep 5 GiB and the trial 100 MB", async () => {
    const s = await site();
    const A = { customer: "cus_A", subscription: "sub_A" };
    await subscribeTo(s, "a", "personal", A, PERSONAL_PRICE);
    await s.deps.db.run("UPDATE workspace SET storage_allowance_bytes = ? WHERE id = ?", [3 * GB, s.a.workspaceId]);
    expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(3 * GB);
    await s.deps.db.run("UPDATE workspace SET storage_allowance_bytes = NULL WHERE id = ?", [s.a.workspaceId]);
    s.stripe.subscription(A.subscription, A.customer, "canceled", { price: PERSONAL_PRICE, endedAt: T0 / 1000 });
    expect((await notify(s.deps, eventOf("customer.subscription.deleted", { id: A.subscription, customer: A.customer }))).status).toBe(200);
    const ended = (await state(s.deps, s.sa.headers)).json;
    expect([ended.state, ended.allowance_bytes]).toEqual(["ended", PERSONAL_BYTES]);
    expect((await createUpload(s.deps, s.a.token, fixtures.v2)).json.error).toBe("subscription_ended");
    expect((await state(s.deps, s.sb.headers)).json.allowance_bytes).toBe(TRIAL_BYTES);
  });
});

describe("without the setting", () => {
  /** The allowance statement of 0.1.80, exactly as it was written: the rule before the Personal plan. */
  const OLD_ALLOWANCE =
    "coalesce(workspace.storage_allowance_bytes, CASE" +
    ` WHEN workspace.subscription_status IN (${LIVE_STATUSES.map((x) => `'${x}'`).join(", ")}) THEN ${PLAN_BYTES}` +
    ` WHEN workspace.billing_trial = 0 OR ${WORKSPACE_IS_ADMIN_SQL} THEN ?` +
    ` WHEN workspace.subscription_status IN (${LAPSED_STATUSES.map((x) => `'${x}'`).join(", ")}) THEN ${PLAN_BYTES}` +
    ` ELSE ${TRIAL_BYTES} END)`;

  it("every workspace's allowance is the one of before, in every standing, with and without the site's default", async () => {
    expect(allowanceSqlOf({}, null)).toBe("coalesce(workspace.storage_allowance_bytes, ?)");
    expect(allowanceSqlOf({ billing: null }, null)).toBe("coalesce(workspace.storage_allowance_bytes, ?)");
    const s = await site(BILLING_YEARLY);
    const rows: [string, string | null, number, string | null][] = [
      ["trial", null, 1, null],
      ["exempt", null, 0, null],
      ["monthly", "active", 1, "monthly"],
      ["yearly", "past_due", 1, "yearly"],
      ["old", "trialing", 1, null],
      ["ended", "canceled", 1, "yearly"],
      ["unpaid", "unpaid", 1, "monthly"],
      ["expired", "incomplete_expired", 1, null],
      ["own", "active", 1, "monthly"],
      // The rows the reordered statement touches: exempt with a live and with a lapsed subscription.
      ["exempt live", "active", 0, "yearly"],
      ["exempt lapsed", "canceled", 0, "monthly"],
      ["exempt past due", "past_due", 0, null],
    ];
    let n = 0;
    for (const [name, status, trial, plan] of rows) {
      n += 1;
      const id = "ws_" + n.toString(16).padStart(24, "0");
      await s.deps.db.run("INSERT INTO workspace (id, name, created_at, billing_trial, subscription_status, subscription_plan, storage_allowance_bytes) VALUES (?, ?, ?, ?, ?, ?, ?)", [id, name, T0, trial, status, plan, name === "own" ? 2 * GB : null]);
    }
    // And the admin's own workspace with a live subscription (it is on the trial's clock, but the admin's).
    await s.deps.db.run(
      "UPDATE workspace SET subscription_status = 'active', subscription_plan = 'yearly' WHERE id IN (SELECT m.workspace_id FROM membership m JOIN user u ON u.id = m.user_id WHERE u.is_admin = 1)",
    );
    expect((await s.deps.db.all("SELECT id FROM workspace WHERE subscription_status = 'active' AND billing_trial = 1 AND id IN (SELECT m.workspace_id FROM membership m JOIN user u ON u.id = m.user_id WHERE u.is_admin = 1)")).length).toBe(1);
    for (const billing of [BILLING, BILLING_YEARLY]) {
      for (const site of [null, 7 * GB]) {
        const read = (sql: string) => s.deps.db.all<{ id: string; a: number | null }>(`SELECT workspace.id AS id, ${sql} AS a FROM workspace ORDER BY workspace.id`, [site]);
        expect(await read(allowanceSqlOf({ billing }, null))).toEqual(await read(OLD_ALLOWANCE));
      }
    }
  });

  it("the Subscribe page and the return page are byte for byte those of 0.1.80, on a site with or without the yearly price; the scripts differ only by what this version adds", async () => {
    // And the bar's account menu, which every page gained later, is put back to the bare username (test/dash-checks.ts).
    const { withoutAccountMenu, withoutSourceLine: sourceLess } = await import("./dash-checks.ts");
    const withoutSourceLine = (html: string) => withoutAccountMenu(sourceLess(html));
    const sha = async (t: string) => [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(t)))].map((b) => b.toString(16).padStart(2, "0")).join("");
    const PINNED = {
      page: "5c1b3f6e282d55f0e0261fb4000e8a4e46bcd315726f6ed3432e8c4c7fa1cfb9",
      script: "d701e6dad4a9ced739b19de66b7506061a96a194170a8c5a30bf6e0a7c72659e",
      yearlyPage: "461f89e98eb054416cfc854f80a48d6c22952830b2422de89504ffdfade1cfb9",
      yearlyScript: "3760721f4ffa83ce05807d98544fabae17e0fe1c34c9a3d64d0d439b1eaa9ed4",
      returnPage: "00f8f7e30f7e12d55e1e995e2fc31cc14de64cfcace02ee5d540b811aba6f2d8",
      returnScript: "3797bbaf7a6929f61955001fd510ad77ab392361b95c8367abff045958718d3d",
    };
    // Every page's bar gained the Settings tab later (src/dash/settings.ts): exactly one, left out before comparing.
    const settingsTab = '<a href="/settings">Settings</a>';
    const withoutSettingsTab = (html: string) => {
      expect(html.split(settingsTab)).toHaveLength(2);
      return html.replace(settingsTab, "");
    };
    // What the Subscribe scripts gained since: the page's plain sentence for prices not known, and no request without the box.
    const withoutPricesUnknown = (js: string) => {
      const out = js
        .replace(/  var PRICES_UNKNOWN = .*\n  function sentenceOf\(res\) \{\n[^\n]*\n[^\n]*\n  \}\n/, "")
        .replace("line.textContent = sentenceOf(res);", "line.textContent = Dash.failure(res);")
        .replace('    // Prices not known right now: the page holds no checkout box and nothing is asked.\n    if ($("checkout") === null) return;\n', "");
      expect(out).not.toBe(js);
      return out;
    };
    const { RETURN_JS, RETURN_PERSONAL_JS, SUBSCRIBE_JS } = await import("../src/dash/billing.ts");
    for (const [billing, page, script] of [[BILLING, PINNED.page, PINNED.script], [BILLING_YEARLY, PINNED.yearlyPage, PINNED.yearlyScript]] as const) {
      clearPriceCache();
      const { deps } = await makeDeps();
      withBilling(deps, billing);
      // The page carries the price each plan shows (the checkout names it) and (p5) the box's loading line: without those it is the page of 0.1.80.
      const served = (await send(deps, "GET", "/billing/subscribe")).text.replace(/ data-plan="monthly"| data-price="price_[A-Za-z0-9_]+"/g, "").replace('  <p class="checkout-loading" id="checkout-loading" role="status" aria-live="polite" hidden></p>\n', "");
      expect(await sha(withoutSettingsTab(withoutSourceLine(served)))).toBe(page);
      // One script for every page now, replacing the variants of before (pinned here by their hashes of 0.1.80).
      expect((await send(deps, "GET", "/dash/billing-subscribe.js")).text).toBe(SUBSCRIBE_JS);
      void [script, withoutPricesUnknown];
      expect(await sha(withoutSettingsTab(withoutSourceLine((await send(deps, "GET", "/billing/return")).text)))).toBe(PINNED.returnPage);
      // The return script is the Personal one on every site now (it tells a Personal subscriber its own 1 GB); the one of before is kept as it was.
      expect((await send(deps, "GET", "/dash/billing-return.js")).text).toBe(RETURN_PERSONAL_JS);
      expect(await sha(RETURN_JS)).toBe(PINNED.returnScript);
    }
  });

  it("the billing script differs between sites only in the trial's sentence and (Plan 14) the Change plan box's words, the places it names a price", () => {
    const enc = (w: string) => JSON.stringify(w).slice(1, -1);
    // The box of plans' words (one line, null on a site without the Personal plan) name each plan's price too.
    const box = (js: string) => js.replace(/\n  var CHANGE = [^\n]*;\n/, "\n  var CHANGE = BOX;\n");
    const scripts = [OFFER_MONTHLY, OFFER_YEARLY, OFFER_PERSONAL, OFFER_PERSONAL_NO_YEARLY, null].map((o) => box(billingScript(o).replace(enc(trialTextOf(o)), "TRIAL")));
    for (const js of scripts) expect(js).toBe(scripts[0]);
    expect(scripts[0]).not.toMatch(/\$\d/);
  });

  it("the mails are those of before: the warning mails, and the storage mail's line about a subscription", () => {
    const w = { kind: "trial", stage: 30, removalAt: Date.UTC(2027, 3, 11), endedAt: null } as const;
    expect(warningMail("a@example.com", w, "https://tours.example.com", OFFER_YEARLY).text).toContain("To keep them, subscribe for $7 a month or $70 a year: https://tours.example.com/billing/subscribe");
    expect(warningMail("a@example.com", w, "https://tours.example.com", OFFER_MONTHLY).text).toContain("To keep them, subscribe for $7 a month: https://tours.example.com/billing/subscribe");
    const facts = { stage: 80 as const, workspaceName: "W", used: 90 * 1024 * 1024, allowance: TRIAL_BYTES, tours: 0, gifs: 0, images: 0, origin: "https://tours.example.com", trial: true, footer: null };
    expect(storageMail("a@example.com", { ...facts, personal: false })).toEqual(storageMail("a@example.com", facts));
    expect(storageMail("a@example.com", facts).text).toContain("A subscription raises the allowance to 5 GB:");
  });

  it("an Essentials subscriber moved at Stripe to a price of 36.00 a year is stored yearly with 5 GiB, as before: a site that sells no Personal plan never stores it", async () => {
    for (const billing of [BILLING, BILLING_YEARLY]) {
      const s = await site(billing);
      const A = { customer: "cus_A", subscription: "sub_A" };
      await subscribeTo(s, "a", "monthly", A, "price_FAKE");
      s.stripe.subscription(A.subscription, A.customer, "active", { price: { id: "price_SOME_YEARLY_3600", interval: "year", amount: 3600 }, periodEnd: (T0 + 300 * DAY) / 1000 });
      expect((await notify(s.deps, eventOf("customer.subscription.updated", { id: A.subscription, customer: A.customer }))).status).toBe(200);
      const row = (await rowOf(s.deps, s.a.workspaceId))!;
      expect([row.subscription_plan, row.subscription_plan_personal]).toEqual(["yearly", null]);
      expect((await usageOf(s.deps, s.a.workspaceId)).allowance).toBe(PLAN_BYTES);
      expect((await state(s.deps, s.sa.headers)).json.plan).toBe(PLAN_NAME);
    }
  });

  it("the state answer has the keys of before, and the digest the totals of before", async () => {
    const s = await site(BILLING);
    expect(Object.keys((await state(s.deps, s.sa.headers)).json)).toEqual(["state", "plan", "used_bytes", "allowance_bytes", "trial_ends_at", "days_left", "next_payment_at", "ends_at", "ended_at", "links_until", "removed_at", "manage", "confirming", "checkout"]);
    await subscribeTo(s, "a", "monthly", { customer: "cus_A", subscription: "sub_A" }, "price_FAKE");
    expect((await digestLines(s.deps, Math.floor(T0 / DAY) * DAY)).totals).toEqual({ accounts: 3, paying: 1, byPlan: null });
    const y = await site(BILLING_YEARLY);
    await subscribeTo(y, "a", "yearly", { customer: "cus_A", subscription: "sub_A" }, YEARLY_PRICE);
    expect((await digestLines(y.deps, Math.floor(T0 / DAY) * DAY)).totals.byPlan).toEqual([{ plan: "yearly", n: 1 }, { plan: "monthly", n: 0 }]);
  });
});

describe("the mails with the Personal plan on sale", () => {
  const ORIGIN = "https://tours.example.com";
  const SUBSCRIBE = `${ORIGIN}/billing/subscribe`;
  const removalAt = Date.UTC(2027, 3, 11);

  it("the warning mails' line names Personal and Essentials with their prices, and nothing else of them changes", () => {
    for (const [kind, stage] of [["trial", 30], ["ended", 30], ["trial", 7], ["ended", 7]] as const) {
      const w = { kind, stage, removalAt, endedAt: kind === "ended" ? Date.UTC(2027, 0, 11) : null };
      for (const yearly of [true, false]) {
        const before = warningMail("a@example.com", w, ORIGIN, yearly ? OFFER_YEARLY : OFFER_MONTHLY);
        const now = warningMail("a@example.com", w, ORIGIN, yearly ? OFFER_PERSONAL : OFFER_PERSONAL_NO_YEARLY);
        const old = yearly ? `To keep them, subscribe for $7 a month or $70 a year: ${SUBSCRIBE}` : `To keep them, subscribe for $7 a month: ${SUBSCRIBE}`;
        const line = yearly
          ? `To keep them, subscribe to Mythicshot Personal for $36 a year (1 GB) or Mythicshot Essentials for $7 a month or $70 a year (5 GB): ${SUBSCRIBE}`
          : `To keep them, subscribe to Mythicshot Personal for $36 a year (1 GB) or Mythicshot Essentials for $7 a month (5 GB): ${SUBSCRIBE}`;
        expect(now).toEqual({ ...before, text: before.text.replace(old, line) });
      }
    }
    const last = { kind: "trial", stage: 1, removalAt, endedAt: null } as const;
    expect(warningMail("a@example.com", last, ORIGIN, OFFER_PERSONAL)).toEqual(warningMail("a@example.com", last, ORIGIN, OFFER_MONTHLY));
  });

  it("the storage mail of a trial names both allowances a subscription gives; a Personal subscriber's mail names its own 1 GB and no subscription", async () => {
    const facts = { stage: 80 as const, workspaceName: "W", used: 90 * 1024 * 1024, allowance: TRIAL_BYTES, tours: 0, gifs: 0, images: 0, origin: ORIGIN, trial: true, footer: null };
    const before = storageMail("a@example.com", facts);
    const now = storageMail("a@example.com", { ...facts, personal: true });
    expect(now.text).toBe(before.text.replace("A subscription raises the allowance to 5 GB:", "A subscription raises the allowance to 1 GB or 5 GB:"));
    expect(now.html).toBe(before.html!.replace("A subscription raises the allowance to 5 GB", "A subscription raises the allowance to 1 GB or 5 GB"));
    const own = storageMail("a@example.com", { ...facts, allowance: PERSONAL_BYTES, used: Math.round(0.9 * PERSONAL_BYTES), trial: false, personal: true });
    expect(own.text).toContain("of its 1 GB of storage");
    expect(`${own.text}${own.html}`).not.toMatch(/5 GB|subscription/);
  });

  it("the billing sweep sends the warning mails with that line", async () => {
    const world = await import("./removal-world.ts");
    const s = await world.site();
    s.deps.config = { ...s.deps.config, billing: BILLING_ALL };
    await world.daily(s, world.at3(2, 11), world.at3(2, 12));
    const sent = world.mailsTo(s, s.a.email);
    expect(sent.map((m) => m.subject)).toEqual(["Your Mythicshot trial ends in 30 days"]);
    expect(sent[0].text).toContain(`To keep them, subscribe to Mythicshot Personal for $36 a year (1 GB) or Mythicshot Essentials for $7 a month or $70 a year (5 GB): ${world.SUBSCRIBE}`);
  });
});

describe("the operator's digest", () => {
  it("names personal, counts it in the totals, and splits them once Personal is on sale or in use", async () => {
    const s = await site(BILLING_PERSONAL);
    await subscribeTo(s, "a", "personal", { customer: "cus_A", subscription: "sub_A" }, PERSONAL_PRICE);
    await subscribeTo(s, "b", "monthly", { customer: "cus_B", subscription: "sub_B" }, "price_FAKE");
    const day = Math.floor(T0 / DAY) * DAY;
    const lines = await digestLines(s.deps, day);
    expect(lines.totals).toEqual({ accounts: 3, paying: 2, byPlan: [{ plan: "personal", n: 1 }, { plan: "monthly", n: 1 }] });
    expect(lines.newAccounts.find((x) => x.address === s.a.email)!.plan).toBe("personal");
    // A switch to Personal on a later day is named.
    const later = await site();
    let now = T0;
    later.deps.now = () => now;
    await subscribeTo(later, "a", "yearly", { customer: "cus_A", subscription: "sub_A" }, YEARLY_PRICE);
    now = T0 + DAY;
    later.stripe.subscription("sub_A", "cus_A", "active", { price: PERSONAL_PRICE, periodEnd: (T0 + 400 * DAY) / 1000 });
    expect((await notify(later.deps, eventOf("customer.subscription.updated", { id: "sub_A", customer: "cus_A" }))).status).toBe(200);
    const next = await digestLines(later.deps, day + DAY);
    expect(next.changes).toEqual([{ kind: "plan", address: later.a.email, from: "yearly", to: "personal" }]);
    expect(next.totals.byPlan).toEqual([{ plan: "personal", n: 1 }, { plan: "yearly", n: 0 }, { plan: "monthly", n: 0 }]);
    // The setting removed, a Personal subscriber still in use: still split, and still named.
    later.deps.config = { ...later.deps.config, billing: BILLING };
    expect((await digestLines(later.deps, day + DAY)).totals.byPlan).toEqual([{ plan: "personal", n: 1 }, { plan: "monthly", n: 0 }]);
  });
});
