// A fake Stripe for the billing tests: it keeps every call, answers the handful of requests the
// platform makes from objects a test puts in it, and reaches no network. Every value in here is
// an obviously fake one (rk_test_FAKE, whsec_FAKE, price_FAKE, pk_test_FAKE).
import type { BillingSettings, Offer } from "../src/billing-rules.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import type { Deps } from "../src/ports.ts";
import type { Stripe, StripeAnswer, StripeForm } from "../src/stripe.ts";
import { ORIGIN, send, type Call } from "./bundle.ts";

export const BILLING: BillingSettings = { apiKey: "rk_test_FAKE", webhookSecret: "whsec_FAKE", priceId: "price_FAKE", publishableKey: "pk_test_FAKE" };
/** The fake yearly price (0.1.76), and the settings of a site that sells it beside the monthly one. */
export const YEARLY_PRICE = "price_FAKE_YEARLY";
export const BILLING_YEARLY: BillingSettings = { ...BILLING, priceIdYearly: YEARLY_PRICE };
/** The fake Personal price, and the settings of a site that sells it beside the monthly one, and beside both. */
export const PERSONAL_PRICE = "price_FAKE_PERSONAL";
export const BILLING_PERSONAL: BillingSettings = { ...BILLING, priceIdPersonal: PERSONAL_PRICE };
export const BILLING_ALL: BillingSettings = { ...BILLING, priceIdYearly: YEARLY_PRICE, priceIdPersonal: PERSONAL_PRICE };
/**
 * The plans on sale as the pages state them for the fake's prices (7.00 USD a month, 70.00 USD a
 * year, 36.00 USD a year): what a site with BILLING, BILLING_YEARLY, BILLING_ALL or
 * BILLING_PERSONAL serves its pages from (src/billing-rules.ts, offerOf).
 */
export const OFFER_MONTHLY: Offer = { monthly: "$7 a month", ids: { monthly: "price_FAKE" } };
export const OFFER_YEARLY: Offer = { monthly: "$7 a month", yearly: "$70 a year", monthsFree: 2, ids: { yearly: "price_FAKE_YEARLY", monthly: "price_FAKE" } };
export const OFFER_PERSONAL: Offer = { ...OFFER_YEARLY, personal: "$36 a year", ids: { personal: "price_FAKE_PERSONAL", yearly: "price_FAKE_YEARLY", monthly: "price_FAKE" } };
export const OFFER_PERSONAL_NO_YEARLY: Offer = { monthly: "$7 a month", personal: "$36 a year", ids: { personal: "price_FAKE_PERSONAL", monthly: "price_FAKE" } };
/** The settings of a site that names no price: every plan's price is found by its lookup key. */
export const BILLING_LOOKUP: BillingSettings = { apiKey: "rk_test_FAKE", webhookSecret: "whsec_FAKE", publishableKey: "pk_test_FAKE" };
/** The fake's two products: Essentials (the monthly and yearly prices) and Personal. */
export const ESSENTIALS_PRODUCT = "prod_FAKE_ESSENTIALS";
export const PERSONAL_PRODUCT = "prod_FAKE_PERSONAL";
/** The price id the Subscribe page shows for each plan on a site with the fake's named prices. */
export const SHOWN: Readonly<Record<"monthly" | "yearly" | "personal", string>> = { monthly: "price_FAKE", yearly: "price_FAKE_YEARLY", personal: "price_FAKE_PERSONAL" };
/**
 * A test's checkout body as the Subscribe page would send it: none is the monthly plan, and a body
 * that names a plan alone gets the price id the page shows for it on a site with the fake's named
 * prices; any other body is sent as it is.
 */
export function withShownPrice(body?: string): string {
  if (body === undefined) return checkoutBody("monthly");
  try {
    const v = JSON.parse(body) as unknown;
    if (v !== null && typeof v === "object" && !Array.isArray(v) && Object.keys(v).length === 1 && typeof (v as { plan?: unknown }).plan === "string" && Object.hasOwn(SHOWN, (v as { plan: string }).plan)) return checkoutBody((v as { plan: "monthly" }).plan);
  } catch {
    // Not JSON: sent as it is.
  }
  return body;
}
/** A checkout request's body as the Subscribe page sends it: the plan, and the price id the page showed for it. */
export function checkoutBody(plan: "monthly" | "yearly" | "personal", price: string = SHOWN[plan]): string {
  return JSON.stringify({ plan, price });
}

/** The config of a site with billing switched on (the route table's tests build their app from it). */
export const BILLING_CONFIG = { publicImageBase: "", setupCode: null, siteHost: "tours.example.com", billing: BILLING };

/** Billing's nine routes, which exist only with the settings. */
export const BILLING_ROUTE_KEYS = [
  "GET /api/v1/billing",
  "POST /api/v1/billing/checkout",
  "POST /api/v1/billing/portal",
  "POST /api/v1/billing/webhook",
  "GET /billing/subscribe",
  "GET /dash/billing-subscribe.js",
  "GET /billing/return",
  "GET /dash/billing-return.js",
  "GET /dash/billing.js",
  "POST /api/v1/billing/plan-change/preview",
  "POST /api/v1/billing/plan-change",
  "POST /api/v1/billing/plan-change/undo",
] as const;

/** The Admin page's two routes that exist only with billing (src/admin-edit.ts): a plan given for free, and the trial's end. Admin routes: the one 404 for anyone else. */
export const ADMIN_BILLING_ROUTE_KEYS = ["PUT /api/v1/admin/workspaces/:id/plan", "PUT /api/v1/admin/workspaces/:id/trial-end"] as const;

type Json = Record<string, any>;

// ---- Values of the shapes Stripe really sends (from the owner's sandbox run, 0.1.59) ----

const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";
/** `n` letters and digits, the same for the same seed. */
function letters(seed: string, n: number): string {
  let h = 2166136261;
  for (const ch of seed) h = Math.imul(h ^ ch.charCodeAt(0), 16777619) >>> 0;
  let out = "";
  for (let i = 0; i < n; i++) {
    h = Math.imul(h ^ i, 16777619) >>> 0;
    out += BASE62[h % 62];
  }
  return out;
}

/** The fake's nth checkout: 66 characters, cs_test_ and letters and digits, as Stripe makes them. */
export function CS(n: number): string {
  return "cs_test_a1" + letters(`cs${n}`, 56);
}

/**
 * The client secret of the fake's nth checkout: about 468 characters, the checkout's id,
 * `_secret_`, then letters, digits, underscores and percent-encoded bytes (%2F, %2B, %3D), as
 * Stripe's embedded checkout really answers it.
 */
export function SECRET(n: number): string {
  const id = CS(n);
  let tail = "";
  for (let i = 0; tail.length < 468 - id.length - 8; i++) tail += letters(`sec${n}_${i}`, 9) + ["%2F", "%2B", "%3D", "_", "%7C"][i % 5];
  return `${id}_secret_${tail}`.slice(0, 468);
}

/** Ids of the shapes Stripe really sends, for tests that want them. */
export const REAL = {
  subscription: "sub_1Uf7540x7W4K5JLaCkq7gjtQ",
  customer: "cus_VgU3x5KqziV0vO",
  invoice: "in_1Uf7510x7W4K5JLaoJ0fhNLs",
  paymentMethod: "pm_1Uf74z0x7W4K5JLaQm3dLs8T",
  paymentIntent: "pi_3Uf7520x7W4K5JLa1n6RkC2d",
  charge: "ch_3Uf7520x7W4K5JLa1q4EwP0m",
} as const;
/** A checkout's metadata as Stripe gives it back: the form's metadata[key] fields as an object, {} when none (d1). */
function metadataOf(form: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  if (form === null || typeof form !== "object") return out;
  for (const [k, v] of Object.entries(form as Record<string, unknown>)) {
    const m = /^metadata\[([^\]]+)\]$/.exec(k);
    if (m !== null && typeof v === "string") out[m[1]] = v;
  }
  return out;
}

export type StripeCall = { method: string; path: string; form: [string, string][] | null; key: string | undefined };

export class FakeStripe implements Stripe {
  calls: StripeCall[] = [];
  subscriptions = new Map<string, Json>();
  sessions = new Map<string, Json>();
  charges = new Map<string, Json>();
  /** Invoices, for the list of a subscription's open ones and their void (0.1.62). */
  invoices = new Map<string, Json>();
  /** Invoices whose void Stripe refuses with a 400 (as it would one it may not void). */
  voidRefused = new Set<string>();
  /** Every call throws, as when Stripe cannot be reached. */
  down = false;
  /** How GET /v1/prices/<id> answers: the price, no such price, or a key that may not read prices. */
  price: "ok" | "missing" | "forbidden" = "ok";
  /** How GET /v1/prices/<id> answers for one id, over `price` (0.1.76); the yearly price is known as the monthly one is. */
  prices = new Map<string, "ok" | "missing" | "forbidden">();
  /** Fields of a price's answer set otherwise (0.1.76), to make it one the pages do not state. */
  priceOverrides = new Map<string, Json>();
  /** Prices with a lookup key, by that key, as GET /v1/prices?lookup_keys[]=...&active=true lists them (keyPrice). */
  keyed = new Map<string, Json>();
  /** Price ids a new checkout is refused for (400 on line_items[0][price]), as Stripe refuses an archived or deleted price. */
  refusedPrices = new Set<string>();
  /** Paths answered 500. */
  failing = new Set<string>();
  /**
   * Runs after an answer is made and before it is returned, so a test can make something else
   * happen in between, deterministically (another notice, Stripe changing its mind).
   */
  hook: ((call: StripeCall, answer: StripeAnswer) => Promise<void>) | null = null;
  /** The clock Stripe's Date header is written from (withBilling gives it the deps' own), and how far Stripe's clock is off it. */
  clock: () => number = () => Date.now();
  skewMs = 0;
  private byKey = new Map<string, StripeAnswer>();
  private n = 0;
  /**
   * Plan 14: Stripe's preview of a change (POST /v1/invoices/create_preview), as a test sets it (previewOf below); null
   * answers 400, as Stripe refuses a preview it cannot make. Its answer is the object as set, so a test sees its own
   * figures passed through.
   */
  preview: Json | null = null;
  /**
   * How a change of a subscription's price goes (POST /v1/subscriptions/<id>, payment_behavior=pending_if_incomplete):
   * "paid" (the invoice paid at once, the price changed), "credit" (nothing due, the price changed), "bank" (a pending
   * update, the invoice open, its payment intent requiring an action, Stripe's page for it), "fails" (a pending update,
   * the invoice open, the payment intent requiring another payment method), "card_error" (402, with an open invoice of
   * the change left behind, the worst Stripe could do), "more" (paid, for more than the preview said).
   */
  change: "paid" | "credit" | "bank" | "fails" | "card_error" | "more" | "more_bank" | "processing" = "paid";
  /**
   * Whether voiding a change's invoice also discards Stripe's pending update (UNCONFIRMED in the sandbox: the code must
   * be right either way). False: the pending update stays until it lapses (lapsePending).
   */
  voidClearsPending = false;
  /** The change request itself is refused (400), nothing done, as Stripe refuses a request it will not make. */
  refuseChange = false;
  /** Payment intents, by id, as GET /v1/payment_intents/<id> answers them (sandbox, 2026-12-10: the change's invoice names only their ids). */
  paymentIntents = new Map<string, Json>();
  /** Customers' own default payment method (invoice_settings.default_payment_method), as GET /v1/customers/<id> expands it. */
  customerCards = new Map<string, Json>();
  /** GET /v1/customers/<id> answers 403, as for a key that may not read customers. */
  customersForbidden = false;
  /** Customer balance transactions made (POST /v1/customers/<id>/balance_transactions), and the switch that makes the call fail. */
  balanceTransactions: Json[] = [];
  balanceDown = false;
  private balanceByKey = new Map<string, StripeAnswer>();
  /**
   * Plan 14 step 3: subscription schedules, strict as Stripe's are said to be. A schedule made from a subscription has
   * one phase (the current period, its price) and end_behavior release; the subscription names it (`schedule`). An
   * update must keep the current phase's start and give every phase its items; a phase after the last needs an end
   * (end_date or iterations). Release detaches it (released) and the subscription goes on as it is. A cancelled
   * subscription cancels its schedule. Applying the next phase (applyScheduleOn) changes the price.
   */
  schedules = new Map<string, Json>();
  /**
   * Plan 14 step 3 (rework M3): the schedule calls' idempotency, as Stripe keeps it. Every answer to a keyed request is
   * saved with what was asked (method, path, form), errors included (Stripe saves a 500 and replays it for the key's 24
   * hours); the same key again with the same request replays it, with another path or form it is refused (400
   * idempotency_error). An answer a test changes in its hook is saved as changed; one whose hook throws keeps the answer
   * the fake made (Stripe acted; the answer was lost on the way).
   */
  private savedByKey = new Map<string, { asked: string; answer: StripeAnswer }>();
  /** The invoice list ignores its filters (subscription, customer), to check that the code reads each invoice's own. */
  invoiceListIgnoresFilters = false;
  /** Every invoice void answers 500, as when Stripe gives no definite answer to it. */
  voidDown = false;
  /** Changes made (a replayed idempotency key is no change). */
  changesMade = 0;
  private changeByKey = new Map<string, StripeAnswer>();

  async call(method: "GET" | "POST" | "DELETE", path: string, form?: StripeForm, key?: string): Promise<StripeAnswer> {
    const call: StripeCall = { method, path, form: form === undefined ? null : form.map(([k, v]) => [k, v] as [string, string]), key };
    this.calls.push(call);
    if (this.down) throw new Error("stripe: unreachable");
    const keyed = key !== undefined && method === "POST" && path.startsWith("/v1/subscription_schedules");
    const asked = JSON.stringify([method, path, form ?? []]);
    if (keyed) {
      const saved = this.savedByKey.get(key);
      if (saved !== undefined && saved.asked !== asked) return { status: 400, body: { error: { type: "idempotency_error", message: "Keys for idempotent requests can only be used with the same parameters they were first used with." } } };
      if (saved !== undefined) {
        const replay = JSON.parse(JSON.stringify(saved.answer)) as StripeAnswer;
        if (this.hook !== null) await this.hook(call, replay);
        return replay;
      }
    }
    const answer = { ...this.answer(method, path, form, key), date: new Date(this.clock() + this.skewMs).toUTCString() };
    if (keyed) this.savedByKey.set(key, { asked, answer: JSON.parse(JSON.stringify(answer)) });
    if (this.hook !== null) await this.hook(call, answer);
    if (keyed) this.savedByKey.set(key, { asked, answer: JSON.parse(JSON.stringify(answer)) });
    return answer;
  }

  private answer(method: string, path: string, form?: StripeForm, key?: string): StripeAnswer {
    if (this.failing.has(path)) return { status: 500, body: { error: { type: "api_error" } } };
    const parts = path.split("/");
    if (method === "POST" && path === "/v1/checkout/sessions") {
      const asked = Object.fromEntries(form ?? [])["line_items[0][price]"];
      if (asked !== undefined && this.refusedPrices.has(asked)) return { status: 400, body: { error: { type: "invalid_request_error", code: "resource_missing", param: "line_items[0][price]" } } };
      if (key !== undefined && this.byKey.has(key)) return this.byKey.get(key)!;
      this.n += 1;
      const id = CS(this.n);
      const session: Json = { id, object: "checkout.session", status: "open", client_secret: SECRET(this.n), url: null, form: Object.fromEntries(form ?? []), noSecret: false };
      this.sessions.set(id, session);
      // As Stripe answers an embedded checkout under Managed Payments.
      const answer = { status: 200, body: { id, object: "checkout.session", status: "open", ui_mode: "embedded_page", managed_payments: { enabled: true }, mode: "subscription", client_secret: session.client_secret, url: null, expires_at: Number(session.form.expires_at ?? 0), return_url: session.form.return_url ?? null } };
      if (key !== undefined) this.byKey.set(key, answer);
      return answer;
    }
    if (method === "GET" && parts[2] === "checkout" && parts[3] === "sessions" && parts.length === 5) {
      const s = this.sessions.get(parts[4]);
      return s === undefined
        ? { status: 404, body: { error: { code: "resource_missing" } } }
        : { status: 200, body: { id: s.id, object: "checkout.session", ui_mode: "embedded_page", managed_payments: { enabled: true }, status: s.status, client_secret: s.status === "open" && !s.noSecret ? s.client_secret : null, customer: s.customer ?? null, subscription: s.subscription ?? null, client_reference_id: s.form?.client_reference_id ?? null, metadata: metadataOf(s.form) } };
    }
    if (method === "POST" && parts[3] === "sessions" && parts[5] === "expire") {
      const s = this.sessions.get(parts[4]);
      if (s === undefined) return { status: 404, body: { error: { code: "resource_missing" } } };
      if (s.status !== "open") return { status: 400, body: { error: { type: "invalid_request_error" } } };
      s.status = "expired";
      return { status: 200, body: { id: parts[4], status: "expired" } };
    }
    if (method === "POST" && path === "/v1/billing_portal/sessions") return { status: 200, body: { id: "bps_1Uf75j0x7W4K5JLaW1rD2Mbc", object: "billing_portal.session", url: "https://billing.stripe.com/p/session/test_YWNjdF8xVWY3NTQweDdXNEs1SkxhLF9UZmZ0QjNjS0FQZQ0100ZJ1kW5aT" } };
    if (method === "GET" && path === "/v1/prices") {
      // The prices of the lookup keys asked for, active ones only when asked so, as Stripe lists them.
      const asked = (form ?? []).filter(([k]) => k === "lookup_keys[]").map(([, v]) => v);
      const activeOnly = (form ?? []).some(([k, v]) => k === "active" && v === "true");
      const data = asked.map((k) => this.keyed.get(k)).filter((p): p is Json => p !== undefined && (!activeOnly || p.active === true));
      return { status: 200, body: { object: "list", data, has_more: false, url: "/v1/prices" } };
    }
    if (method === "GET" && parts[2] === "prices") {
      const how = this.prices.get(parts[3]) ?? this.price;
      // A price of another id exists only when a test gives it facts (priceOverrides).
      if (how === "missing" || (parts[3] !== BILLING.priceId && parts[3] !== YEARLY_PRICE && parts[3] !== PERSONAL_PRICE && !this.priceOverrides.has(parts[3]))) return { status: 404, body: { error: { code: "resource_missing", type: "invalid_request_error" } } };
      if (how === "forbidden") return { status: 403, body: { error: { type: "invalid_request_error", code: "secret_key_required" } } };
      // As Stripe answers a price: the site's monthly one at 7.00 USD a month, the yearly one at 70.00 USD a year, the Personal one at 36.00 USD a year.
      const yearly = parts[3] === YEARLY_PRICE;
      const personal = parts[3] === PERSONAL_PRICE;
      const body: Json = { id: parts[3], object: "price", active: true, type: "recurring", product: personal ? PERSONAL_PRODUCT : ESSENTIALS_PRODUCT, currency: "usd", unit_amount: personal ? 3600 : yearly ? 7000 : 700, billing_scheme: "per_unit", recurring: { interval: yearly || personal ? "year" : "month", interval_count: 1, usage_type: "licensed" } };
      return { status: 200, body: { ...body, ...(this.priceOverrides.get(parts[3]) ?? {}) } };
    }
    if (method === "GET" && parts[2] === "subscriptions") {
      const s = this.subscriptions.get(parts[3]);
      // A copy, as an answer is: what Stripe does after it is never seen in it.
      return s === undefined ? { status: 404, body: { error: { code: "resource_missing" } } } : { status: 200, body: JSON.parse(JSON.stringify(s)) };
    }
    if (method === "POST" && path === "/v1/invoices/create_preview") {
      // As the sandbox answered on 2026-12-10 (API 2026-11-18.endive): the anchor as a plain string is "Invalid object",
      // and a proration date beside the anchor is refused.
      const f = Object.fromEntries(form ?? []);
      if (f["subscription_details[billing_cycle_anchor]"] !== undefined) return { status: 400, body: { error: { type: "invalid_request_error", message: "Invalid object", param: "subscription_details[billing_cycle_anchor]" } } };
      if (f["subscription_details[billing_cycle_anchor][type]"] !== undefined && f["subscription_details[proration_date]"] !== undefined) return { status: 400, body: { error: { type: "invalid_request_error", message: "You cannot specify `proration_date` when `billing_cycle_anchor=now`", param: "subscription_details[proration_date]" } } };
      // With the subscription alone, while a schedule's next phase resets the anchor: the day's invoice (2026-12-11, b).
      const sched = f.subscription !== undefined && Object.keys(f).length === 1 ? this.schedules.get(this.subscriptions.get(f.subscription)?.schedule) : undefined;
      const next = sched?.phases?.[1];
      if (next !== undefined && next.billing_cycle_anchor === "phase_start") {
        const price = next.items[0].price;
        const amount = price === PERSONAL_PRICE ? 3600 : price === YEARLY_PRICE ? 7000 : 700;
        // As the sandbox answered (2026-12-11, k): created at the day's moment, one line, no proration.
        return { status: 200, body: { object: "invoice", created: Number(next.start_date), currency: "usd", amount_due: amount, subtotal: amount, total: amount, lines: { object: "list", has_more: false, data: [{ amount, pricing: { price_details: { price } }, parent: { type: "subscription_item_details", subscription_item_details: { proration: false } } }] } } };
      }
      // As the sandbox answered (2026-12-11, m): a proration date before the current period's start is refused.
      const pinned = f["subscription_details[proration_date]"];
      const subOfPreview = f.subscription === undefined ? undefined : this.subscriptions.get(f.subscription);
      const periodStart = subOfPreview?.items?.data?.[0]?.current_period_start;
      if (pinned !== undefined && typeof periodStart === "number" && Number(pinned) < periodStart) {
        return { status: 400, body: { error: { type: "invalid_request_error", message: `Cannot specify proration date outside of current subscription period or current phase. The value should be between ${periodStart} and ${subOfPreview?.items?.data?.[0]?.current_period_end}.`, param: "subscription_details[proration_date]" } } };
      }
      return this.preview === null ? { status: 400, body: { error: { type: "invalid_request_error" } } } : { status: 200, body: { created: Math.floor((this.clock() + this.skewMs) / 1000), ...JSON.parse(JSON.stringify(this.preview)) } };
    }
    if (method === "POST" && parts[2] === "invoices" && parts.length === 4) {
      // An invoice's settings (auto_advance) changed.
      const i = this.invoices.get(parts[3]);
      if (i === undefined) return { status: 404, body: { error: { code: "resource_missing" } } };
      const f = Object.fromEntries(form ?? []);
      if (f.auto_advance !== undefined) i.auto_advance = f.auto_advance === "true";
      return { status: 200, body: i };
    }
    if (method === "DELETE" && parts[2] === "invoices" && parts.length === 4) {
      const i = this.invoices.get(parts[3]);
      if (i === undefined) return { status: 404, body: { error: { code: "resource_missing" } } };
      if (i.status !== "draft") return { status: 400, body: { error: { type: "invalid_request_error" } } };
      this.invoices.delete(parts[3]);
      return { status: 200, body: { id: parts[3], object: "invoice", deleted: true } };
    }
    if (method === "POST" && parts[2] === "subscriptions" && parts.length === 4) return this.changeSubscription(parts[3], form ?? [], key);
    if (method === "GET" && parts[2] === "payment_intents" && parts.length === 4) {
      const pi = this.paymentIntents.get(parts[3]);
      return pi === undefined ? { status: 404, body: { error: { code: "resource_missing" } } } : { status: 200, body: { ...pi } };
    }
    if (method === "GET" && parts[2] === "customers" && parts.length === 4) {
      if (this.customersForbidden) return { status: 403, body: { error: { type: "invalid_request_error", code: "secret_key_required" } } };
      return { status: 200, body: { id: parts[3], object: "customer", invoice_settings: { default_payment_method: this.customerCards.get(parts[3]) ?? null } } };
    }
    if (method === "POST" && parts[2] === "customers" && parts[4] === "balance_transactions") {
      if (key !== undefined && this.balanceByKey.has(key)) return this.balanceByKey.get(key)!;
      if (this.balanceDown) return { status: 500, body: { error: { type: "api_error" } } };
      const f = Object.fromEntries(form ?? []);
      const t: Json = { id: `cbtxn_${this.balanceTransactions.length + 1}fake`, object: "customer_balance_transaction", customer: parts[3], amount: Number(f.amount), currency: f.currency, metadata: { plan_change: f["metadata[plan_change]"] ?? null }, created: Math.floor((this.clock() + this.skewMs) / 1000) };
      this.balanceTransactions.push(t);
      const answer = { status: 200, body: t };
      if (key !== undefined) this.balanceByKey.set(key, answer);
      return answer;
    }
    if (method === "GET" && parts[2] === "customers" && parts[4] === "balance_transactions") {
      const data = this.balanceTransactions.filter((t) => t.customer === parts[3]).slice().reverse().slice(0, Number(Object.fromEntries(form ?? []).limit ?? 10));
      return { status: 200, body: { object: "list", data, has_more: false } };
    }
    if (method === "GET" && parts[2] === "invoices" && parts.length === 4) {
      const i = this.invoices.get(parts[3]);
      return i === undefined ? { status: 404, body: { error: { code: "resource_missing" } } } : { status: 200, body: i };
    }
    if (parts[2] === "subscription_schedules") return this.scheduleCall(method, parts, form ?? [], key);
    if (method === "DELETE" && parts[2] === "subscriptions") {
      const s = this.subscriptions.get(parts[3]);
      if (s === undefined) return { status: 404, body: { error: { code: "resource_missing" } } };
      if (typeof s.schedule === "string") {
        const sch = this.schedules.get(s.schedule);
        if (sch !== undefined) sch.status = "canceled";
        s.schedule = null;
      }
      s.status = "canceled";
      s.ended_at = s.ended_at ?? 1_800_000_000;
      return { status: 200, body: s };
    }
    if (method === "GET" && path === "/v1/invoices") {
      const q = Object.fromEntries(form ?? []);
      // As Stripe lists them (API 2025 and later): newest first, the subscription under parent.subscription_details,
      // `limit` (default 10) and `starting_after` honoured, `has_more` said.
      const after = q["created[gte]"] === undefined ? null : Number(q["created[gte]"]);
      const before = q["created[lte]"] === undefined ? null : Number(q["created[lte]"]);
      const free = this.invoiceListIgnoresFilters;
      let all = [...this.invoices.values()]
        .filter((i) => (free || q.subscription === undefined || invoiceSub(i) === q.subscription) && (free || q.customer === undefined || i.customer === q.customer) && (q.status === undefined || i.status === q.status) && (after === null || Number(i.created ?? 0) >= after) && (before === null || Number(i.created ?? 0) <= before))
        .sort((a, b) => Number(b.created ?? 0) - Number(a.created ?? 0) || (a.id < b.id ? 1 : -1));
      if (q.starting_after !== undefined) all = all.slice(all.findIndex((i) => i.id === q.starting_after) + 1);
      const limit = Number(q.limit ?? 10);
      return { status: 200, body: { object: "list", data: all.slice(0, limit), has_more: all.length > limit, url: "/v1/invoices" } };
    }
    if (method === "POST" && parts[2] === "invoices" && parts[4] === "void") {
      if (this.voidDown) return { status: 500, body: { error: { type: "api_error" } } };
      const i = this.invoices.get(parts[3]);
      if (i === undefined) return { status: 404, body: { error: { code: "resource_missing" } } };
      if (i.status !== "open" || this.voidRefused.has(i.id)) return { status: 400, body: { error: { type: "invalid_request_error" } } };
      i.status = "void";
      const owner = this.subscriptions.get(invoiceSub(i) ?? "");
      if (this.voidClearsPending && owner !== undefined && i.billing_reason === "subscription_update") {
        owner.pending_update = null;
        delete owner.pendingPrice;
      }
      return { status: 200, body: i };
    }
    if (method === "GET" && parts[2] === "charges") {
      const c = this.charges.get(parts[3]);
      return c === undefined ? { status: 404, body: { error: { code: "resource_missing" } } } : { status: 200, body: c };
    }
    return { status: 404, body: { error: { code: "resource_missing" } } };
  }

  /** Plan 14 step 3: the subscription schedule calls (see `schedules`). */
  private scheduleCall(method: string, parts: string[], form: StripeForm, key?: string): StripeAnswer {
    const missing = { status: 404, body: { error: { code: "resource_missing" } } };
    const bad = (message: string) => ({ status: 400, body: { error: { type: "invalid_request_error", message } } });
    const f = Object.fromEntries(form);
    const keyed = (answer: StripeAnswer) => answer;
    void key;
    if (method === "POST" && parts.length === 3) {
      const subId = f.from_subscription;
      if (subId === undefined) return bad("from_subscription is required here");
      if (Object.keys(f).length !== 1) return bad("You cannot set other parameters with from_subscription");
      const sub = this.subscriptions.get(subId);
      if (sub === undefined) return missing;
      if (typeof sub.schedule === "string") return bad("This subscription is already attached to a schedule");
      if (sub.status !== "active" && sub.status !== "trialing" && sub.status !== "past_due") return bad("The subscription is not active");
      this.n += 1;
      const id = `sub_sched_1Fake${this.n}aaaaaaaaaaaa`;
      const item = sub.items.data[0];
      const price = typeof item.price === "string" ? item.price : item.price.id;
      const end = Number(item.current_period_end);
      const start = Number(item.current_period_start ?? end - 365 * 86_400);
      // Phase 0 as the sandbox answered it (2026-12-11, g): automatic tax with Stripe's liability, the discounts, default
      // tax rates and metadata (empty when the subscription has none), the price as a string id.
      const carried: Json = {
        automatic_tax: { enabled: true, liability: { type: "stripe" } },
        discounts: Array.isArray(sub.discounts) ? sub.discounts.map((d: unknown) => ({ coupon: null, discount: typeof d === "string" ? d : (d as Json).id, promotion_code: null })) : [],
        default_tax_rates: Array.isArray(sub.default_tax_rates) ? JSON.parse(JSON.stringify(sub.default_tax_rates)) : [],
        metadata: sub.metadata !== undefined && sub.metadata !== null ? { ...sub.metadata } : {},
      };
      const sch: Json = { id, object: "subscription_schedule", created: Math.floor(this.clock() / 1000), status: "active", subscription: subId, customer: sub.customer, end_behavior: "release", current_phase: { start_date: start, end_date: end }, phases: [{ start_date: start, end_date: end, items: [{ price, quantity: 1 }], ...carried }] };
      this.schedules.set(id, sch);
      sub.schedule = id;
      return keyed({ status: 200, body: JSON.parse(JSON.stringify(sch)) });
    }
    const sch = this.schedules.get(parts[3]);
    if (sch === undefined) return missing;
    if (method === "GET" && parts.length === 4) return { status: 200, body: JSON.parse(JSON.stringify(sch)) };
    if (method === "POST" && parts.length === 5 && parts[4] === "release") {
      if (sch.status !== "active" && sch.status !== "not_started") return bad("You cannot release a schedule that is not active");
      sch.status = "released";
      sch.released_subscription = sch.subscription;
      const sub = this.subscriptions.get(sch.subscription);
      if (sub !== undefined && sub.schedule === sch.id) sub.schedule = null;
      return keyed({ status: 200, body: JSON.parse(JSON.stringify(sch)) });
    }
    if (method === "POST" && parts.length === 4) {
      if (sch.status !== "active" && sch.status !== "not_started") return bad("You cannot update a schedule that is not active");
      const phases: Json[] = [];
      for (let i = 0; f[`phases[${i}][items][0][price]`] !== undefined; i++) {
        const quantity = f[`phases[${i}][items][0][quantity]`];
        phases.push({ price: f[`phases[${i}][items][0][price]`], quantity: quantity === undefined ? 1 : Number(quantity), start_date: f[`phases[${i}][start_date]`], end_date: f[`phases[${i}][end_date]`], durationUnit: f[`phases[${i}][duration][interval]`], durationCount: f[`phases[${i}][duration][interval_count]`], proration_behavior: f[`phases[${i}][proration_behavior]`], billing_cycle_anchor: f[`phases[${i}][billing_cycle_anchor]`] });
      }
      // As the sandbox answered (2026-12-11, a): iterations is no parameter of this API version; duration is.
      if (Object.keys(f).some((k) => /^phases\[\d+\]\[iterations\]$/.test(k))) return bad("Received unknown parameter: phases[iterations]");
      const known = new Set(["end_behavior", "proration_behavior"]);
      for (const k of Object.keys(f)) if (!k.startsWith("phases[") && !known.has(k)) return bad(`Received unknown parameter: ${k}`);
      if (phases.length === 0) return bad("phases is required");
      if (Number(phases[0]!.start_date) !== Number(sch.phases[0].start_date)) return bad("You cannot change the start date of the current phase");
      for (const [i, ph] of phases.entries()) {
        if (i < phases.length - 1 && ph.end_date === undefined && ph.durationUnit === undefined) return bad(`phases[${i}] needs an end_date or a duration`);
        if (i === phases.length - 1 && f.end_behavior !== "cancel" && ph.end_date === undefined && ph.durationUnit === undefined) return bad(`phases[${i}] needs an end_date or a duration`);
      }
      const firstEnd = Number(phases[0]!.end_date ?? 0);
      sch.end_behavior = f.end_behavior ?? sch.end_behavior;
      sch.phases = phases.map((ph, i) => {
        const start = i === 0 ? Number(sch.phases[0].start_date) : firstEnd;
        const days = ph.durationUnit === "year" ? 365 : ph.durationUnit === "month" ? 31 : 0;
        const end = ph.end_date !== undefined ? Number(ph.end_date) : ph.durationUnit !== undefined ? start + Number(ph.durationCount ?? 1) * days * 86_400 : null;
        return { start_date: start, end_date: end, items: [{ price: ph.price, quantity: ph.quantity }], automatic_tax: { enabled: true, liability: { type: "stripe" } }, ...(ph.proration_behavior === undefined ? {} : { proration_behavior: ph.proration_behavior }), ...(ph.billing_cycle_anchor === undefined ? {} : { billing_cycle_anchor: ph.billing_cycle_anchor }) };
      });
      return keyed({ status: 200, body: JSON.parse(JSON.stringify(sch)) });
    }
    return missing;
  }

  /** Plan 14 step 3: the schedule's next phase begins (the day of the move): the subscription takes its price, and a new period starts. */
  applyScheduleOn(sub: string): void {
    const s = this.subscriptions.get(sub)!;
    const sch = this.schedules.get(s.schedule)!;
    const next = sch.phases[1];
    const now = Math.floor(this.clock() / 1000);
    const was = typeof s.items.data[0].price === "string" ? s.items.data[0].price : s.items.data[0].price?.id;
    const wasYearly = was === YEARLY_PRICE || was === PERSONAL_PRICE;
    this.applyPrice(s, next.items[0].price);
    if (next.billing_cycle_anchor === "phase_start") {
      // As the sandbox showed (2026-12-11, b, c): one invoice of exactly the new price, paid, tagged subscription_update,
      // its period a year from that day, and the subscription's anchor that day.
      this.n += 1;
      const id = `in_1Changeover${this.n}aaaaaaaaaaaaaaa`;
      const price = next.items[0].price;
      const amount = price === PERSONAL_PRICE ? 3600 : price === YEARLY_PRICE ? 7000 : 700;
      this.invoices.set(id, { id, object: "invoice", customer: s.customer, parent: { type: "subscription_details", subscription_details: { subscription: s.id } }, billing_reason: "subscription_update", amount_due: amount, amount_paid: amount, total: amount, subtotal: amount, currency: "usd", status: "paid", created: now, automatic_tax: { enabled: true, status: "complete" }, lines: { object: "list", has_more: false, data: [{ amount, pricing: { price_details: { price } }, parent: { type: "subscription_item_details", subscription_item_details: { proration: false } }, period: { start: now, end: now + 365 * 86_400 } }] } });
      s.latest_invoice = id;
      s.billing_cycle_anchor = now;
    } else if (!wasYearly) {
      // Without the anchor reset, from a monthly price: nothing charged, the period stretched a year from the old start.
      s.items.data[0].current_period_end = Number(sch.phases[0].start_date) + 365 * 86_400;
    }
    // The schedule keeps its two phases and stays active; its current phase is the new one (e).
    sch.current_phase = { start_date: next.start_date, end_date: next.end_date };
  }

  /** Plan 14: a change of a subscription's price, as Stripe makes it with pending_if_incomplete (see `change`). */
  private changeSubscription(id: string, form: StripeForm, key?: string): StripeAnswer {
    if (key !== undefined && this.changeByKey.has(key)) return this.changeByKey.get(key)!;
    if (this.refuseChange) return { status: 400, body: { error: { type: "invalid_request_error", code: "parameter_invalid" } } };
    const s = this.subscriptions.get(id);
    if (s === undefined) return { status: 404, body: { error: { code: "resource_missing" } } };
    const f = Object.fromEntries(form);
    const target = f["items[0][price]"];
    // As the sandbox answered (2026-12-11, h): cancelling behaviour is the schedule's while one manages the subscription.
    if (f.cancel_at_period_end !== undefined && typeof s.schedule === "string") return { status: 400, body: { error: { type: "invalid_request_error", message: "The subscription is managed by the subscription schedule, and updating any cancelation behavior directly is not allowed. Please update the schedule instead." } } };
    // As the sandbox answered the change (2026-12-10): the anchor as a plain string is refused (an object with a `type`
    // field is expected), and an expand deeper than four levels is refused.
    if (f.billing_cycle_anchor !== undefined) return { status: 400, body: { error: { type: "invalid_request_error", message: "expected an object with a `type` field", param: "billing_cycle_anchor" } } };
    if (form.some(([k, v]) => k === "expand[]" && v.split(".").filter((p) => p !== "data").length > 3)) return { status: 400, body: { error: { type: "invalid_request_error", message: "You cannot expand more than 4 levels of a property" } } };
    // The anchor reset and a proration date together are refused on the preview (sandbox, 2026-12-10); taken to be so here too.
    if (f.proration_date !== undefined && Object.keys(f).some((k) => k.startsWith("billing_cycle_anchor"))) return { status: 400, body: { error: { type: "invalid_request_error", param: "proration_date" } } };
    if (f["items[0][id]"] !== s.items.data[0].id || target === undefined) return { status: 400, body: { error: { type: "invalid_request_error", param: "items" } } };
    this.changesMade += 1;
    this.n += 1;
    const invoiceId = `in_1Change${this.n}aaaaaaaaaaaaaaaaaa`;
    const due = Number(this.preview?.amount_due ?? 0) + (this.change === "more" || this.change === "more_bank" ? 100 : 0);
    const now = Math.floor((this.clock() + this.skewMs) / 1000);
    const invoice: Json = { id: invoiceId, object: "invoice", customer: s.customer, parent: { type: "subscription_details", subscription_details: { subscription: id } }, billing_reason: "subscription_update", amount_due: due, amount_paid: 0, currency: "usd", status: "open", created: now, hosted_invoice_url: `https://invoice.stripe.com/i/acct_1Fake/test_${invoiceId}`, auto_advance: true };
    let answer: StripeAnswer;
    if (this.change === "paid" || this.change === "credit" || this.change === "more") {
      Object.assign(invoice, { status: "paid", amount_paid: due });
      this.applyPrice(s, target);
      s.pending_update = null;
      s.latest_invoice = invoiceId;
      this.invoices.set(invoiceId, invoice);
      this.paymentIntents.set(`pi_1Fake${this.n}`, { id: `pi_1Fake${this.n}`, object: "payment_intent", status: "succeeded" });
      answer = { status: 200, body: { ...JSON.parse(JSON.stringify(s)), latest_invoice: { ...invoice, payments: { object: "list", data: [{ status: "paid", payment: { type: "payment_intent", payment_intent: `pi_1Fake${this.n}` } }] } } } };
    } else if (this.change === "card_error") {
      s.pending_update = { expires_at: now + 23 * 3600, subscription_items: [{ id: s.items.data[0].id, price: target }] };
      s.pendingPrice = target;
      this.invoices.set(invoiceId, invoice);
      answer = { status: 402, body: { error: { type: "card_error", code: "card_declined" } } };
    } else {
      s.pending_update = { expires_at: now + 23 * 3600, subscription_items: [{ id: s.items.data[0].id, price: target }] };
      s.pendingPrice = target;
      this.invoices.set(invoiceId, invoice);
      const status = this.change === "bank" || this.change === "more_bank" ? "requires_action" : this.change === "processing" ? "processing" : "requires_payment_method";
      this.paymentIntents.set(`pi_1Fake${this.n}`, { id: `pi_1Fake${this.n}`, object: "payment_intent", status });
      answer = { status: 200, body: { ...JSON.parse(JSON.stringify(s)), latest_invoice: { ...invoice, payments: { object: "list", data: [{ status: "open", payment: { type: "payment_intent", payment_intent: `pi_1Fake${this.n}` } }] } } } };
    }
    if (key !== undefined) this.changeByKey.set(key, answer);
    return answer;
  }

  private applyPrice(s: Json, price: string): void {
    const yearly = price === YEARLY_PRICE || price === PERSONAL_PRICE;
    s.items.data[0].price = priceObject(price);
    s.items.data[0].current_period_end = Math.floor(this.clock() / 1000) + (yearly ? 365 : 31) * 86_400;
  }

  /** Plan 14: the bank approved and the subscriber paid the change's invoice on Stripe's page: Stripe applies the pending update. */
  payInvoice(id: string): void {
    const i = this.invoices.get(id)!;
    // A void invoice can never be paid, as at Stripe.
    if (i.status !== "open") throw new Error(`invoice ${id} is ${i.status}, not payable`);
    i.status = "paid";
    i.amount_paid = i.amount_due;
    const s = this.subscriptions.get(invoiceSub(i) ?? "");
    if (s !== undefined && s.pending_update !== null && s.pending_update !== undefined) {
      this.applyPrice(s, s.pendingPrice);
      s.pending_update = null;
      delete s.pendingPrice;
    }
  }

  /** Plan 14: Stripe's pending update lapsed (about 23 hours): discarded, the subscription as it was; its invoice left open (the worst case). */
  lapsePending(sub: string): void {
    const s = this.subscriptions.get(sub)!;
    s.pending_update = null;
    delete s.pendingPrice;
  }

  /** Plan 14: the subscription's default payment method, a card, expanded as Stripe gives it. */
  card(sub: string, brand: string, last4: string): void {
    // Another card is another payment method: its own id.
    this.subscriptions.get(sub)!.default_payment_method = { id: last4 === "4242" ? REAL.paymentMethod : `pm_1Card${last4}aaaaaaaaaaaaaaa`, object: "payment_method", type: "card", card: { brand, display_brand: brand, last4, exp_month: 12, exp_year: 2030 } };
  }

  /** Puts a subscription as Stripe would answer it. Times in seconds, as Stripe gives them. */
  subscription(id: string, customer: string, status: string, more: { periodEnd?: number; cancelAt?: number | null; cancelAtPeriodEnd?: boolean; endedAt?: number | null; price?: string | { id: string } | { id: string; interval: "month" | "year"; amount: number | null; lookupKey?: string | null; product?: string } } = {}): void {
    this.subscriptions.set(id, {
      id,
      object: "subscription",
      customer,
      status,
      cancel_at: more.cancelAt ?? null,
      cancel_at_period_end: more.cancelAtPeriodEnd ?? false,
      canceled_at: more.cancelAt != null ? 1_800_000_000 : null,
      cancellation_details: more.cancelAt != null ? { reason: "cancellation_requested" } : { reason: null },
      ended_at: more.endedAt ?? null,
      // As the sandbox's subscriptions are: Stripe collects the tax (Managed Payments), flexible billing.
      automatic_tax: { enabled: true, liability: { type: "stripe" } },
      billing_mode: { type: "flexible" },
      latest_invoice: REAL.invoice,
      pending_update: null,
      default_payment_method: null,
      // With `price` (0.1.76) the item names its price, as Stripe's does: an object (or its id, to check both are read).
      schedule: null,
      items: { object: "list", data: [{ id: "si_TfftB3cKAPe0Zr", object: "subscription_item", current_period_end: more.periodEnd ?? 1_900_000_000, ...(more.price === undefined ? {} : { price: priceObject(more.price) }) }] },
    });
  }

  /**
   * Gives a price this lookup key, as the owner does in Stripe (and moves the key to it from any
   * price that had it): an active recurring price of `amount` in USD cents, one `interval` at a time.
   */
  keyPrice(lookupKey: string, id: string, amount: number, interval: "month" | "year", more: Json = {}): void {
    this.keyed.set(lookupKey, { id, object: "price", active: true, type: "recurring", lookup_key: lookupKey, product: lookupKey.includes("personal") ? PERSONAL_PRODUCT : ESSENTIALS_PRODUCT, currency: "usd", unit_amount: amount, billing_scheme: "per_unit", recurring: { interval, interval_count: 1, usage_type: "licensed" }, ...more });
  }

  /** Puts an invoice of a subscription as Stripe would list it. */
  invoice(id: string, subscription: string, status: "open" | "paid" | "void" | "draft"): void {
    // As the sandbox showed (2026-11-24): after a cancel for non-payment the failed renewal stays
    // open, with an amount still due and no automatic collection.
    const customer = this.subscriptions.get(subscription)?.customer ?? null;
    this.invoices.set(id, { id, object: "invoice", customer, parent: { type: "subscription_details", subscription_details: { subscription } }, status, amount_remaining: status === "open" ? 700 : 0, auto_advance: status === "open" ? false : null, created: 1 });
  }

  /** Marks a checkout paid at Stripe, as a completed one is. */
  complete(id: string, customer: string, subscription: string): void {
    const s = this.sessions.get(id)!;
    Object.assign(s, { status: "complete", customer, subscription });
  }

  /** The calls to one path. */
  to(path: string): StripeCall[] {
    return this.calls.filter((c) => c.path === path);
  }
}

/**
 * A subscription item's price as the fake answers it: an id alone ({ id }) as its id; a known id as
 * Stripe's object with its period (and, for the site's three fake prices, its amount); one with
 * `interval` and `amount` as Stripe's object of exactly those facts, to stand for a price the
 * settings do not name.
 */
function priceObject(price: string | { id: string } | { id: string; interval: "month" | "year"; amount: number | null; lookupKey?: string | null; product?: string }): unknown {
  if (typeof price !== "string") {
    if (!("interval" in price)) return price.id;
    // With `lookupKey` the price carries that key (or none, null), as a price object always says.
    return { id: price.id, object: "price", currency: "usd", unit_amount: price.amount, recurring: { interval: price.interval, interval_count: 1 }, ...(price.lookupKey === undefined ? {} : { lookup_key: price.lookupKey }), ...(price.product === undefined ? {} : { product: price.product }) };
  }
  const amount = price === BILLING.priceId ? 700 : price === YEARLY_PRICE ? 7000 : price === PERSONAL_PRICE ? 3600 : undefined;
  return { id: price, object: "price", ...(amount === undefined ? {} : { currency: "usd", unit_amount: amount, product: price === PERSONAL_PRICE ? PERSONAL_PRODUCT : ESSENTIALS_PRODUCT }), recurring: { interval: price === YEARLY_PRICE || price === PERSONAL_PRICE ? "year" : "month" } };
}

/**
 * Plan 14: a preview of a change as Stripe's create_preview answers it (API 2026-04-22.dahlia): the new plan's line
 * for `price` over its period, a credit line for the unused part of `from`, the amount due, the total, the starting
 * balance and, when given, tax. Times in seconds.
 */
export function previewOf(o: { price: string; from: string; plus: number; minus: number; due: number; total?: number; start: number; end: number; startingBalance?: number; tax?: number; extraLine?: Json }): Json {
  const total = o.total ?? o.plus - o.minus + (o.tax ?? 0);
  const lines: Json[] = [
    { id: "il_tmp_unused", object: "line_item", amount: -o.minus, currency: "usd", description: "Unused time", period: { start: o.start, end: o.start + 100 }, parent: { type: "subscription_item_details", subscription_item_details: { proration: true, subscription_item: "si_TfftB3cKAPe0Zr" } }, pricing: { type: "price_details", price_details: { price: o.from, product: PERSONAL_PRODUCT } } },
    { id: "il_tmp_new", object: "line_item", amount: o.plus, currency: "usd", description: "New plan", period: { start: o.start, end: o.end }, parent: { type: "subscription_item_details", subscription_item_details: { proration: false, subscription_item: "si_TfftB3cKAPe0Zr" } }, pricing: { type: "price_details", price_details: { price: o.price, product: ESSENTIALS_PRODUCT } } },
  ];
  if (o.extraLine !== undefined) lines.push(o.extraLine);
  return {
    object: "invoice",
    currency: "usd",
    amount_due: o.due,
    total,
    subtotal: o.plus - o.minus,
    starting_balance: o.startingBalance ?? 0,
    ending_balance: null,
    total_taxes: o.tax === undefined ? [] : [{ amount: o.tax, tax_behavior: "exclusive" }],
    lines: { object: "list", data: lines, has_more: false },
  };
}

/** The subscription an invoice is of, as Stripe gives it now (parent.subscription_details.subscription), else the old top-level field. */
export function invoiceSub(i: Json): string | undefined {
  return i.parent?.subscription_details?.subscription ?? i.subscription;
}

/** Deps with billing on and a fresh fake Stripe. */
export function withBilling(deps: Deps, billing: BillingSettings = BILLING): FakeStripe {
  const stripe = new FakeStripe();
  // Billing needs the app's own https address for Stripe's return address (never the request's Host).
  const own = (deps.config.hosts ?? null) !== null || typeof deps.config.siteHost === "string" ? {} : { siteHost: "tours.example.com" };
  deps.config = { ...deps.config, ...own, billing };
  deps.stripe = stripe;
  stripe.clock = () => deps.now();
  return stripe;
}

function hex(bytes: ArrayBuffer): string {
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

/** The v1 signature Stripe would send for this body at time `t` (seconds). */
export async function v1Of(secret: string, t: number, body: string): Promise<string> {
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return hex(await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(`${t}.${body}`)));
}

let eventN = 0;
/** A Stripe event of this type around this object, with a fresh id unless one is given. */
export function eventOf(type: string, object: Json, id?: string): Json {
  eventN += 1;
  // 28 characters, evt_1 and letters and digits, as Stripe's event ids are.
  return { id: id ?? `evt_1Uf7${letters(`evt${Date.now()}_${eventN}`, 20)}`, object: "event", api_version: "2026-04-22.dahlia", type, data: { object } };
}

/** Sends a notice to the listener, signed with the fake secret at `deps.now()` unless told otherwise. */
export async function notify(deps: Deps, event: Json | string, opts: { header?: string; t?: number; secret?: string } = {}): Promise<Call> {
  const body = typeof event === "string" ? event : JSON.stringify(event);
  const t = opts.t ?? Math.floor(deps.now() / 1000);
  const header = opts.header ?? `t=${t},v1=${await v1Of(opts.secret ?? BILLING.webhookSecret, t, body)}`;
  return send(deps, "POST", "/api/v1/billing/webhook", { body, headers: { "content-type": "application/json", "stripe-signature": header } });
}

/** A signed-in session of this account, as the site's own page sends a request. */
export async function sessionOf(deps: Deps, userId: string): Promise<{ headers: Record<string, string>; secret: string }> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), null, null);
  if (made === null) throw new Error("no session");
  return { secret: made.secret, headers: { cookie: `${SESSION_COOKIE}=${made.secret}`, "x-csrf-token": await csrfFor(made.secret), origin: ORIGIN, "sec-fetch-site": "same-origin" } };
}
