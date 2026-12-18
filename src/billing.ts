// Billing's routes (0.1.57, Plan 2l items 4 to 6): the workspace's billing state for the
// dashboard, Subscribe (an embedded Stripe Checkout Session), Manage subscription (a customer
// portal session), and the listener for Stripe's signed notices. The rules (who has which
// allowance, who is read-only) are src/billing-rules.ts; the screens are src/dash/billing.ts.
//
// None of these routes exists unless billing is configured (billingConfigured): without the
// three settings `billingRoutes` registers nothing, so each answers the app's own 404 as any
// path that never existed, on every address.
//
// Data isolation:
// - The three dashboard routes take a signed-in session alone (never a token, so never a
//   connected computer) and act on the session's own workspace; nothing in a request names one.
//   Those that ask Stripe are counted per workspace (LIMITS_BILLING, src/rate.ts).
// - The listener is the one write that takes no credential. It reads the raw body with a bound
//   before anything else, accepts nothing without a valid Stripe-Signature, and finds a workspace
//   only through ids the platform itself stored: a completed checkout by the checkout's id in
//   stripe_checkout, written for the workspace before its client secret was handed out
//   (client_reference_id must match, as a cross-check only); every later notice by the Stripe
//   customer or subscription id on the workspace's own record. Nothing else says who paid.
//
// Money:
// - For any notice that could change access the state is read back from Stripe (GET
//   /v1/subscriptions/<id>) and stored as Stripe says it now. Every such write is conditional on
//   the record still being exactly what the handler read before asking Stripe: a handler whose
//   read went stale meanwhile changes nothing, records nothing and answers 500, so Stripe's
//   retry reads again. A read that fails does the same. A subscription Stripe no longer has
//   (404 resource_missing, after a data-deletion request) is stored as ended now.
// - A subscription notice for a subscription not linked yet, while a checkout is pending, is
//   answered 500 so it comes back after the checkout's notice linked it.
// - A stored checkout is replaced only once Stripe confirms it expired; one Stripe says is paid
//   is linked instead, never replaced; any other answer makes no new checkout.
// - A live status whose stored period ended more than STALE_MS ago is read back before it is
//   trusted; while it cannot be, the workspace is read-only for writes (nothing is taken down).
//
// Nothing from Stripe's body is rendered, logged or put in an answer; no key, secret, signature
// or client secret is ever logged or put in an error or an address. The audit record holds the
// workspace's id and short words only (src/audit.ts refuses anything else).
import type { Hono } from "hono";
import { actorNameOf, auditStatement, newAuditId, recordableWord } from "./audit.ts";
import { constantTimeEqual, requireAuth } from "./auth.ts";
import {
  BILLING_COLUMNS_SQL,
  NO_PAID,
  PAID_COLUMNS_SQL,
  type PaidRow,
  billingColumnsSql,
  trialEndToo,
  LINKS_GRACE_MS,
  LOOKUP_KEYS,
  PLAN_INTERVAL,
  REMOVAL_MS,
  RETURN_PATH,
  STRIPE_STATUSES,
  CONFIRMED_FOR_MS,
  HEAL_EVERY_MS,
  PLANS,
  billingConfigured,
  planNameOf,
  planOfPriceIn,
  plansOnSale,
  paidWords,
  testKeys,
  type Plan,
  type BillingSettings,
  isEnded,
  isFinal,
  isLive,
  isReadOnly,
  standingOf,
  GRANT_AS_PLAN,
  freePlanEndedAtOf,
  grantOf,
  grantedPlanNameOf,
  planInForceOf,
  type BillingRow,
  type Standing,
} from "./billing-rules.ts";
import { apiError, json, readCapped } from "./http.ts";
import { DORMANT_MS, ONE_ACCOUNT_SQL, SWEEP_ACTOR, clockOf, dormantClockOf, isBeforeContentRemoved, planOf, removalDayOf, staleCycle } from "./removal-rules.ts";
import { DORMANT_WARNINGS_JSON_SQL, WARNINGS_JSON_SQL, emailSha256, warningsOf } from "./removal-store.ts";
import { linkOrigin } from "./mail.ts";
import { isNotNullViolation, isUniqueViolation, type Deps, type Stmt } from "./ports.ts";
import { LIMITS_BILLING, hitLimit, workspaceKey } from "./rate.ts";
import type { StripeForm } from "./stripe.ts";
import { SUBREQUEST_BUDGET } from "./budget.ts";
import { cachedPrices, isBeforePaid, lastKnownPrices, plansKnown, pricesOf, productOf, refreshSoon } from "./billing-prices.ts";
import { DOWN_CLAIMS_SQL, DOWN_CLAIM_STALE_MS, DOWN_CLOSE_MS, DOWN_OPEN_STATES, DROPPED_KEEP_MS, attachedOf, blocksMoves, checkingOf, downNext, downNonce, downOf, downOutcomeRow, droppedOf, heldOf, releaseKey, releaseSchedule, scheduledOf, writeDown } from "./plan-change-down-rules.ts";
import { OPEN_CHANGES_SQL, OPEN_STATES, CLEAR_DECIDED_SQL, DECIDED_KEEP_MS, RECHECK_MS, isBeforePlanChange, movesOffered, readChange, recordOf, settleAfterNotice, voidChangeInvoice, type SubFacts } from "./plan-change-rules.ts";
import { usageOf } from "./usage.ts";
import { COLOR_TOKENS } from "./brand-tokens.ts";

/** The paths of billing's routes. */
export const BILLING_PATHS = {
  state: "/api/v1/billing",
  checkout: "/api/v1/billing/checkout",
  portal: "/api/v1/billing/portal",
  listener: "/api/v1/billing/webhook",
} as const;

/** The most bytes the listener reads of a notice. Stripe's notices are a few kilobytes; a larger body is refused unread. */
export const LISTENER_MAX_BYTES = 262_144;
/** How far a notice's signed time may be from now, either way, in seconds (Stripe's own default). */
export const SIGNATURE_TOLERANCE_S = 300;
/**
 * How long a checkout lives at Stripe (`expires_at`), in seconds, from the start of the minute it
 * is made in (so two presses in one minute send one key): at least 32 minutes from the moment it
 * is made, so Stripe's shortest, 30 minutes, holds with room for a clock that is behind.
 */
export const CHECKOUT_LIFE_S = 33 * 60;
/** A stored checkout is offered again only while at least this much of its life is left. */
export const CHECKOUT_REUSE_MARGIN_MS = 5 * 60 * 1000;
/** The most rows of billing problems the admin's summary lists. */
export const BILLING_PROBLEMS_LISTED = 20;

/** The listener's one answer to anything it does not accept. Fixed: nothing of the request is in it. */
const LISTENER_REFUSED = '{"error":"bad_notice"}';

function listenerRefused(): Response {
  return new Response(LISTENER_REFUSED, { status: 400, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** The answer to a notice taken (or one that needs nothing done). */
function listenerTaken(): Response {
  return new Response('{"received":true}', { status: 200, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** The answer when the notice cannot be settled now: nothing was changed or recorded, and Stripe sends it again. */
function listenerRetry(): Response {
  return new Response('{"error":"retry"}', { status: 500, headers: { "content-type": "application/json", "cache-control": "no-store" } });
}

/** The refusal of upload, publish and share while a workspace is read-only (readOnlyRefusal). */
export const SUBSCRIPTION_ENDED = {
  status: 402,
  error: "subscription_ended",
  detail: "the workspace's subscription has ended or its trial is over: it can view, download and delete, but not upload, publish or share",
} as const;

/** What a dashboard route answers when Stripe did not answer as it should. Nothing was changed. */
export function stripeUnavailable(): Response {
  return apiError(502, "stripe_unavailable", "the payment service did not answer; nothing was changed, try again in a moment");
}

/** The 429 of the routes that ask Stripe, with the time until the count starts again. */
export function tooMany(retryAfterSeconds: number): Response {
  const r = apiError(429, "rate_limited", "too many requests to the payment service from this workspace; try again later");
  r.headers.set("retry-after", String(retryAfterSeconds));
  return r;
}


/** True for the error of a statement naming a column of migration 0045 on a database it has not reached (isBeforePaid). */
const beforePaid = isBeforePaid;

/**
 * A workspace's billing row with what its subscriber pays (PAID_COLUMNS_SQL, migration 0045), in one
 * call; on a database migration 0045 has not reached, once more without them (the row then has no
 * price_id, and storeSubscription reads none: paidRowOf). `sql` makes the statement from the columns.
 */
async function firstBilled<T>(deps: Deps, sql: (columns: string) => string, params: (string | number | null)[]): Promise<(T & Partial<PaidRow>) | null> {
  // Two fallbacks, each for its own migration's columns only: the trial end (0044, trialEndToo)
  // outside, what is paid (0045) inside, so a database before both answers whichever it names first.
  return trialEndToo(async (withEnd) => {
    const columns = billingColumnsSql(deps.config, withEnd);
    try {
      return await deps.db.first<T & PaidRow>(sql(`${columns}, ${PAID_COLUMNS_SQL}`), params);
    } catch (err) {
      if (!beforePaid(err)) throw err;
      return deps.db.first<T & Partial<PaidRow>>(sql(columns), params);
    }
  });
}

/** The paid columns a billing row read by firstBilled holds, or null when it holds none (a database before migration 0045, or a row read elsewhere). */
function paidIn(row: BillingRow): PaidRow | null {
  return "price_id" in row ? (row as unknown as PaidRow) : null;
}

/** What a billing row read by billingRowOf says its subscriber pays (NO_PAID on a database before migration 0045): for src/plan-change.ts. */
export function paidOfRow(row: BillingRow): PaidRow {
  return paidIn(row) ?? NO_PAID;
}

/**
 * The price the Subscribe page showed for a checkout of this workspace, and the plan it was made for
 * (one call); null for none, and on a database migration 0045 has not reached (nothing shown was kept).
 */
async function shownOf(deps: Deps, checkout: string, workspaceId: string): Promise<{ price_id: string | null; price_amount: number | null; price_currency: string | null; price_interval: string | null; plan: Plan } | null> {
  try {
    const r = await deps.db.first<{ price_id: string | null; price_amount: number | null; price_currency: string | null; price_interval: string | null; plan: string | null; plan_personal: number | null }>(
      "SELECT price_id, price_amount, price_currency, price_interval, plan, plan_personal FROM stripe_checkout WHERE id = ? AND workspace_id = ?",
      [checkout, workspaceId],
    );
    if (r === null) return null;
    return { ...r, plan: r.plan_personal === 1 ? "personal" : r.plan === "yearly" ? "yearly" : "monthly" };
  } catch (err) {
    if (beforePaid(err)) return null;
    throw err;
  }
}

/** What the workspace's subscriber pays and the price its pending checkout showed (migration 0045), in one call; all null on a database before it. */
async function paidRowOf(deps: Deps, workspaceId: string): Promise<PaidRow> {
  try {
    return (await deps.db.first<PaidRow>(`SELECT ${PAID_COLUMNS_SQL} FROM workspace WHERE workspace.id = ?`, [workspaceId])) ?? NO_PAID;
  } catch (err) {
    if (beforePaid(err)) return NO_PAID;
    throw err;
  }
}

/** The billing row of one workspace, with what its subscriber pays, in one call. */
export async function billingRowOf(deps: Deps, workspaceId: string): Promise<BillingRow | null> {
  return firstBilled<BillingRow>(deps, (c) => `SELECT ${c} FROM workspace WHERE workspace.id = ?`, [workspaceId]);
}

// ---- Stripe-Signature ----

const encoder = new TextEncoder();

function hex(bytes: ArrayBuffer): string {
  let s = "";
  for (const b of new Uint8Array(bytes)) s += b.toString(16).padStart(2, "0");
  return s;
}

/**
 * True when `header` (Stripe-Signature) signs `body` with `secret` within the tolerance of
 * `nowMs`: an HMAC-SHA256, keyed with the whole secret (whsec_ included) as UTF-8, over the
 * header's `t`, a dot and the raw body bytes, equal to ANY of its `v1` values (compared in
 * constant time, every one of them). `v0` and unknown entries are ignored, in any order. A
 * header without exactly one `t`, or without a `v1`, or a `t` more than
 * SIGNATURE_TOLERANCE_S seconds from now either way, is refused.
 */
export async function verifyStripeSignature(header: string | null, body: Uint8Array, secret: string, nowMs: number): Promise<boolean> {
  if (header === null || header.length > 4096) return false;
  let t: string | null = null;
  const v1: string[] = [];
  for (const part of header.split(",")) {
    const eq = part.indexOf("=");
    if (eq < 0) continue;
    const key = part.slice(0, eq).trim();
    const value = part.slice(eq + 1).trim();
    if (key === "t") {
      if (t !== null) return false;
      t = value;
    } else if (key === "v1") {
      v1.push(value);
    }
  }
  if (t === null || !/^[0-9]{1,12}$/.test(t) || v1.length === 0 || v1.length > 16) return false;
  if (Math.abs(nowMs / 1000 - Number(t)) > SIGNATURE_TOLERANCE_S) return false;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const prefix = encoder.encode(`${t}.`);
  const signed = new Uint8Array(prefix.byteLength + body.byteLength);
  signed.set(prefix, 0);
  signed.set(body, prefix.byteLength);
  const expected = hex(await crypto.subtle.sign("HMAC", key, signed));
  let ok = false;
  // Every value is compared, whichever matches, so the time taken says nothing of which did.
  for (const v of v1) ok = constantTimeEqual(v.toLowerCase(), expected) || ok;
  return ok;
}

// ---- Reading Stripe's objects ----

const ID_SHAPE: Record<string, RegExp> = {
  customer: /^cus_[A-Za-z0-9_]{1,250}$/,
  subscription: /^sub_[A-Za-z0-9_]{1,250}$/,
  checkout: /^cs_[A-Za-z0-9_]{1,250}$/,
  event: /^evt_[A-Za-z0-9_]{1,250}$/,
  charge: /^(?:ch|py)_[A-Za-z0-9_]{1,250}$/,
  price: /^price_[A-Za-z0-9_]{1,250}$/,
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);

/** A Stripe id of the given kind, given as the id itself or as the expanded object holding it; else null. */
function idOf(v: unknown, kind: keyof typeof ID_SHAPE): string | null {
  const id = isObj(v) ? v.id : v;
  return typeof id === "string" && ID_SHAPE[kind].test(id) ? id : null;
}

/** Stripe's seconds as the platform's milliseconds; null for anything but a whole positive number. */
function msOf(v: unknown): number | null {
  return typeof v === "number" && Number.isSafeInteger(v) && v > 0 && v < 1e11 ? v * 1000 : null;
}

/**
 * True for Stripe's answer that an object does not exist (404 resource_missing).
 *
 * A 404 is never proof for anything that removes data. Stripe answers it for an object it
 * deleted, but also for one of another account or mode, a key that lost a permission, or a
 * mistyped id. It may end a subscription's access (read-only, which nothing undoes but a new
 * payment, and which removes nothing), and it may let an admin's own delete go ahead, but code
 * that deletes or unpublishes anything on its own must ask missingAllowsRemoval and get false.
 */
function isMissing(status: number, body: unknown): boolean {
  return status === 404 && isObj(body) && isObj(body.error) && body.error.code === "resource_missing";
}

/** Whether Stripe's 404 may be taken as proof for removing data: never (see isMissing). */
export function missingAllowsRemoval(): false {
  return false;
}

// ---- The billing sweep's last questions before a removal (src/billing-sweep.ts, 0.1.62) ----

/**
 * What Stripe says, right before a removal, of the subscription on the workspace's record
 * (GET /v1/subscriptions/<id>, one call), for a definite answer that it is the record's own, of
 * the record's customer: "ended" for a status Stripe never leaves (`canceled`,
 * `incomplete_expired`); "cancel" for any other status that is not live (`unpaid`, `paused`,
 * `incomplete`): the removal may go on, but only after prepareDeletion has cancelled it at Stripe
 * and Stripe said `canceled`; "live" when Stripe says it is live: with `repair` the stored state is
 * then brought to what Stripe says, as a read-back does (storeSubscription, under its guard);
 * with `repair` "all" so is any answer, so that prepareDeletion cancels what Stripe says is not
 * over even when the record says otherwise. "pending" for `incomplete`, a first payment in progress, which holds the sweep (never
 * cancelled). "unknown" for everything else: no answer, a timeout,
 * a permission error, any status but 200, a body not of the shape expected, another customer, and
 * a 404, which missingAllowsRemoval says is never proof. Nothing is removed on "live" or "unknown".
 */
export async function subscriptionBeforeRemoval(deps: Deps, row: BillingRow, repair: boolean | "all"): Promise<"ended" | "cancel" | "pending" | "live" | "unknown"> {
  if (row.subscription === null || row.customer === null) return "unknown";
  const read = await readSubscription(deps, row.subscription);
  if (read === "missing") return missingAllowsRemoval() ? "ended" : "unknown";
  if (read === null || read.customer !== row.customer) return "unknown";
  if (isLive(read.status)) {
    if (repair) await storeSubscription(deps, null, row, read, null);
    return "live";
  }
  if (repair === "all") await storeSubscription(deps, null, row, read, null);
  // A first payment in progress (second review N2): Stripe itself resolves it to `active` or
  // `incomplete_expired`, so the sweep neither cancels nor removes; it asks again next run.
  if (read.status === "incomplete") return "pending";
  return isFinal(read.status) ? "ended" : "cancel";
}

/**
 * The billing sweep's daily comparison of what one live subscription pays with Stripe (one GET of
 * the subscription): stored as Stripe says it, where storeSubscription records a difference of the
 * same plan's price once (billing_price_mismatch), so the next pass finds none. "checked", or
 * "unknown" when Stripe gave no definite answer or the record changed meanwhile.
 */
export async function recheckPrice(deps: Deps, row: BillingRow): Promise<"checked" | "unknown"> {
  if (row.subscription === null) return "unknown";
  const read = await readSubscription(deps, row.subscription);
  if (read === null || read === "missing" || (row.customer !== null && read.customer !== row.customer)) return "unknown";
  const stored = await storeSubscription(deps, null, row, read, null);
  return stored === "stored" || stored === "unchanged" ? "checked" : "unknown";
}

/**
 * What Stripe says, right before a removal, of one checkout this site made for the workspace
 * (GET /v1/checkout/sessions/<id>, one call): "expired" only for that definite answer; "open"
 * or "complete" (paid) as Stripe says, with the subscription a complete one made; "unknown" for
 * anything else, a 404 included. "expired" lets a removal go on, and so does "complete" for the
 * subscription already on the workspace's record (its notice linked it; the sweep decides).
 */
export async function checkoutBeforeRemoval(deps: Deps, id: string): Promise<{ status: "expired" | "open" | "complete" | "unknown"; subscription: string | null }> {
  if (idOf(id, "checkout") === null) return { status: "unknown", subscription: null };
  const now = await checkoutNow(deps, id);
  if (now === null) return { status: "unknown", subscription: null };
  return { status: now.status, subscription: now.status === "complete" ? subscriptionNamedBy(now.body) : null };
}

/** A subscription as read back from Stripe. */
export type Subscription = {
  id: string;
  customer: string;
  status: (typeof STRIPE_STATUSES)[number];
  periodEnd: number | null;
  cancelAt: number | null;
  cancelAtPeriodEnd: 0 | 1;
  endedAt: number | null;
  /**
   * The price of its first item (items.data[0].price, the object or its id), or null when the
   * answer names none: the plan stored before is then kept (0.1.76).
   */
  price: string | null;
  /** Stripe's own billing period of that price (price.recurring.interval), when the answer gives it. */
  interval: "month" | "year" | null;
  /** That price's lookup key (price.lookup_key), when the answer gives the price as Stripe's object and it has one. */
  lookupKey: string | null;
  /** That price's product (price.product), its amount (unit_amount) and currency, when the answer gives the price as Stripe's object. */
  product: string | null;
  amount: number | null;
  currency: string | null;
  /** Whether Stripe holds a pending update of it (pending_update, Plan 14): a change waiting for its payment. */
  pending: boolean;
  /** Its latest invoice's id (latest_invoice, the id or the expanded object), or null. */
  latestInvoice: string | null;
  /** The subscription schedule it is attached to (schedule, the id or the expanded object), or null (Plan 14 step 3). */
  schedule: string | null;
};

/**
 * What Stripe says of the subscription now (GET /v1/subscriptions/<id>): the subscription,
 * "missing" when Stripe answers that it does not exist (404 resource_missing), or null when it
 * could not be read: no answer, any other status, or a body not of the shape expected (its id
 * not the one asked for, an unknown status). The paid period's end is items.data[0].current_period_end.
 */
async function readSubscription(deps: Deps, id: string): Promise<Subscription | "missing" | null> {
  if (deps.stripe === undefined || idOf(id, "subscription") === null) return null;
  let answer;
  try {
    answer = await deps.stripe.call("GET", `/v1/subscriptions/${id}`);
  } catch {
    return null;
  }
  if (isMissing(answer.status, answer.body)) return "missing";
  if (answer.status !== 200 || !isObj(answer.body)) return null;
  const sub = subscriptionOf(answer.body, id);
  if (sub === null) await refused(deps, "subscription_read", fieldRefused(answer.body, id));
  return sub;
}

/** Which field of a subscription subscriptionOf refused. */
function fieldRefused(b: Obj, id: string): string {
  if (b.id !== id) return "id";
  if (idOf(b.customer, "customer") === null) return "customer";
  return "status";
}

export function subscriptionOf(b: Obj, id: string): Subscription | null {
  const customer = idOf(b.customer, "customer");
  const status = b.status;
  if (b.id !== id || customer === null || typeof status !== "string" || !(STRIPE_STATUSES as readonly string[]).includes(status)) return null;
  const items = isObj(b.items) && Array.isArray(b.items.data) ? b.items.data : [];
  const first = items.length > 0 && isObj(items[0]) ? items[0] : null;
  return {
    id,
    customer,
    status: status as Subscription["status"],
    periodEnd: msOf(first?.current_period_end) ?? msOf(b.current_period_end),
    cancelAt: msOf(b.cancel_at),
    cancelAtPeriodEnd: b.cancel_at_period_end === true ? 1 : 0,
    endedAt: msOf(b.ended_at),
    price: idOf(first?.price, "price"),
    interval: intervalOfPrice(first?.price),
    lookupKey: isObj(first?.price) && typeof first.price.lookup_key === "string" ? first.price.lookup_key : null,
    product: productOf(first?.price),
    amount: isObj(first?.price) && Number.isSafeInteger(first.price.unit_amount) && (first.price.unit_amount as number) >= 0 ? (first.price.unit_amount as number) : null,
    currency: isObj(first?.price) && typeof first.price.currency === "string" && /^[a-z]{3}$/.test(first.price.currency) ? first.price.currency : null,
    pending: b.pending_update !== null && b.pending_update !== undefined,
    latestInvoice: invoiceIdOf(b.latest_invoice),
    schedule: scheduleIdOf(b.schedule),
  };
}

/** A subscription schedule's id, given as the id or as the expanded object; null otherwise. */
function scheduleIdOf(v: unknown): string | null {
  const id = isObj(v) ? v.id : v;
  return typeof id === "string" && /^sub_sched_[A-Za-z0-9_]{1,250}$/.test(id) ? id : null;
}

/** An invoice's id, given as the id or as the expanded object; null otherwise. */
function invoiceIdOf(v: unknown): string | null {
  const id = isObj(v) ? v.id : v;
  return typeof id === "string" && INVOICE_ID.test(id) ? id : null;
}

/** The billing period Stripe gives a price object (recurring.interval, one period at a time), or null. */
function intervalOfPrice(price: unknown): "month" | "year" | null {
  if (!isObj(price) || !isObj(price.recurring)) return null;
  const { interval, interval_count: count } = price.recurring;
  if (count !== undefined && count !== 1) return null;
  return interval === "month" || interval === "year" ? interval : null;
}

/** The workspace's own subscription as ended now: what is stored when Stripe no longer has it. */
function goneSubscription(row: BillingRow, now: number): Subscription | null {
  if (row.subscription === null || row.customer === null) return null;
  return { id: row.subscription, customer: row.customer, status: "canceled", periodEnd: row.period_end, cancelAt: row.cancel_at, cancelAtPeriodEnd: row.cancel_at_period_end === 1 ? 1 : 0, endedAt: isEnded(row.status) && row.ended_at !== null ? row.ended_at : now, price: null, interval: null, lookupKey: null, product: null, amount: null, currency: null, pending: false, latestInvoice: null, schedule: null };
}

const asPlan = (v: string | null): Plan | null => (v === "monthly" || v === "yearly" || v === "personal" ? v : null);

/** The plan whose lookup key this is, or null. */
function planOfLookupKey(key: string | null): Plan | null {
  if (key === null) return null;
  for (const plan of PLANS) if (LOOKUP_KEYS[plan] === key) return plan;
  return null;
}

/**
 * The plan to store for what Stripe says. Only the first item is read, here and for the period's
 * end: every subscription this site makes has one line item (its checkout sends line_items[0]
 * alone). No amount decides anything: a price's amount is Stripe's to change. In this order:
 * 1. an answer that names no price: the plan stored before;
 * 2. a price the site sells a plan at now (lastKnownPrices: a STRIPE_PRICE_ID* setting's, or the
 *    one its lookup key found at the last read): that plan;
 * 3. a price that carries one of the plans' lookup keys (price.lookup_key, in the read-back), of
 *    that plan's period: that plan, whatever its amount (a price made after the site's last read);
 * 3b. a price of the product of the Personal price the site knows: Personal; of the product of the
 *    Essentials prices: Essentials of its period (a product both share decides nothing);
 * 4. the plan the paid checkout being linked was made for (stripe_checkout's plan, by `link`),
 *    which is how a subscription's plan is first written when its price is not known by 2 or 3;
 * 5. the plan stored before: a subscriber on a price replaced since (its lookup key transferred to
 *    the new price, so the old one has none) keeps the plan it pays for, Personal included, unless
 *    Stripe's own period of the price says otherwise (a month is never yearly or Personal, a year
 *    never monthly): then the Essentials plan of that period, with PRICE_UNKNOWN_PLAN in the log;
 * 6. nothing stored: the Essentials plan of the price's period, or none when the answer gives none.
 * Every read-back stores it, so whichever notice comes last, or twice, the plan follows Stripe.
 * The read-back is the one GET of the subscription each notice already makes: the price and its
 * lookup key come in it (items.data[0].price), so this makes no call more.
 */
function planToStore(deps: Deps, row: BillingRow & { product_id: string | null }, sub: Subscription, link: string | null): Plan | null {
  const billing = deps.config.billing;
  const before = asPlan(row.plan);
  if (sub.price === null) return before;
  const known = billing === undefined || billing === null ? null : planOfPriceIn(lastKnownPrices(billing), sub.price);
  if (known !== null) return known;
  const keyed = planOfLookupKey(sub.lookupKey);
  if (keyed !== null && sub.interval === PLAN_INTERVAL[keyed]) return keyed;
  const ofPeriod: Plan | null = sub.interval === "year" ? "yearly" : sub.interval === "month" ? "monthly" : null;
  const byProduct = billing === undefined || billing === null ? null : planOfProduct(billing, row, sub.product, ofPeriod);
  if (byProduct !== null) return byProduct;
  const checkout = link !== null && link === row.checkout_session ? asPlan(row.checkout_plan) : null;
  if (checkout !== null) return checkout;
  if (before === null || ofPeriod === null) return before ?? ofPeriod;
  if ((sub.interval === "month") === (before === "monthly")) return before;
  console.error(PRICE_UNKNOWN_PLAN);
  return ofPeriod;
}

/**
 * The plan of a price's product: the Personal price's product (as the site knows its prices, or as
 * the subscription's own stored product when its plan is stored as Personal) is Personal; the
 * Essentials prices' product Essentials of the price's period. A product both plans share, or one
 * the site does not know, decides nothing (null).
 */
function planOfProduct(billing: BillingSettings, row: BillingRow & { product_id: string | null }, product: string | null, ofPeriod: Plan | null): Plan | null {
  if (product === null) return null;
  const known = lastKnownPrices(billing).prices;
  const personal = new Set([known.personal?.product].filter((x): x is string => typeof x === "string"));
  const essentials = new Set([known.monthly?.product, known.yearly?.product].filter((x): x is string => typeof x === "string"));
  if (row.product_id !== null && row.plan === "personal") personal.add(row.product_id);
  if (row.product_id !== null && (row.plan === "monthly" || row.plan === "yearly")) essentials.add(row.product_id);
  const isPersonal = personal.has(product);
  const isEssentials = essentials.has(product);
  if (isPersonal && !isEssentials) return "personal";
  if (isEssentials && !isPersonal) return ofPeriod;
  return null;
}

/** What a subscriber pays as the read-back says it, or as stored when the answer gives no facts of the price (the same price, or none). */
type PaidFacts = { priceId: string | null; productId: string | null; amount: number | null; currency: string | null; interval: string | null };

function paidFacts(row: PaidRow, sub: Subscription): PaidFacts {
  const stored: PaidFacts = { priceId: row.price_id, productId: row.product_id, amount: row.amount, currency: row.currency, interval: row.interval };
  if (sub.price === null) return stored;
  if (sub.amount !== null && sub.currency !== null && sub.interval !== null) return { priceId: sub.price, productId: sub.product, amount: sub.amount, currency: sub.currency, interval: sub.interval };
  if (sub.price === row.price_id) return stored;
  return { priceId: sub.price, productId: sub.product, amount: null, currency: null, interval: sub.interval };
}


/**
 * The audit row of a price that differs from what was shown or stored (billing_price_mismatch): the
 * workspace's id, and in the detail which check found it (`checkout`: what was charged at a checkout
 * against the price the Subscribe page showed; `changed`: a subscription's price of its plan against
 * what was stored), the amount, currency and period now and before. The monitor's billing-prices
 * check and the digest say it to the operator, with the subscription's id read from the workspace.
 */
function mismatchStatement(deps: Deps, workspaceId: string, kind: "checkout" | "changed", now: PaidFacts, was: { amount: number | null; currency: string | null; interval: string | null }): Stmt {
  const word = (v: string | null) => (v !== null && /^[a-z]{3,5}$/.test(v) ? v : null);
  return auditStatement(deps, {
    event: "billing_price_mismatch",
    workspaceId,
    detail: { kind, amount: now.amount, currency: word(now.currency), interval: word(now.interval), amount_was: was.amount, currency_was: word(was.currency), interval_was: word(was.interval) },
  });
}

/** A plan as its two columns store it (migration 0030): subscription_plan, and the Personal mark. */
function planColumns(plan: Plan | null): [string | null, 1 | null] {
  return plan === "personal" ? [null, 1] : [plan, null];
}

// ---- Storing what Stripe says ----

function recordEvent(deps: Deps, eventId: string): Stmt {
  return { sql: "INSERT INTO stripe_event (id, received_at) VALUES (?, ?)", params: [eventId, deps.now()] };
}

type Stored = "stored" | "unchanged" | "conflict" | "customer_taken";

/**
 * Stores what Stripe says of the workspace's subscription now, with an audit row when anything
 * changed, `extra` and the notice's record (`eventId`, absent for a read-back of no notice), in
 * one batch. The write is conditional on the row still being exactly what `row` holds: if any of
 * its billing columns changed since it was read, nothing is written and the answer is
 * "conflict" (the caller answers 500 and Stripe's retry reads again). `link` is a checkout this
 * site made, completed: it also takes the subscription's customer and id onto the record and
 * clears the pending checkout when it is that one. An ended subscription that Stripe gives no
 * end time for keeps the time it was first seen ended.
 */
async function storeSubscription(deps: Deps, eventId: string | null, row: BillingRow, sub: Subscription, link: string | null, extra: Stmt | null = null): Promise<Stored> {
  const paid = paidIn(row) ?? (await paidRowOf(deps, row.id));
  const endedAt = sub.endedAt ?? (isEnded(sub.status) ? (isEnded(row.status) && row.ended_at !== null ? row.ended_at : deps.now()) : null);
  const plan = planToStore(deps, { ...row, product_id: paid.product_id }, sub, link);
  // What the subscriber pays (migration 0045), and whether it differs from what was shown or stored.
  const facts = paidFacts(paid, sub);
  const factsChanged = facts.priceId !== paid.price_id || facts.productId !== paid.product_id || facts.amount !== paid.amount || facts.currency !== paid.currency || facts.interval !== paid.interval;
  const alerts: Stmt[] = [];
  // A checkout linked now (its first link: the pending one, or one that brings another subscription,
  // such as the sweep's repair of a resubscribe): what was charged against the price the Subscribe
  // page showed for it, unless the subscription is on another plan than the checkout was made for
  // (a switch at Stripe before a late notice is no difference of price).
  const firstLink = link !== null && (row.subscription !== sub.id || row.checkout_session === link);
  if (firstLink && facts.amount !== null) {
    const shown = await shownOf(deps, link, row.id);
    if (shown !== null && shown.price_id !== null && shown.plan === plan && (shown.price_id !== facts.priceId || shown.price_amount !== facts.amount || shown.price_currency !== facts.currency || shown.price_interval !== facts.interval)) {
      alerts.push(mismatchStatement(deps, row.id, "checkout", facts, { amount: shown.price_amount, currency: shown.price_currency, interval: shown.price_interval }));
    }
  } else if (
    // The same subscription on the same plan at another amount than stored, on a price that is not the
    // one the site sells the plan at now (an owner moving subscribers to the new price is no alarm).
    row.subscription === sub.id &&
    paid.amount !== null &&
    facts.amount !== null &&
    plan === (row.plan ?? null) &&
    (facts.amount !== paid.amount || facts.currency !== paid.currency || facts.interval !== paid.interval) &&
    !(deps.config.billing && plan !== null && lastKnownPrices(deps.config.billing).prices[plan]?.id === facts.priceId)
  ) {
    alerts.push(mismatchStatement(deps, row.id, "changed", facts, { amount: paid.amount, currency: paid.currency, interval: paid.interval }));
  }
  const tail = [...alerts, ...(extra === null ? [] : [extra]), ...(eventId === null ? [] : [recordEvent(deps, eventId)])];
  // The paid columns are written only on a database that has them (migration 0045).
  const hasPaid = paid !== NO_PAID;
  const PAID_SET = hasPaid ? " subscription_price_id = ?, subscription_product_id = ?, subscription_amount = ?, subscription_currency = ?, subscription_interval = ?," : "";
  const paidParams = hasPaid ? [facts.priceId, facts.productId, facts.amount, facts.currency, facts.interval] : [];
  // And in the guard, as read: two writers cannot both record, nor an older read-back overwrite a newer one.
  const PAID_GUARD = hasPaid ? " AND subscription_price_id IS ? AND subscription_product_id IS ? AND subscription_amount IS ? AND subscription_currency IS ? AND subscription_interval IS ?" : "";
  const paidWas = hasPaid ? [paid.price_id, paid.product_id, paid.amount, paid.currency, paid.interval] : [];
  const others =
    row.subscription !== sub.id ||
    row.customer !== sub.customer ||
    row.status !== sub.status ||
    row.period_end !== sub.periodEnd ||
    row.cancel_at !== sub.cancelAt ||
    row.cancel_at_period_end !== sub.cancelAtPeriodEnd ||
    row.ended_at !== endedAt ||
    (link !== null && row.checkout_session === link);
  const was = row.plan ?? null;
  const [planNow, personalNow] = planColumns(plan);
  // The guard compares the two columns as stored, never the plan read from them, so a row with both
  // set (after a rollback) is matched, and put right: exactly one of them is set after the write.
  const planWas = row.plan_column;
  const personalWas = row.plan_personal;
  const changed = others || was !== plan || planWas !== planNow || personalWas !== personalNow || factsChanged;
  try {
    if (!changed) {
      if (tail.length > 0) await deps.db.batch(tail);
      return "unchanged";
    }
    const update: Stmt = {
      sql:
        "UPDATE workspace SET stripe_customer_id = ?, stripe_subscription_id = ?, subscription_status = ?, subscription_period_end = ?," +
        " subscription_cancel_at = ?, subscription_cancel_at_period_end = ?, subscription_ended_at = ?, subscription_plan = ?, subscription_plan_personal = ?," +
        PAID_SET +
        " checkout_created_at = CASE WHEN checkout_session_id IS ? THEN NULL ELSE checkout_created_at END," +
        " checkout_session_id = CASE WHEN checkout_session_id IS ? THEN NULL ELSE checkout_session_id END" +
        " WHERE id = ? AND stripe_customer_id IS ? AND stripe_subscription_id IS ? AND subscription_status IS ? AND subscription_period_end IS ?" +
        " AND subscription_cancel_at IS ? AND subscription_cancel_at_period_end = ? AND subscription_ended_at IS ? AND checkout_session_id IS ? AND subscription_plan IS ? AND subscription_plan_personal IS ?" +
        PAID_GUARD,
      params: [
        sub.customer, sub.id, sub.status, sub.periodEnd, sub.cancelAt, sub.cancelAtPeriodEnd, endedAt, planNow, personalNow,
        ...paidParams,
        link, link,
        row.id, row.customer, row.subscription, row.status, row.period_end, row.cancel_at, row.cancel_at_period_end, row.ended_at, row.checkout_session, planWas, personalWas,
        ...paidWas,
      ],
    };
    // A change of the plan alone (a subscription stored before 0.1.76 taking its plan) changes no access: no audit row.
    // Guarded by its own count: nothing else of the row changed, so the notice's record follows only a write that took.
    if (!others) {
      if ((await deps.db.run(update.sql, update.params)).changes !== 1) return "conflict";
      if (tail.length > 0) await deps.db.batch(tail);
      return "stored";
    }
    const audit = auditStatement(
      deps,
      // `plan` and `plan_was` (the subscription's plan after and before): the monitor's digest names a
      // switch between plans from them (src/monitor-digest.ts). A change of the plan alone writes no row.
      { event: "billing_changed", workspaceId: row.id, detail: { status: sub.status, was: row.status ?? "none", cancelling: sub.cancelAt !== null || sub.cancelAtPeriodEnd === 1 ? 1 : 0, linked: link !== null ? 1 : 0, plan: plan ?? "none", plan_was: was ?? "none" } },
      { onlyAfterOneChange: true },
    );
    await deps.db.batch([update, audit, ...tail]);
    return "stored";
  } catch (err) {
    // The same notice, taken by a request that ran at the same moment.
    if (isUniqueViolation(err) && /stripe_event/.test(String((err as Error)?.message ?? ""))) return "unchanged";
    // The customer or subscription is another workspace's already: never moved.
    if (isUniqueViolation(err)) return "customer_taken";
    // The guard found the row changed since it was read: nothing was written.
    if (isNotNullViolation(err)) return "conflict";
    throw err;
  }
}

/** What a plan change's clean-up needs of a subscription, read now (one call): its price and pending update; a subscription Stripe no longer has is no price and no pending update; null for no definite answer. */
async function subscriptionFacts(deps: Deps, id: string): Promise<SubFacts> {
  const read = await readSubscription(deps, id);
  if (read === "missing") return { price: null, pending: false, status: "canceled", schedule: null };
  return read === null ? null : { price: read.price, pending: read.pending, latestInvoice: read.latestInvoice, status: read.status, schedule: read.schedule, cancelling: read.cancelAt !== null || read.cancelAtPeriodEnd === 1 };
}

/**
 * A notice's room for settling a plan change (F8): the read-back's own worst (NOTICE_BASE_CALLS) is left out of the
 * budget, and a clean-up that does not fit is left for the sweep.
 */
const NOTICE_BASE_CALLS = 10;
const NOTICE_ROOM = (cost: number): boolean => cost + NOTICE_BASE_CALLS <= SUBREQUEST_BUDGET;

/** The line when the sweep could not read the open plan changes. Fixed text. */
// Approved wording (Ember for Alex, 11 Dec 2026)
export const PLAN_CHANGES_UNREAD = "billing: the billing sweep could not read the open plan changes from the database; they are looked at again at the next sweep.";

/** How many open plan changes one sweep settles at most. */
export const PLAN_CHANGES_PER_RUN = 10;

/** The most move-down claims one monitor run settles (sandbox fixes rework 5). */
export const DOWN_CLAIMS_PER_RUN = 5;

/** A stuck claim (for a person already) is looked at again by the monitor no more often than this (rework 6 item 7); the sweep keeps its own cadence. */
export const DOWN_STUCK_LOOK_MS = 6 * 60 * 60 * 1000;

/** The monitor's line when the move-down claims could not be read or settled this run. Fixed text, operator log. */
// Approved wording (Ember for Alex, 11 Dec 2026)
export const DOWN_CLAIMS_UNREAD = "monitor: the move-down claims could not be read, so none was settled this run.";

/**
 * The move down's stale claims (down_scheduling, down_releasing: a confirmation or an undo whose answer was lost, or a
 * day check that never answered), settled from the monitor's run (sandbox fixes rework 5), which runs hourly by default
 * on both targets where the billing sweep runs at most every 6 hours. Only those records, whose claim is stale, the
 * oldest looked at first, DOWN_CLAIMS_PER_RUN at most, each within `room` (DOWN_SETTLE_CALLS), through the same
 * settling as the sweep (settleAfterNotice, by the sweep: the server's id, `by` billing_sweep). Nothing with billing
 * off, billing's address problem (the sweep left out on the Worker) or no Stripe client; one query and no Stripe call
 * when there is none. A stuck claim only once DOWN_STUCK_LOOK_MS after its last look. The caller runs it last, after
 * its own work, and only while the billing sweep is not paused (rework 6). Never throws (one fixed line of its own).
 * How many it settled or looked at.
 */
export async function settleDownClaims(deps: Deps, room: (cost: number) => boolean): Promise<number> {
  if (!billingConfigured(deps.config) || billingAddressProblem(deps.config) !== null || deps.stripe === undefined) return 0;
  try {
    if (!room(1)) return 0;
    const now = deps.now();
    const ids = await deps.db.all<{ id: string }>(DOWN_CLAIMS_SQL, [now - DOWN_CLAIM_STALE_MS, now - DOWN_STUCK_LOOK_MS, DOWN_CLAIMS_PER_RUN]);
    let n = 0;
    for (const { id } of ids) {
      const r = await settleAfterNotice(deps, id, (sub, d) => subscriptionFacts(d, sub), "sweep", room);
      if (r === "skipped") break;
      n += 1;
    }
    return n;
  } catch (err) {
    if (isBeforePlanChange(err)) return 0;
    console.error(DOWN_CLAIMS_UNREAD);
    return 0;
  }
}

/**
 * The billing sweep's own step for plan changes (Plan 14, S2): every workspace whose change is open (oldest first),
 * whatever its subscription's state and whenever its price was last compared, is settled from Stripe's facts
 * (settleAfterNotice, which reads the change's own subscription), each only within `room`; then decided changes older
 * than DECIDED_KEEP_MS are cleared (P3). Each act is on the row it read alone. "stopped" when the room ran out. Nothing
 * on a database before migration 0051. Not in a dry run (the caller's).
 */
export async function settlePlanChanges(deps: Deps, room: (cost: number) => boolean): Promise<"done" | "stopped"> {
  if (!room(2)) return "stopped";
  let ids: { id: string }[];
  try {
    // The weekly clearing first, one call, so it never waits on the open changes (M6).
    // A record a person must look at (stuck) is kept; a move said dropped on the card for 30 days (Plan 14 step 3, rework 17).
    await deps.db.run(CLEAR_DECIDED_SQL, [deps.now() - DECIDED_KEEP_MS, deps.now() - DROPPED_KEEP_MS]);
    // Open changes, and those found failed or expired within RECHECK_MS of their first claim (the F3 re-check, merge gate B6).
    ids = await deps.db.all<{ id: string }>(OPEN_CHANGES_SQL, [deps.now() - RECHECK_MS, PLAN_CHANGES_PER_RUN]);
  } catch (err) {
    if (isBeforePlanChange(err)) return "done";
    // Any other database error is said and passed over (F8): the sweep goes on to the price comparison.
    console.error(PLAN_CHANGES_UNREAD);
    return "done";
  }
  for (const { id } of ids) {
    const r = await settleAfterNotice(deps, id, (sub, d) => subscriptionFacts(d, sub), "sweep", room);
    if (r === "skipped") return "stopped";
  }
  return "done";
}

/** Records the notice with an audit row for a workspace (or none), and nothing else. A repeat of the notice that raced this one is no failure. */
async function recordOnly(deps: Deps, eventId: string, audit: Stmt | null): Promise<Response> {
  try {
    await deps.db.batch(audit === null ? [recordEvent(deps, eventId)] : [audit, recordEvent(deps, eventId)]);
  } catch (err) {
    if (!isUniqueViolation(err)) throw err;
  }
  return listenerTaken();
}

/** The audit row of a notice that named this workspace but did not match it. `paid`: a paid checkout's, money taken without access (a billing problem for the admin). */
function mismatch(deps: Deps, workspaceId: string, reason: string, paid = false): Stmt {
  return auditStatement(deps, { event: "billing_checkout_mismatch", workspaceId, detail: paid ? { reason, paid: 1 } : { reason } });
}

/** A notice's answer for what storeSubscription did. */
async function answerFor(deps: Deps, eventId: string, row: BillingRow, stored: Stored, paid = false): Promise<Response> {
  if (stored === "conflict") return listenerRetry();
  if (stored === "customer_taken") return recordOnly(deps, eventId, mismatch(deps, row.id, "customer_taken", paid));
  return listenerTaken();
}

/**
 * Reads the workspace's own subscription back and stores it, for no notice: the heal of a live
 * status not confirmed for too long. Returns the row as it is after, or null when Stripe could
 * not be read (or the row changed meanwhile, which a later request heals).
 */
async function heal(deps: Deps, row: BillingRow): Promise<BillingRow | null> {
  const now = deps.now();
  const unconfirmed = async () => {
    await deps.db.run("UPDATE workspace SET billing_checked_at = ?, billing_check_ok = 0 WHERE id = ?", [now, row.id]);
    return null;
  };
  if (row.subscription === null) return unconfirmed();
  const read = await readSubscription(deps, row.subscription);
  const sub = read === "missing" ? goneSubscription(row, now) : read;
  if (sub === null || (row.customer !== null && sub.customer !== row.customer)) return unconfirmed();
  const stored = await storeSubscription(deps, null, row, sub, null);
  if (stored === "conflict" || stored === "customer_taken") return unconfirmed();
  const after = await billingRowOf(deps, row.id);
  if (after === null) return null;
  const still = standingOf(after, now);
  if (still.kind === "subscribed" && still.stale) {
    // Stripe says live, with a period end still long past: trusted for a day, and said once.
    const until = now + CONFIRMED_FOR_MS;
    await deps.db.batch([
      { sql: "UPDATE workspace SET billing_checked_at = ?, billing_check_ok = 1, billing_confirmed_until = ? WHERE id = ?", params: [now, until, row.id] },
      auditStatement(deps, { event: "billing_stale_confirmed", workspaceId: row.id, detail: { status: after.status ?? "none" } }),
    ]);
    return { ...after, checked_at: now, check_ok: 1, confirmed_until: until };
  }
  await deps.db.run("UPDATE workspace SET billing_checked_at = ?, billing_check_ok = 1 WHERE id = ?", [now, row.id]);
  return { ...after, checked_at: now, check_ok: 1 };
}

/**
 * The row and where it stands, a stale live status read back first: at most once in
 * HEAL_EVERY_MS per workspace. In between, the last try's outcome stands: unconfirmed is
 * read-only for writes, confirmed is trusted.
 */
export async function trusted(deps: Deps, row: BillingRow, onHeal?: () => void): Promise<{ row: BillingRow; standing: Standing }> {
  const now = deps.now();
  const standing = standingOf(row, now);
  if (standing.kind !== "subscribed" || !standing.stale) return { row, standing };
  if (row.checked_at !== null && row.checked_at > now - HEAL_EVERY_MS) return { row, standing: row.check_ok === 1 ? { ...standing, stale: false } : standing };
  onHeal?.();
  const healed = await heal(deps, row);
  return healed === null ? { row, standing } : { row: healed, standing: standingOf(healed, now) };
}

/**
 * The refusal of a request that would upload, publish, rename or share, while the workspace is
 * read-only (an ended subscription, a trial past its 90 days, or a live status not confirmed
 * for too long that Stripe cannot confirm now), or null to go on. Without billing it is null at
 * once and makes no call, so a site without the settings is as before; with billing it makes
 * one database call, and two more (Stripe and a write) only for a stale live status. `narrows`
 * is asked only when the workspace is read-only, for a change that may still go ahead (one that
 * does not widen who may view). The answer is 402 `subscription_ended`. `onHeal` is told before
 * Stripe is asked (the two calls more), so a heavy request can leave out work of its own.
 */
export async function readOnlyRefusal(deps: Deps, workspaceId: string, narrows?: () => Promise<boolean>, onHeal?: () => void): Promise<Response | null> {
  if (!billingConfigured(deps.config)) return null;
  const row = await billingRowOf(deps, workspaceId);
  if (row === null) return null;
  const { standing } = await trusted(deps, row, onHeal);
  if (!isReadOnly(standing)) return null;
  if (narrows !== undefined && (await narrows())) return null;
  return apiError(SUBSCRIPTION_ENDED.status, SUBSCRIPTION_ENDED.error, SUBSCRIPTION_ENDED.detail);
}

/**
 * Which plans carry the web editor of a tour's draft (Plan 18, decided by the owner on
 * 2026-11-30: paid plans only). Every plan offered is paid, so all carry it; a later plan that
 * does not is one line here.
 */
export const EDITOR_BY_PLAN: Readonly<Record<Plan, boolean>> = { monthly: true, yearly: true, personal: true };

/**
 * Where a workspace stands for the web editor (src/draft.ts), the one rule for every one of its
 * requests: "allowed"; "not_in_plan" for a workspace with no paid plan (on its trial, running or
 * past its days, a lapsed subscription, or a plan EDITOR_BY_PLAN leaves out); or, for a `change`
 * only, "read_only" for a subscription whose live status could not be confirmed for too long
 * (readOnlyRefusal's case, decided the same way). Exempt workspaces (made while billing was off,
 * the admin's, an allowance set by hand) have it. Without billing it is "allowed" at once and
 * makes no call; with billing, one database call, and for a change of a stale live status the
 * two more readOnlyRefusal makes. A read never asks Stripe.
 */
export async function editorStanding(deps: Deps, workspaceId: string, change: boolean): Promise<"allowed" | "not_in_plan" | "read_only"> {
  if (!billingConfigured(deps.config)) return "allowed";
  const row = await billingRowOf(deps, workspaceId);
  if (row === null) return "not_in_plan";
  const { row: now, standing } = change ? await trusted(deps, row) : { row, standing: standingOf(row, deps.now()) };
  if (standing.kind === "exempt") return "allowed";
  // A plan the admin gave, while it lasts: as a subscriber of that plan (migration 0050).
  if (standing.kind === "granted") return EDITOR_BY_PLAN[GRANT_AS_PLAN[standing.plan]] ? "allowed" : "not_in_plan";
  if (standing.kind !== "subscribed") return "not_in_plan";
  const plan = (PLANS as readonly string[]).includes(now.plan ?? "") ? (now.plan as Plan) : null;
  if (plan !== null && !EDITOR_BY_PLAN[plan]) return "not_in_plan";
  return change && isReadOnly(standing) ? "read_only" : "allowed";
}

/**
 * How many computers a workspace may have connected through the app's sign-in, by plan, and on
 * its trial (decided by the owner on 2026-12-01: 3 for Essentials, monthly or yearly, for
 * Personal and for a trial). What counts is in src/connection-limit.ts.
 */
export const CONNECTIONS_BY_PLAN: Readonly<Record<Plan | "trial", number>> = { monthly: 3, yearly: 3, personal: 3, trial: 3 };

/**
 * The limit on connected computers for a workspace, or null for none. Without billing it is
 * null at once and makes no call (a self-hosted site has no limit, as before). With billing,
 * one database call and never Stripe: an exempt workspace (made while billing was off, the
 * admin's, an allowance set by hand without a subscription: standingOf's "exempt") has none; a
 * subscription, live or ended, whose plan is known has its plan's; anything else (a trial,
 * running or over, or a plan not known) has the trial's.
 */
export async function connectionLimitOf(deps: Deps, workspaceId: string): Promise<number | null> {
  if (!billingConfigured(deps.config)) return null;
  const row = await billingRowOf(deps, workspaceId);
  if (row === null) return null;
  const standing = standingOf(row, deps.now());
  if (standing.kind === "exempt") return null;
  // A subscription, live or ended, a plan the admin gave while it lasts, or one that ended: that plan's (planInForceOf).
  const plan = planInForceOf(row, standing);
  if ((standing.kind === "subscribed" || standing.kind === "granted" || standing.kind === "ended") && plan !== null) return CONNECTIONS_BY_PLAN[plan];
  return CONNECTIONS_BY_PLAN.trial;
}

const ACCESS_RANK: Record<string, number> = { me: 0, people: 1, public: 2 };

/**
 * Whether a change of who may view this tour or item (of this workspace) does not widen it:
 * to "me", from "public" to "people", or "people" with a list that adds no address. An id that
 * is not the workspace's, or a setting it cannot read, widens: the refusal is then the same for
 * every id. Asked only for a read-only workspace.
 */
export async function accessNarrows(deps: Deps, kind: "tour" | "media", workspaceId: string, id: string, wanted: { access: string; viewers: string[] | null }): Promise<boolean> {
  const table = kind === "tour" ? "tour" : "media";
  const viewers = kind === "tour" ? "tour_viewer" : "media_viewer";
  const column = kind === "tour" ? "tour_id" : "media_id";
  const found = await deps.db.first<{ access: string; list: string }>(
    `SELECT t.access AS access, (SELECT json_group_array(v.email) FROM ${viewers} v WHERE v.${column} = t.id) AS list FROM ${table} t WHERE t.id = ? AND t.workspace_id = ?`,
    [id, workspaceId],
  );
  if (found === null) return false;
  const now = ACCESS_RANK[found.access] ?? 2;
  const next = ACCESS_RANK[wanted.access] ?? 2;
  if (next < now) return true;
  if (next > now || wanted.access !== "people") return wanted.access === "me";
  if (wanted.viewers === null) return true;
  let current: string[] = [];
  try {
    current = JSON.parse(found.list) as string[];
  } catch {
    return false;
  }
  return wanted.viewers.every((v) => current.includes(v));
}

// ---- The state the dashboard shows ----

/** The dashboard's name for where a workspace stands (GET /api/v1/billing). */
export type BillingStateName = "exempt" | "trial" | "trial_over" | "subscribed" | "past_due" | "ending" | "ended" | "granted";

/** The removal's dates the state answers: links, the content's removal day, and (migration 0047) when the content was removed and the day the account is. */
type RemovalDates = { linksUntil: number; removedAt: number; contentRemovedAt: number | null; accountRemovedAt: number };

/**
 * The dates of a workspace on the removal clock (src/removal-rules.ts) as the sweep acts on them:
 * when its links come down and its removal day, the warnings already sent counted in, and the day its
 * account is removed (migration 0047): for a workspace whose content was removed, its dormant clock's
 * day with its warnings counted in, and when the content went; before that, the earliest the account's
 * day can be. Null for a workspace on no clock. One call (two on a database before 0047, which has no
 * mark), made only for a trial or an ended subscription.
 */
async function removalShown(deps: Deps, row: BillingRow, standing: Standing, userId: string, now: number): Promise<RemovalDates | null> {
  if (standing.kind !== "trial" && standing.kind !== "trial_over" && standing.kind !== "ended") return null;
  type Found = { site: number; shared: number; email: string | null; warnings: string; content_removed_at: number | null; dormant: string | null };
  const read = (marked: boolean) =>
    deps.db.first<Found>(
      `SELECT EXISTS (SELECT 1 FROM setup s WHERE s.workspace_id = workspace.id) AS site, CASE WHEN ${ONE_ACCOUNT_SQL("workspace.id")} THEN 0 ELSE 1 END AS shared, (SELECT u.email FROM user u WHERE u.id = ?) AS email, ${WARNINGS_JSON_SQL} AS warnings, ` +
        (marked ? `workspace.content_removed_at AS content_removed_at, ${DORMANT_WARNINGS_JSON_SQL} AS dormant` : "NULL AS content_removed_at, NULL AS dormant") +
        " FROM workspace WHERE workspace.id = ?",
      [userId, row.id],
    );
  let found: Found | null;
  try {
    found = await read(true);
  } catch (err) {
    if (!isBeforeContentRemoved(err)) throw err;
    found = await read(false);
  }
  if (found === null) return null;
  const marked = { ...row, content_removed_at: found.content_removed_at };
  const site = found.site === 1;
  const shared = found.shared === 1;
  const email = found.email === null ? "" : await emailSha256(found.email);
  const dormant = dormantClockOf(marked, site, now, shared);
  if (dormant !== null) {
    // A cycle sent too long ago starts over (staleCycle), as the sweep does: the dates shown are the new cycle's.
    const sent = planOf(dormant, warningsOf(found.dormant), email, now);
    const plan = staleCycle(dormant, sent, now) ? planOf(dormant, [], email, now) : sent;
    return { linksUntil: dormant.from, removedAt: dormant.from, contentRemovedAt: dormant.from, accountRemovedAt: plan.removalAt };
  }
  const clock = clockOf(marked, site, now, shared);
  if (clock === null) return null;
  const sent = planOf(clock, warningsOf(found.warnings), email, now);
  const plan = staleCycle(clock, sent, now) ? planOf(clock, [], email, now) : sent;
  return { linksUntil: clock.linksDownAt, removedAt: plan.removalAt, contentRemovedAt: null, accountRemovedAt: removalDayOf(plan.removalAt + DORMANT_MS) };
}

/**
 * The billing period of the workspace's subscription for the Billing card's title (0.1.76):
 * "year" for a subscription stored on the yearly or the Personal price, "month" for any other
 * subscription (one stored before the plan was, or of a price the settings do not name, was the
 * monthly one), null without a subscription.
 */
function intervalOf(row: BillingRow): "month" | "year" | null {
  if (row.subscription === null) return null;
  return row.plan === "yearly" || row.plan === "personal" ? "year" : "month";
}

/**
 * `several`: the site sells more than the monthly price (the yearly one, the Personal plan, or
 * both). `plan` is the name of the workspace's own plan: Mythicshot Personal for a subscription
 * stored on the Personal plan, Mythicshot Essentials for every other answer, as before.
 */
function stateAnswer(s: Standing, row: BillingRow, now: number, used: number, allowance: number | null, removal: RemovalDates | null = null, several = false, paid: PaidRow = NO_PAID) {
  const base = {
    plan: planNameOf(row.subscription === null ? null : row.plan),
    // On a site that sells more than the monthly price; without that only for a subscription stored
    // on a yearly price (the setting removed since), so its title stays its own. Every other answer is the one of before, key for key.
    ...(several || intervalOf(row) === "year" ? { interval: intervalOf(row) } : {}),
    // What the subscriber pays, as Stripe's last read-back said it (migration 0045), in words; left out before one.
    ...(row.subscription !== null && paidWords(paid.amount, paid.currency, paid.interval) !== null ? { price: paidWords(paid.amount, paid.currency, paid.interval) } : {}),
    used_bytes: used,
    allowance_bytes: allowance,
    trial_ends_at: null as number | null,
    days_left: null as number | null,
    next_payment_at: null as number | null,
    ends_at: null as number | null,
    ended_at: null as number | null,
    links_until: null as number | null,
    removed_at: null as number | null,
    // Manage subscription opens Stripe's page for the customer on record; without one there is nothing to manage.
    manage: row.customer !== null,
    // A checkout's payment Stripe is still confirming: the return page keeps waiting.
    confirming: row.status === "incomplete",
  };
  const daysTo = (at: number) => Math.max(0, Math.ceil((at - now) / 86_400_000));
  // Migration 0047: once the content is gone, when it went and the day the account is removed. Left out otherwise, so every other answer has the keys of before.
  const kept = removal === null || removal.contentRemovedAt === null ? {} : { content_removed_at: removal.contentRemovedAt, account_removed_at: removal.accountRemovedAt };
  switch (s.kind) {
    case "exempt":
      return { state: "exempt" as BillingStateName, ...base };
    // The removal's dates are the clock's (removalShown), the ones the sweep acts on; a workspace
    // the clock leaves out (an allowance set by hand) keeps the dates of the version before.
    case "trial":
      return { state: "trial" as BillingStateName, ...base, trial_ends_at: s.endsAt, days_left: daysTo(s.endsAt), removed_at: removal?.removedAt ?? s.endsAt, ...kept };
    case "trial_over":
      return { state: "trial_over" as BillingStateName, ...base, trial_ends_at: s.endedAt, days_left: 0, removed_at: removal?.removedAt ?? s.endedAt, ...kept };
    case "ended": {
      // Not on the clock (an allowance set by hand): neither the links nor the content go, so no date is shown.
      // Ended because a plan given for free ended (migration 0050), not a subscription: when it ended, for the notice's own words.
      const freeEnd = freePlanEndedAtOf(row, now);
      const freeEnded = freeEnd !== null ? { free_plan_ended_at: freeEnd } : {};
      return { state: "ended" as BillingStateName, ...base, ended_at: s.endedAt, links_until: removal?.linksUntil ?? null, removed_at: removal?.removedAt ?? null, ...kept, ...freeEnded };
    }
    case "granted": {
      // A plan given for free (migration 0050): its name, its end (null for none) and the days to it. Never
      // who gave it. Where it ends into: the trial (`trial_ends_at` its end), read-only, or nothing new.
      const then = s.until === null ? null : standingOf(row, s.until);
      return {
        state: "granted" as BillingStateName,
        ...base,
        plan: grantedPlanNameOf(s.plan),
        granted_until: s.until,
        days_left: s.until === null ? null : daysTo(s.until),
        trial_ends_at: then !== null && then.kind === "trial" ? then.endsAt : null,
        then: then === null ? null : then.kind === "trial" ? "trial" : then.kind === "ended" || then.kind === "trial_over" ? "read_only" : "same",
      };
    }
    case "subscribed": {
      if (s.endsAt !== null) {
        // A plan given for free that still lasts when the subscription ends: what follows (migration 0050).
        const g = grantOf(row);
        const after = g !== null && (g.until === null || g.until > s.endsAt) ? { granted_after: { plan: grantedPlanNameOf(g.plan), until: g.until } } : {};
        // With a free plan after it nothing comes down or goes: no such dates.
        const followed = "granted_after" in after;
        return { state: "ending" as BillingStateName, ...base, ends_at: s.endsAt, links_until: followed ? null : s.endsAt + LINKS_GRACE_MS, removed_at: followed ? null : s.endsAt + REMOVAL_MS, ...after };
      }
      return { state: (s.pastDue ? "past_due" : "subscribed") as BillingStateName, ...base, next_payment_at: s.periodEnd };
    }
  }
}

// ---- Subscribe and Manage subscription ----

/**
 * The address Stripe sends a person back to: the site's own app address for links (APP_HOST, or
 * SITE_HOST on one address), https only. Never the request's Host header. Null when the site has
 * none, which the settings refuse at the start when billing is on (billingAddressProblem).
 */
function appOrigin(deps: Deps): string | null {
  const origin = linkOrigin(deps.config);
  if (origin === null) return null;
  if (origin.startsWith("https://")) return origin;
  return localDevelopment(deps.config, origin) ? origin : null;
}

/**
 * The one exception to https: a site run on this computer against a Stripe sandbox. Its own
 * address is exactly localhost or 127.0.0.1 (any port), served over http, and both keys
 * are test-mode keys. A live key never gets it.
 */
function localDevelopment(config: { billing?: BillingSettings | null }, origin: string): boolean {
  if (config.billing === undefined || config.billing === null || !testKeys(config.billing)) return false;
  return /^http:\/\/(?:localhost|127\.0\.0\.1)(?::[0-9]{1,5})?$/.test(origin);
}

/** The line that stops the start when billing is on without an https address of the site's own, or null. Fixed text. */
export function billingAddressProblem(config: Parameters<typeof linkOrigin>[0] & { billing?: BillingSettings | null }): string | null {
  if (config.billing === undefined || config.billing === null) return null;
  const origin = linkOrigin(config);
  if (origin === null) return "billing: Stripe needs the site's own address to send people back to. Set APP_HOST and TOURS_HOST, or SITE_HOST on a site with one address.";
  if (!origin.startsWith("https://") && !localDevelopment(config, origin)) {
    return "billing: Stripe sends people back to an https address only (http only on localhost, with STRIPE_API_KEY and STRIPE_PUBLISHABLE_KEY both test keys). Set APP_HOST, or SITE_HOST, to a name that is served over https.";
  }
  return null;
}

/** True for an https address on exactly this host: what Stripe answers as a page to send a person to. */
export function stripePage(url: unknown, host: string): url is string {
  if (typeof url !== "string" || url.length > 2048) return false;
  try {
    const u = new URL(url);
    return u.protocol === "https:" && u.hostname === host && u.username === "" && u.password === "" && u.port === "";
  } catch {
    return false;
  }
}

async function sha256Hex(text: string): Promise<string> {
  return hex(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
}

/** The session's own workspace's billing row with the account's email, in one call. */
async function rowWithEmail(deps: Deps, workspaceId: string, userId: string): Promise<(BillingRow & { email: string | null }) | null> {
  return firstBilled<BillingRow & { email: string | null }>(deps, (c) => `SELECT ${c}, (SELECT u.email FROM user u WHERE u.id = ?) AS email FROM workspace WHERE workspace.id = ?`, [userId, workspaceId]);
}

/**
 * True for what Stripe answers as an embedded checkout's client secret. A real one is about 468
 * characters, the checkout's id, `_secret_` and letters, digits, underscores and percent-encoded
 * bytes (0.1.59, from a sandbox run), and its form is Stripe's to change. It is only ever
 * JSON-encoded to the workspace's own session and handed to Stripe's script, never put in HTML,
 * an address, a log or the database, so any printable ASCII is taken but what could break out of
 * a quoted value: no control character, space, double or single quote, angle bracket or
 * backslash. At most 2,048 characters.
 */
function clientSecret(v: unknown): v is string {
  return typeof v === "string" && v.length >= 8 && v.length <= 2048 && /^[!#-&(-;=?-\[\]-~]+$/.test(v);
}

/**
 * Records that an answer of Stripe was refused for its shape: which call and which field, never
 * the value. One audit row, a billing problem for the admin, so a refused real answer is never
 * only "the payment service did not answer". A failure to record changes nothing.
 */
export async function refused(deps: Deps, call: string, field: string, workspaceId: string | null = null, more: Record<string, string | number> = {}): Promise<void> {
  await refusedNoticeRows(deps, { call, field }, more, workspaceId);
}

/**
 * The billing_answer_refused row: with `more` when given; if the audit record refuses that row (a value it will not
 * take), the plain row with the call and the field alone (activation rework 1 item 5), so the refusal is never lost.
 * "full", "plain", or "none" when neither could be written (the answer stays refused either way).
 */
export async function refusedNoticeRows(deps: Deps, base: { call: string; field: string }, more: Record<string, string | number> = {}, workspaceId: string | null = null): Promise<"full" | "plain" | "none"> {
  if (Object.keys(more).length > 0) {
    try {
      await deps.db.batch([auditStatement(deps, { event: "billing_answer_refused", workspaceId, detail: { ...base, ...more } })]);
      return "full";
    } catch {
      // The plain row below.
    }
  }
  try {
    await deps.db.batch([auditStatement(deps, { event: "billing_answer_refused", workspaceId, detail: base })]);
    return "plain";
  } catch {
    return "none";
  }
}

/**
 * What Stripe says of a checkout. An open one also says whether it was made dark (d1): its metadata
 * carries the mark a dark checkout is made with (CHECKOUT_DARK_FORM), and nothing else makes one dark.
 */
type CheckoutNow = { status: "open"; secret: string | null; dark: boolean } | { status: "complete"; body: Obj } | { status: "expired" };

/** The dark value of a brand token (src/brand-tokens.ts). */
function darkToken(name: string): string {
  const t = COLOR_TOKENS.find((c) => c.name === name);
  if (t === undefined || !/^#[0-9a-f]{6}$/.test(t.dark)) throw new Error(`no hex dark value for ${name}`);
  return t.dark;
}

/**
 * What a checkout made for a page in its dark scheme has more than a light one (d1), at the end of
 * its form: Stripe paints its form with the brand's dark ground and its button in the brand's dark
 * primary (both fixed, from the token table, never from the request), overriding the account's
 * Branding settings for that checkout only; and the mark its read finds it by, so an open checkout is
 * never handed back to a page in the other scheme. A light checkout sends none of it: its form is
 * the one of before, byte for byte, in the account's own Branding.
 */
export const CHECKOUT_DARK_FORM: readonly (readonly [string, string])[] = [
  ["branding_settings[background_color]", darkToken("ground")],
  ["branding_settings[button_color]", darkToken("primary")],
  ["metadata[appearance]", "dark"],
];

/** Whether a checkout Stripe gives back was made dark: the mark of CHECKOUT_DARK_FORM in its metadata. */
function madeDark(body: Obj): boolean {
  return isObj(body.metadata) && body.metadata.appearance === "dark";
}

/**
 * What Stripe says of a checkout now (GET), or null when it gave no definite answer. `note` false (p5 review M1): the
 * read only learns the status, and a client secret of a refused shape is not recorded (closeCheckout's read before the
 * expire, so its audit rows stay those of before: the read after the expire, when there is one, records it as ever).
 */
async function checkoutNow(deps: Deps, sessionId: string, opts: { note?: boolean } = {}): Promise<CheckoutNow | null> {
  if (deps.stripe === undefined) return null;
  try {
    const a = await deps.stripe.call("GET", `/v1/checkout/sessions/${sessionId}`);
    if (a.status !== 200 || !isObj(a.body) || a.body.id !== sessionId) return null;
    if (a.body.status === "complete") return { status: "complete", body: a.body };
    if (a.body.status === "expired") return { status: "expired" };
    if (a.body.status === "open") {
      const dark = madeDark(a.body);
      if (clientSecret(a.body.client_secret)) return { status: "open", secret: a.body.client_secret, dark };
      // None given is Stripe's own choice; one of a shape refused is noted.
      if (opts.note !== false && a.body.client_secret !== null && a.body.client_secret !== undefined) await refused(deps, "checkout_read", "client_secret");
      return { status: "open", secret: null, dark };
    }
    return null;
  } catch {
    return null;
  }
}

/**
 * Closes a stored checkout before another is made: Stripe must say it expired. "replace" when
 * it did (now, or before); "paid" when Stripe says it is complete (its subscription is then read
 * back and linked to the workspace, as its notice would); "unknown" for any other answer, after
 * which no new checkout may be made.
 *
 * p5, fewer round trips, the same answers: `read` is what Stripe said of it earlier in this request
 * (the read that would have offered it again); when it says expired or complete, both final at
 * Stripe, it is taken as Stripe's answer and nothing is asked again. `lifeOver`: the site's clock
 * says its life (the expires_at it was made with) is over, so Stripe would refuse the expire; it is
 * read first, and expired only when that read does not say expired or complete. That read only
 * learns the status and records no row. Slower than before in two cases, both with the life over:
 * Stripe still holds it open (one call more), or the first read gives no definite answer (one call
 * more, two when the expire then does not say expired either).
 */
async function closeCheckout(deps: Deps, row: BillingRow, sessionId: string, known: { read?: CheckoutNow | null; lifeOver?: boolean } = {}): Promise<"replace" | "paid" | "unknown"> {
  if (deps.stripe === undefined) return "unknown";
  let now = known.read ?? null;
  // Status only: this read records nothing (review M1).
  if (now === null && known.lifeOver === true) now = await checkoutNow(deps, sessionId, { note: false });
  if (now?.status !== "expired" && now?.status !== "complete") {
    try {
      const a = await deps.stripe.call("POST", `/v1/checkout/sessions/${sessionId}/expire`);
      if (a.status === 200 && isObj(a.body) && a.body.status === "expired") return "replace";
    } catch {
      // No answer: what Stripe holds is asked below.
    }
    now = await checkoutNow(deps, sessionId);
  }
  if (now?.status === "expired") return "replace";
  if (now?.status !== "complete") return "unknown";
  // Paid: link it as the completed notice would, so the payment is never left without its workspace.
  const subId = subscriptionNamedBy(now.body);
  if (subId !== null && now.body.client_reference_id === row.id && !(row.subscription !== null && row.subscription !== subId && isLive(row.status))) {
    const read = await readSubscription(deps, subId);
    if (read !== null && read !== "missing" && (row.customer === null || row.customer === read.customer)) await storeSubscription(deps, null, row, read, sessionId);
  }
  return "paid";
}

/**
 * The billing sweep's repair of a paid checkout found in stripe_checkout whose notice never linked
 * it (second review N1): Stripe says the checkout is complete, so its subscription is read back and
 * linked to the workspace exactly as the completed notice links a checkout this site made (the
 * reference must be the workspace's, no other live subscription replaced, the customer the one on
 * record if any), with the audit row `billing_checkout_paid_unlinked`, a billing problem for the
 * admin, whatever the link's outcome, once per checkout (stripe_checkout.paid_noted_at). "linked" when the workspace now holds that subscription,
 * "not_linked" otherwise (the removal stays held either way). With a dry run's database nothing is
 * written. At most three calls to Stripe and three to the database.
 */
export async function repairPaidCheckout(deps: Deps, workspaceId: string, checkoutId: string): Promise<"linked" | "not_linked"> {
  const row = await billingRowOf(deps, workspaceId);
  if (row === null) return "not_linked";
  // Recorded once per checkout (third review L2): the record's mark and the audit row in one batch.
  try {
    await deps.db.batch([
      { sql: "UPDATE stripe_checkout SET paid_noted_at = ? WHERE id = ? AND workspace_id = ? AND paid_noted_at IS NULL", params: [deps.now(), checkoutId, workspaceId] },
      auditStatement(deps, { event: "billing_checkout_paid_unlinked", workspaceId }, { onlyAfterOneChange: true }),
    ]);
  } catch (err) {
    // Noted at an earlier sweep: not again.
    if (!isNotNullViolation(err)) throw err;
  }
  const now = await checkoutNow(deps, checkoutId);
  if (now?.status !== "complete") return "not_linked";
  const subId = subscriptionNamedBy(now.body);
  if (subId === null || now.body.client_reference_id !== row.id || (row.subscription !== null && row.subscription !== subId && isLive(row.status))) return "not_linked";
  const read = await readSubscription(deps, subId);
  if (read === null || read === "missing" || (row.customer !== null && row.customer !== read.customer)) return "not_linked";
  const named = idOf(now.body.customer, "customer");
  if (named !== null && named !== read.customer) return "not_linked";
  const stored = await storeSubscription(deps, null, row, read, checkoutId);
  return stored === "stored" || stored === "unchanged" ? "linked" : "not_linked";
}

/** How many open invoices one request voids at most; more are voided by the next. */
const VOIDS_PER_CALL = 10;
const INVOICE_ID = /^in_[A-Za-z0-9_]{1,250}$/;

/**
 * Voids the open invoices of a subscription being removed or deleted (second review N3), so none
 * stays payable once the subscription is cancelled: GET /v1/invoices?subscription=…&status=open,
 * then POST /v1/invoices/<id>/void for each, within `room`. "ok" when none is left open; "more"
 * when invoices are left for the next request; "failed" when Stripe's list or a void gave no
 * definite answer, and then nothing may be removed. Needs a check against a Stripe sandbox.
 */
/**
 * Writes a batch that records what a request did at Stripe, tried twice with the same statements, so the same row ids
 * (rework round 7 Q4, round 8 R1): a write committed although it reported a failure is never doubled, since its
 * retry finds the id taken (or, for a guarded write, its guard no longer met). "guard": a row's guard was not met
 * (onlyAfterOneChange: the record changed meanwhile). "exists": a row's id is taken, so that row was committed already
 * (0.1.119: also on the first try, for a row written again with an id given before). "failed": both tries failed
 * otherwise, said in a fixed log line.
 */
async function recordTwice(deps: Deps, stmts: Stmt[]): Promise<"ok" | "guard" | "exists" | "failed"> {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await deps.db.batch(stmts);
      return "ok";
    } catch (err) {
      if (isNotNullViolation(err)) return "guard";
      // Only the row's own id taken means "already written" (0.1.119 rework): audit.seq is unique too, and a counter
      // that fell behind fails on it, which writes nothing.
      if (isAuditIdTaken(err)) return "exists";
      console.error(attempt === 1 ? "billing: a record of what a deletion did at Stripe could not be written; trying once more" : "billing: a record of what a deletion did at Stripe could not be written");
    }
  }
  return "failed";
}

/** True for the error of an audit row whose id is taken (its PRIMARY KEY), on Node's SQLite and in D1's wrapped form. */
function isAuditIdTaken(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/\bUNIQUE constraint failed: audit\.id\b/.test(e.message)) return true;
  }
  return false;
}

/** The steps of a delete at Stripe an `action_started` row names (0.1.119). */
type StartedAction = "subscription_cancel" | "checkout_expire" | "invoices_void" | "plan_change_void" | "schedule_release";

/**
 * The "about to do this" row (0.1.119, Alex's yes of 9 Dec 2026): written before a delete asks Stripe to change
 * anything, with who asks (`actor`, or `by` billing_sweep), so a crash between the call and its result row leaves proof
 * the act was started. True when written; false and Stripe is asked to change nothing otherwise: no act without its row.
 */
async function startedRow(deps: Deps, adminId: string, workspaceId: string, action: StartedAction, by: Record<string, string | null>, extra: Record<string, number> = {}): Promise<boolean> {
  const written = await recordTwice(deps, [auditStatement(deps, { event: "action_started", userId: adminId, workspaceId, detail: { action, ...extra, ...by } })]);
  return written === "ok" || written === "exists";
}

async function voidOpenInvoices(deps: Deps, workspaceId: string, adminId: string, subscriptionId: string, room: (cost: number) => boolean): Promise<"ok" | "more" | "failed"> {
  if (deps.stripe === undefined) return "failed";
  // Every invoice voided at Stripe is in the record (rework round 6, N4): one row for the call's voids, written
  // after them whatever comes next, with who did it.
  let voided = 0;
  let startedVoids = false;
  // Who voids, read once (one call for an admin, none for the sweep), for the started row and the result row.
  let by: Record<string, string | null> | null = null;
  const byOnce = async () => (by ??= await cancelledBy(deps, adminId));
  const done = async (result: "ok" | "more" | "failed"): Promise<"ok" | "more" | "failed"> => {
    if (voided === 0) return result;
    const row = auditStatement(deps, { event: "billing_invoices_voided", userId: adminId, workspaceId, detail: { count: voided, ...(await byOnce()) } });
    // A retry finds nothing left to void, so the row is tried twice (rework round 7, Q4); failing both, the step fails.
    const written = await recordTwice(deps, [row]);
    return written === "ok" || written === "exists" ? result : "failed";
  };
  let list;
  try {
    list = await deps.stripe.call("GET", "/v1/invoices", [["subscription", subscriptionId], ["status", "open"], ["limit", String(VOIDS_PER_CALL)]]);
  } catch {
    return "failed";
  }
  if (list.status !== 200 || !isObj(list.body) || !Array.isArray(list.body.data)) return "failed";
  for (const inv of list.body.data) {
    if (!isObj(inv) || typeof inv.id !== "string" || !INVOICE_ID.test(inv.id)) return done("failed");
    if (inv.status !== "open") continue;
    // The void, and room for the record after the last one (2, with its retry): counted, 0.1.119 rework.
    if (!room(3)) return done("more");
    // Its started row once, before the first void of this call (0.1.119).
    if (!startedVoids) {
      if (!(await startedRow(deps, adminId, workspaceId, "invoices_void", await byOnce()))) return done("failed");
      startedVoids = true;
    }
    try {
      const v = await deps.stripe.call("POST", `/v1/invoices/${inv.id}/void`);
      if (v.status !== 200 || !isObj(v.body) || v.body.status !== "void") return done("failed");
      voided += 1;
    } catch {
      return done("failed");
    }
  }
  return done(list.body.has_more === true ? "more" : "ok");
}

/**
 * The delete's step for a plan change in hand (Plan 14, merge gate B5): when the record is open and names its invoice,
 * that invoice is voided at Stripe (voidChangeInvoice), after an `action_started` row (plan_change_void), and recorded as
 * billing_invoices_voided. Counted: the record's read (1), who acts (1), the started row (2), the void (3), its record (2).
 * "ok" (nothing to do, or done), "more" (no room), "failed" (Stripe gave no definite answer, or the row could not be written).
 */
async function voidPlanChangeInvoice(deps: Deps, workspaceId: string, adminId: string, room: (cost: number) => boolean): Promise<"ok" | "more" | "failed"> {
  if (!room(1)) return "more";
  const read = await readChange(deps, workspaceId);
  if (read === "before") return "ok";
  const rec = recordOf(read.text);
  if (rec === null || rec.invoice === undefined || !OPEN_STATES.includes(rec.state)) return "ok";
  if (!room(8)) return "more";
  const by = await cancelledBy(deps, adminId);
  if (!(await startedRow(deps, adminId, workspaceId, "plan_change_void", by))) return "failed";
  const v = await voidChangeInvoice(deps, rec.invoice);
  if (v === null) return "failed";
  // Found paid: money was taken for the change. Recorded as a billing problem (the amount only, never a Stripe id), so a
  // person sees it; the delete goes on (rework 8).
  // Nothing taken (a zero invoice): no row (rework 4 item 6).
  if (v.r === "paid" && v.taken !== true) return "ok";
  if (v.r === "paid") {
    const paid = v.paid ?? rec.charged ?? null;
    const written = await recordTwice(deps, [auditStatement(deps, { event: "plan_change_outcome", userId: adminId, workspaceId, detail: { outcome: "paid_unapplied", plan: rec.target, plan_was: "personal", at_deletion: 1, ...(paid === null ? {} : { amount: paid }), ...(v.credit === undefined ? {} : { credit_used: v.credit }), currency: rec.cur } })]);
    return written === "ok" || written === "exists" ? "ok" : "failed";
  }
  if (v.r !== "void") return "ok";
  const written = await recordTwice(deps, [auditStatement(deps, { event: "billing_invoices_voided", userId: adminId, workspaceId, detail: { count: 1, plan_change: 1, ...by } })]);
  return written === "ok" || written === "exists" ? "ok" : "failed";
}

/**
 * A delete with a move to Personal scheduled (Plan 14 step 3): the schedule is released at Stripe before the
 * subscription is cancelled, after its started row (schedule_release), so nothing of it is left to act on the day. The
 * record is then decided (down_gone) with its outcome row. Counted: the read (1), who acts (1), the started row (2), the
 * release (2), the record (2).
 */
async function releaseScheduleForDeletion(deps: Deps, workspaceId: string, adminId: string, room: (cost: number) => boolean): Promise<"ok" | "more" | "failed"> {
  if (!room(1)) return "more";
  const read = await readChange(deps, workspaceId);
  if (read === "before") return "ok";
  const rec = downOf(read.text);
  // Open, or done with our schedule still attached after the move (rework 4 item 3).
  // Open, or decided with the schedule still attached (after the move, or a schedule edited in Stripe: round 5 R5).
  if (rec === null || rec.schedule === undefined || !(DOWN_OPEN_STATES.includes(rec.state) || rec.attached === 1)) return "ok";
  if (!room(7)) return "more";
  const by = await cancelledBy(deps, adminId);
  if (!(await startedRow(deps, adminId, workspaceId, "schedule_release", by))) return "failed";
  // A key of its own for this attempt (rework M3): a 500 Stripe saved for an earlier key never blocks the delete.
  const r = await releaseSchedule(deps, rec.schedule, releaseKey(workspaceId, { token: rec.token, claim: downNonce() }));
  if (r === null) return "failed";
  const after = rec.attached === 1 ? downNext(rec, {}, { attached: "released" }) : downNext(rec, { state: "down_gone" });
  await writeDown(deps, workspaceId, read.text, after, [downOutcomeRow(deps, workspaceId, adminId, rec, "released_for_deletion")]).catch(() => "lost");
  return "ok";
}

/** True when a removal of the workspace or of the account is recorded, or the account is not active (0.1.62). One call. */
export async function closing(deps: Deps, workspaceId: string, userId: string): Promise<boolean> {
  const found = await deps.db.first<{ removing: number; status: string | null }>(
    "SELECT EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = ? OR r.user_id = ?) AS removing, (SELECT u.status FROM user u WHERE u.id = ?) AS status",
    [workspaceId, userId, userId],
  );
  return found === null || found.removing === 1 || found.status !== "active";
}

/** The refusal of a checkout (and of a download, src/export.ts) for an account being deleted: the admin API's own `deleting`. */
export function deletingAccount(): Response {
  return apiError(409, "deleting", "this account is being deleted; nothing can be bought or downloaded for it");
}

function alreadySubscribed(): Response {
  return apiError(409, "already_subscribed", "the workspace already has a subscription; manage it on Stripe's page");
}

/** The most bytes the checkout's body is read to: the plan and a price id, and room to spare. */
const CHECKOUT_BODY_MAX = 512;
const CHECKOUT_BODY = 'the body must name the plan and the price the Subscribe page showed: {"plan": "<plan>", "price": "<price id>"}';

/**
 * The plan and the price a checkout request names: `{"plan": "<plan>", "price": "<price id>"}`,
 * the price the Subscribe page showed for that plan, and since d1 maybe a third key, `"scheme"`, the
 * colour scheme the page is in: exactly "dark" is dark, anything else (or none) light. Anything else
 * (no body, another key, a plan that is none, a price not of a price id's shape, a body too large or
 * not JSON) is null, refused with 400 before Stripe is asked for a checkout. The price is only ever
 * compared with the site's own price for the plan: a checkout is never made with a price the request
 * names that is not it; and the scheme only picks between two fixed forms, never a colour of its own.
 */
async function askedOf(req: Request): Promise<{ plan: Plan; price: string; dark: boolean } | null> {
  const raw = await readCapped(req, CHECKOUT_BODY_MAX);
  if (raw === "too_large" || raw.byteLength === 0) return null;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return null;
  }
  if (!isObj(body)) return null;
  const keys = Object.keys(body);
  if (!(keys.length === 2 || (keys.length === 3 && Object.hasOwn(body, "scheme")))) return null;
  if (typeof body.plan !== "string" || !(PLANS as readonly string[]).includes(body.plan)) return null;
  const price = idOf(body.price, "price");
  return price === null ? null : { plan: body.plan as Plan, price, dark: body.scheme === "dark" };
}

/** Whether this checkout id is one this site made for this workspace (one call). */
async function ownCheckout(deps: Deps, workspaceId: string, id: string): Promise<boolean> {
  return (await deps.db.first("SELECT 1 AS own FROM stripe_checkout WHERE id = ? AND workspace_id = ?", [id, workspaceId])) !== null;
}

export function billingRoutes(app: Hono, deps: Deps): void {
  if (!billingConfigured(deps.config)) return;

  /**
   * GET /api/v1/billing: where the session's own workspace stands, for the dashboard's notice,
   * the Account page's Billing section and the page a person comes back to from Stripe. It
   * grants nothing. A live status not confirmed for too long is read back from Stripe first.
   * With `?session_id=<checkout>` (the return page, which Stripe sends back with the checkout's
   * id) it is counted (LIMITS_BILLING.checkoutState) and also answers `checkout`: what Stripe
   * says of that checkout now ("open", "complete", "expired", or "unknown" when it gave no
   * definite answer), only for a checkout this site made for this workspace; for any other id,
   * another workspace's included, it is null and Stripe is not asked, exactly as for an id that
   * never existed.
   */
  app.get(BILLING_PATHS.state, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    const asked = c.req.query("session_id");
    const plain = await hitLimit(deps, LIMITS_BILLING.state, await workspaceKey(auth.workspaceId));
    if (plain.over) return tooMany(plain.retryAfterSeconds);
    if (asked !== undefined) {
      const limit = await hitLimit(deps, LIMITS_BILLING.checkoutState, await workspaceKey(auth.workspaceId));
      if (limit.over) return tooMany(limit.retryAfterSeconds);
    }
    const read = await billingRowOf(deps, auth.workspaceId);
    if (read === null) return apiError(404, "not_found", "no such workspace");
    const { row, standing } = await trusted(deps, read);
    const usage = await usageOf(deps, auth.workspaceId);
    const now = deps.now();
    let checkout: string | null = null;
    if (asked !== undefined && idOf(asked, "checkout") !== null && (await ownCheckout(deps, auth.workspaceId, asked))) {
      checkout = (await checkoutNow(deps, asked))?.status ?? "unknown";
    }
    const removal = await removalShown(deps, row, standing, auth.session?.userId ?? "", now);
    // Whether more than the monthly plan is sold, from the prices kept: this answer never waits for
    // Stripe (the dashboard asks it on every page); stale or none kept, they are read after it.
    const several = plansKnown(deps.config.billing!).length > 1;
    refreshSoon(deps);
    // Plan 14: the plans the Billing card's "Change plan" may move to now, from the prices kept (never waiting on
    // Stripe); the key only when there is one, so every other answer is the one of before, key for key.
    // Plan 14 step 3: a move to Personal scheduled at Stripe is shown with its date and its undo, and no other move is
    // offered while it stands (a move up would run into the schedule). Read only for an Essentials subscription; a
    // database from before the column answers as before.
    // Shown under a free plan given meanwhile too: the schedule still acts at Stripe on its day, so its undo stays in reach.
    // A move dropped without the customer's undo is said for 30 days while the subscription goes on (rework 17). The
    // moves are offered by what the row knows (rework 2 S5: the preview reads Stripe and refuses a schedule made there),
    // and none while our schedule is still attached after the move was done (S2).
    let scheduled: { plan: string; at: number; undo: boolean; held?: true } | null = null;
    let dropped = false;
    let attached = false;
    let held = false;
    let checking = false;
    let blocked = false;
    if (row.subscription !== null && (row.plan === "yearly" || row.plan === "monthly")) {
      const change = await readChange(deps, auth.workspaceId);
      if (change !== "before") {
        scheduled = scheduledOf(change.text, now);
        held = heldOf(change.text, now);
        checking = checkingOf(change.text);
        blocked = blocksMoves(change.text, row.plan, now);
        // Said under a free plan given meanwhile too (rework 4 item 17).
        dropped = ((standing.kind === "subscribed" && standing.endsAt === null) || standing.kind === "granted") && droppedOf(change.text, now);
        // Being checked is never said with "no longer scheduled" (activation rework 1 M1).
        if (checking) dropped = false;
      }
    }
    if (row.subscription !== null && row.plan === "personal") {
      const change = await readChange(deps, auth.workspaceId);
      attached = change !== "before" && attachedOf(change.text);
      held = held || (change !== "before" && heldOf(change.text, now));
      checking = checking || (change !== "before" && checkingOf(change.text));
    }
    // No move down offered this close to the day (sandbox fixes rework 3 item 1).
    const close = row.period_end !== null && row.period_end - now < DOWN_CLOSE_MS;
    const moves = scheduled !== null || blocked || held || checking ? [] : movesOffered(row, standing, cachedPrices(deps.config.billing!) ?? lastKnownPrices(deps.config.billing!), { schedule: attached }).filter((m) => !(close && m === "personal"));
    return json(200, { ...stateAnswer(standing, row, now, usage.used, usage.allowance, removal, several, paidIn(row) ?? NO_PAID), ...(moves.length > 0 ? { change_plan: moves } : {}), ...(scheduled !== null ? { scheduled_change: scheduled } : {}), ...(dropped ? { plan_change_dropped: true } : {}), ...(held ? { plan_change_held: true } : {}), ...(checking ? { plan_change_checking: true } : {}), checkout });
  });

  /**
   * POST /api/v1/billing/checkout: an embedded Stripe Checkout Session for the session's own
   * workspace, answered as { client_secret, publishable_key } for the Subscribe page to mount
   * Stripe's form with (the secret only to this session, never logged, stored or put in an
   * address; the publishable key is public). Counted per workspace (LIMITS_BILLING.checkout).
   * Refused when the workspace has a live subscription. The body names the plan and the price the
   * Subscribe page showed for it, `{"plan": "<plan>", "price": "<price id>"}` (askedOf): a plan not
   * on sale now, or a price that is not the one sold for it now, is refused 409 prices_changed, so
   * the amount charged is always the amount the person saw. The checkout is made with that price.
   *
   * The body may also name the page's colour scheme (d1, askedOf): a dark page's checkout is made
   * with CHECKOUT_DARK_FORM (the brand's fixed dark colours), a light page's exactly as before.
   *
   * The checkout stored last is offered again while Stripe holds it open with a client secret, in
   * the page's scheme (the read says whether it was made dark), and CHECKOUT_REUSE_MARGIN_MS of its
   * life is left. Otherwise (one of the other scheme too, as a switch of plan) it is closed first
   * (closeCheckout): only when Stripe confirms it expired is a new one made; one Stripe says is
   * paid is linked and answered already_subscribed; anything else answers 502 and makes none.
   * Two presses at the same moment send the same Idempotency-Key and get the same checkout. A
   * new checkout is recorded in stripe_checkout for the workspace, then stored as its pending
   * one only while the record is still as it was read and has no live subscription, before the
   * answer; one that lost that race is expired at Stripe and answers 409 (its record stays, so
   * should it be paid anyway its notice still finds the workspace).
   */
  app.post(BILLING_PATHS.checkout, async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const settings = deps.config.billing!;
    const stripe = deps.stripe;
    const origin = appOrigin(deps);
    if (stripe === undefined || origin === null) return stripeUnavailable();
    // The plan and the price the Subscribe page showed for it.
    const asked = await askedOf(req);
    if (asked === null) return apiError(400, "bad_request", CHECKOUT_BODY);
    // The plans on sale (src/billing-prices.ts), exactly as the Subscribe page offers them: a price a
    // setting names, else the one its lookup key finds, each one the pages can state (kept a short
    // time). Without the monthly price nothing is sold.
    let prices = await pricesOf(deps);
    const offered = plansOnSale(prices);
    if (offered.length === 0) return pricesUnknown();
    // The amount shown is the amount charged: a plan not on sale now, or a price that is not the one
    // sold for it now, is refused, and the page shows the prices of now (never a fall back to another
    // plan, never another amount than the one shown).
    const plan = asked.plan;
    const sold = prices.prices[plan];
    if (!offered.includes(plan) || sold === undefined || sold.id !== asked.price) {
      // Counted like every checkout, so a page that asks again and again is held as any other.
      const limit = await hitLimit(deps, LIMITS_BILLING.checkout, await workspaceKey(auth.workspaceId));
      if (limit.over) return tooMany(limit.retryAfterSeconds);
      return pricesChanged();
    }
    // 0.1.62: no checkout for an account being removed (or one that is not active). p5: read beside the
    // workspace's row (both reads only, of the session's own workspace and account), and still acted
    // on after the row's two answers, so every answer is the one of before; a failure of it is thrown
    // only where it was before.
    const removal = closing(deps, auth.workspaceId, auth.session.userId);
    removal.catch(() => {});
    const row = await rowWithEmail(deps, auth.workspaceId, auth.session.userId);
    if (row === null) return apiError(404, "not_found", "no such workspace");
    if (isLive(row.status)) return alreadySubscribed();
    if (await removal) return deletingAccount();

    const now = deps.now();
    // What Stripe said of the stored checkout in this request, if it was asked (closeCheckout takes it).
    let read: CheckoutNow | null = null;
    if (row.checkout_session !== null) {
      // Offered again only for the price it was made for (a checkout of before migration 0045 is offered again for none).
      const samePrice = (paidIn(row) ?? NO_PAID).checkout_price_id === sold.id && (row.checkout_plan ?? "monthly") === plan;
      if (samePrice && row.checkout_expires_at !== null && now < row.checkout_expires_at - CHECKOUT_REUSE_MARGIN_MS) {
        const reuse = await hitLimit(deps, LIMITS_BILLING.checkoutReuse, await workspaceKey(auth.workspaceId));
        if (reuse.over) return tooMany(reuse.retryAfterSeconds);
        read = await checkoutNow(deps, row.checkout_session);
        // d1: only in the page's own scheme; one of the other is closed below and made again.
        if (read?.status === "open" && read.secret !== null && read.dark === asked.dark) return json(200, { client_secret: read.secret, publishable_key: settings.publishableKey });
      }
    }

    // Counted per workspace (0.1.76: only a request that goes on to close a checkout and make a new
    // one; one answered with the open pending checkout above is counted apart, in checkoutReuse).
    // A switch of plan makes a new checkout, so each switch takes one of the hour's count: the
    // workspace keeps one pending checkout only, never one per plan.
    const limit = await hitLimit(deps, LIMITS_BILLING.checkout, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(limit.retryAfterSeconds);

    if (row.checkout_session !== null) {
      const closed = await closeCheckout(deps, row, row.checkout_session, { read, lifeOver: row.checkout_expires_at !== null && now >= row.checkout_expires_at });
      if (closed === "paid") return alreadySubscribed();
      if (closed === "unknown") return stripeUnavailable();
    }

    // Stripe takes whole seconds; on a minute's boundary, so two presses in one minute send one key.
    const expiresAt = Math.floor(now / 60_000) * 60 + CHECKOUT_LIFE_S;
    const make = async (price: string) => {
      const form: [string, string][] = [
        ["mode", "subscription"],
        // Only the site's own price of the plan, by the plan's name: never a price a request names.
        ["line_items[0][price]", price],
        ["line_items[0][quantity]", "1"],
        ["managed_payments[enabled]", "true"],
        ["ui_mode", "embedded_page"],
        // Stripe puts the checkout's id in place of the braces when it sends the person back.
        ["return_url", `${origin}${RETURN_PATH}?session_id={CHECKOUT_SESSION_ID}`],
        ["expires_at", String(expiresAt)],
        ["client_reference_id", auth.workspaceId],
      ];
      if (row.customer !== null) form.push(["customer", row.customer]);
      else if (typeof row.email === "string" && row.email !== "") form.push(["customer_email", row.email]);
      // d1: a page in its dark scheme gets Stripe's form in the brand's dark colours; a light one the form of before.
      if (asked.dark) for (const [k, v] of CHECKOUT_DARK_FORM) form.push([k, v]);
      const key = `checkout_${auth.workspaceId}_${row.checkout_session ?? "none"}_${(await sha256Hex(JSON.stringify(form))).slice(0, 32)}`;
      return stripe.call("POST", "/v1/checkout/sessions", form as StripeForm, key);
    };

    let created;
    try {
      created = await make(sold.id);
      // Stripe refused the price (archived or deleted since the prices were read): they are read
      // again at once, so the page shows the prices of now. A price of this plan that is now another
      // (id, amount, currency or period) is never charged in place of the one shown: prices_changed.
      // The same price again: the plain refusal, with an audit row for the admin.
      if (priceRefused(created.status, created.body)) {
        prices = await pricesOf(deps, { fresh: true });
        const found = prices.prices[plan];
        if (found === undefined || found.id !== sold.id || found.amount !== sold.amount || found.currency !== sold.currency || found.interval !== sold.interval) return pricesChanged();
        await refused(deps, "checkout_create", "price", auth.workspaceId);
        return pricesUnknown();
      }
    } catch {
      return stripeUnavailable();
    }
    const b = created.body;
    const sessionId = isObj(b) ? idOf(b.id, "checkout") : null;
    if (created.status !== 200 || !isObj(b)) return stripeUnavailable();
    if (sessionId === null || !clientSecret(b.client_secret)) {
      await refused(deps, "checkout_create", sessionId === null ? "id" : "client_secret", auth.workspaceId);
      return stripeUnavailable();
    }
    const secret = b.client_secret;

    // A removal recorded while Stripe made it (0.1.62): its secret is never handed out, so nobody
    // can pay it, and it is expired at Stripe.
    if (await closing(deps, auth.workspaceId, auth.session.userId)) {
      try {
        await stripe.call("POST", `/v1/checkout/sessions/${sessionId}/expire`);
      } catch {
        // Best effort: without its secret nobody can pay it, and it expires by itself.
      }
      return deletingAccount();
    }

    // The price the page showed (migration 0045): a pending checkout is offered again only for it, and its completion is compared with what was charged.
    const shownColumns = [sold.id, sold.amount, sold.currency, sold.interval];
    // The record with the price shown; on a database migration 0045 has not reached, the statement of before.
    const withShown = async (sql: string, params: (string | number | null)[]) => {
      const withPrice = sql.replace(") VALUES (", ", price_id, price_amount, price_currency, price_interval) VALUES (").replace(") ON CONFLICT", ", ?, ?, ?, ?) ON CONFLICT");
      try {
        await deps.db.run(withPrice, [...params, ...shownColumns]);
      } catch (err) {
        if (!beforePaid(err)) throw err;
        await deps.db.run(sql, params);
      }
    };
    // Recorded first, whatever happens next: this record is how its completed notice finds the workspace.
    // With the yearly price sold, its plan too (0.1.76); with the Personal plan sold, its mark too; without either the statement of before.
    if (offered.includes("personal")) {
      const [planColumn, personal] = planColumns(plan);
      await withShown("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, plan, plan_personal) VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", [sessionId, auth.workspaceId, now, expiresAt * 1000, planColumn, personal]);
    } else if (offered.includes("yearly")) {
      await withShown("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at, plan) VALUES (?, ?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", [sessionId, auth.workspaceId, now, expiresAt * 1000, plan]);
    } else {
      await withShown("INSERT INTO stripe_checkout (id, workspace_id, created_at, expires_at) VALUES (?, ?, ?, ?) ON CONFLICT (id) DO NOTHING", [sessionId, auth.workspaceId, now, expiresAt * 1000]);
    }
    try {
      await deps.db.batch([
        {
          sql:
            "UPDATE workspace SET checkout_session_id = ?, checkout_created_at = ? WHERE id = ? AND (checkout_session_id IS ? OR checkout_session_id = ?)" +
            " AND (subscription_status IS NULL OR subscription_status NOT IN ('active', 'trialing', 'past_due'))" +
            " AND NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id)",
          params: [sessionId, now, auth.workspaceId, row.checkout_session, sessionId],
        },
        auditStatement(deps, { event: "billing_checkout_started", userId: auth.session.userId, workspaceId: auth.workspaceId }, { onlyAfterOneChange: true }),
      ]);
    } catch (err) {
      if (!isUniqueViolation(err) && !isNotNullViolation(err)) throw err;
      try {
        await stripe.call("POST", `/v1/checkout/sessions/${sessionId}/expire`);
      } catch {
        // Best effort: it expires by itself, and its record still finds the workspace if paid.
      }
      return apiError(409, "checkout_pending", "another checkout for this workspace was started at the same moment; reload the page");
    }
    return json(200, { client_secret: secret, publishable_key: settings.publishableKey });
  });

  /**
   * POST /api/v1/billing/portal: a Stripe customer portal session for the customer on the
   * session's own workspace's record, answered as { url }; it comes back to the Account page.
   * Counted per workspace (LIMITS_BILLING.portal).
   */
  app.post(BILLING_PATHS.portal, async (c) => {
    const req = c.req.raw;
    const auth = await requireAuth(req, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    const stripe = deps.stripe;
    const origin = appOrigin(deps);
    if (stripe === undefined || origin === null) return stripeUnavailable();
    const limit = await hitLimit(deps, LIMITS_BILLING.portal, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(limit.retryAfterSeconds);
    const row = await billingRowOf(deps, auth.workspaceId);
    if (row === null) return apiError(404, "not_found", "no such workspace");
    if (row.customer === null) return apiError(409, "no_subscription", "the workspace has no subscription to manage");
    let answer;
    try {
      answer = await stripe.call("POST", "/v1/billing_portal/sessions", [
        ["customer", row.customer],
        ["return_url", `${origin}/account`],
      ]);
    } catch {
      return stripeUnavailable();
    }
    if (answer.status !== 200 || !isObj(answer.body)) return stripeUnavailable();
    if (!stripePage(answer.body.url, "billing.stripe.com")) {
      await refused(deps, "portal_create", "url", auth.workspaceId);
      return stripeUnavailable();
    }
    return json(200, { url: answer.body.url });
  });

  /**
   * POST /api/v1/billing/webhook: Stripe's notices. No credential: the signature is the
   * credential. See the top of this file and handleNotice.
   */
  app.post(BILLING_PATHS.listener, async (c) => {
    const raw = await readCapped(c.req.raw, LISTENER_MAX_BYTES);
    if (raw === "too_large") return listenerRefused();
    if (!(await verifyStripeSignature(c.req.raw.headers.get("stripe-signature"), raw, deps.config.billing!.webhookSecret, deps.now()))) return listenerRefused();
    let event: unknown;
    try {
      event = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
    } catch {
      return listenerRefused();
    }
    if (!isObj(event) || typeof event.type !== "string" || idOf(event.id, "event") === null || !isObj(event.data) || !isObj(event.data.object)) {
      // Signed by Stripe, yet of a shape not taken: noted, so it can be looked at.
      await refused(deps, "notice", !isObj(event) ? "body" : typeof event.type !== "string" ? "type" : idOf(event.id, "event") === null ? "id" : "data", null, isObj(event) ? noticeKind(event) : {});
      return listenerRefused();
    }
    return handleNotice(deps, event.id as string, event.type, event.data.object);
  });
}

/**
 * What kind a signed notice refused for its shape was, for its billing_answer_refused row: its `type`, its top-level
 * `object` and its `api_version` when present and of the expected shape, and which of the top-level keys data,
 * related_object and context it has (names only, as has_<key>: 1). Never a value from inside data, never anything
 * free-form. The audit record takes words only (a letter first, letters, digits and _, at most 40), so each value is
 * written with '.' and '-' as '_' (the version after "v_", as it starts with a digit), and left out when it does not
 * fit then.
 */
function noticeKind(event: Obj): Record<string, string | number> {
  // A word the audit record takes: its shape, and never what looks like part of a secret (activation rework 1 item 5).
  const word = (v: string, prefix = "") => {
    const w = prefix + v.replace(/[.-]/g, "_");
    return recordableWord(w) ? w : null;
  };
  const out: Record<string, string | number> = {};
  if (typeof event.type === "string" && /^[a-z0-9_.]{1,80}$/.test(event.type)) {
    const w = word(event.type);
    if (w !== null) out.type = w;
  }
  if (typeof event.object === "string" && /^[a-z0-9_.]{1,80}$/.test(event.object)) {
    const w = word(event.object);
    if (w !== null) out.object = w;
  }
  if (typeof event.api_version === "string" && /^[0-9a-z.-]{1,40}$/.test(event.api_version)) {
    const w = word(event.api_version, "v_");
    if (w !== null) out.api_version = w;
  }
  for (const k of ["data", "related_object", "context"] as const) if (Object.prototype.hasOwnProperty.call(event, k)) out[`has_${k}`] = 1;
  return out;
}

// ---- The listener's work ----

/** The workspace row whose column holds this Stripe id, or null. */
async function workspaceBy(deps: Deps, column: "stripe_customer_id" | "stripe_subscription_id", id: string): Promise<BillingRow | null> {
  return firstBilled<BillingRow>(deps, (c) => `SELECT ${c} FROM workspace WHERE workspace.${column} = ?`, [id]);
}

/** The workspace a checkout this site made belongs to (stripe_checkout), or null. */
async function workspaceOfCheckout(deps: Deps, checkout: string): Promise<BillingRow | null> {
  return firstBilled<BillingRow>(deps, (c) => `SELECT ${c} FROM workspace WHERE workspace.id = (SELECT bk.workspace_id FROM stripe_checkout bk WHERE bk.id = ?)`, [checkout]);
}

/** How recent a subscription must be, by its own `created`, for its notice to be held for a checkout's. */
export const HOLD_RECENT_MS = 2 * 60 * 60 * 1000;
/** How long after a checkout expired a subscription made then may still be its. */
const HOLD_AFTER_EXPIRY_MS = 10 * 60 * 1000;

/**
 * Whether a notice of a subscription that is not linked may be one a checkout's notice will link
 * soon, and so is held (answered 500, for Stripe to send it again). Only when the subscription
 * was made, by its own `created`, within HOLD_RECENT_MS of now, and: for a customer on a
 * workspace's record, that workspace has a pending checkout; for a customer unknown here, a
 * checkout of this site was made at or before that time and had not expired more than
 * HOLD_AFTER_EXPIRY_MS before it. Every other unlinked notice is taken at once.
 */
async function mayBeOfAPendingCheckout(deps: Deps, obj: Obj, owner: BillingRow | null): Promise<boolean> {
  const created = msOf(obj.created);
  if (created === null || Math.abs(deps.now() - created) > HOLD_RECENT_MS) return false;
  if (owner !== null) return owner.checkout_session !== null;
  const found = await deps.db.first("SELECT 1 AS near FROM stripe_checkout WHERE created_at <= ? AND expires_at > ? LIMIT 1", [created, created - HOLD_AFTER_EXPIRY_MS]);
  return found !== null;
}

/** The subscription a checkout or invoice object names: its `subscription`, or (newer API versions) its parent's. */
function subscriptionNamedBy(obj: Obj): string | null {
  const direct = idOf(obj.subscription, "subscription");
  if (direct !== null) return direct;
  const parent = isObj(obj.parent) && isObj(obj.parent.subscription_details) ? obj.parent.subscription_details.subscription : null;
  return idOf(parent, "subscription");
}

/** The workspace a charge-related object belongs to, through the customer on the charge (read from Stripe when the object names only the charge). */
async function workspaceOfCharge(deps: Deps, obj: Obj, type: string): Promise<BillingRow | null | "unreadable"> {
  let customer = type === "charge.refunded" ? idOf(obj.customer, "customer") : null;
  if (customer === null) {
    const charge = idOf(obj.charge, "charge");
    if (charge === null || deps.stripe === undefined) return null;
    try {
      const a = await deps.stripe.call("GET", `/v1/charges/${charge}`);
      if (a.status !== 200 || !isObj(a.body)) return "unreadable";
      customer = idOf(a.body.customer, "customer");
    } catch {
      return "unreadable";
    }
  }
  return customer === null ? null : workspaceBy(deps, "stripe_customer_id", customer);
}

const RISK_KINDS: Record<string, string> = {
  "charge.refunded": "refund",
  "charge.dispute.created": "dispute",
  "radar.early_fraud_warning.created": "fraud_warning",
};

/**
 * Reads back the workspace's own subscription (the one on its record) and stores it; with no
 * subscription on record, records the notice only. A subscription Stripe no longer has is
 * stored as ended now.
 */
async function readBackOwn(deps: Deps, eventId: string, row: BillingRow, audit: Stmt | null): Promise<Response> {
  if (row.subscription === null) return recordOnly(deps, eventId, audit);
  const read = await readSubscription(deps, row.subscription);
  if (read === null) return listenerRetry();
  const sub = read === "missing" ? goneSubscription(row, deps.now()) : read;
  if (sub === null) return recordOnly(deps, eventId, audit);
  // The customer Stripe names must be the one on record: anything else changes nothing.
  if (row.customer !== null && sub.customer !== row.customer) return recordOnly(deps, eventId, mismatch(deps, row.id, "customer_differs"));
  const stored = await storeSubscription(deps, eventId, row, sub, null, audit);
  // Plan 14: a plan change in hand is settled with what Stripe now says (the bank approved it, or its pending update
  // lapsed and its invoice is voided). Never throws and never changes this answer.
  if (stored === "stored" || stored === "unchanged") await settleAfterNotice(deps, row.id, (id, d) => subscriptionFacts(d, id), null, NOTICE_ROOM);
  return answerFor(deps, eventId, row, stored);
}

const ACTED = [
  "checkout.session.completed",
  "checkout.session.async_payment_succeeded",
  "checkout.session.async_payment_failed",
  "customer.subscription.created",
  "customer.subscription.updated",
  "customer.subscription.deleted",
  // Plan 14: Stripe's own word that a plan change's pending update lapsed or was applied: read back, and the change settled.
  "customer.subscription.pending_update_expired",
  "customer.subscription.pending_update_applied",
  "invoice.paid",
  "invoice.payment_failed",
  ...Object.keys(RISK_KINDS),
];

/**
 * One verified notice. A notice already recorded answers 200 and does nothing. The notice is
 * recorded in the same batch as what it changed, so one answered 500 (a read that failed, a
 * write whose read went stale, a subscription not linked yet) is not recorded and is taken
 * again when Stripe resends it.
 */
async function handleNotice(deps: Deps, eventId: string, type: string, obj: Obj): Promise<Response> {
  if (!ACTED.includes(type)) return listenerTaken();
  if ((await deps.db.first("SELECT 1 AS seen FROM stripe_event WHERE id = ?", [eventId])) !== null) return listenerTaken();

  if (type.startsWith("checkout.session.")) {
    const checkout = idOf(obj.id, "checkout");
    if (checkout === null) return recordOnly(deps, eventId, null);
    const row = await workspaceOfCheckout(deps, checkout);
    if (row === null) {
      // No checkout of this site: nothing is granted. When its customer is on a workspace's
      // record, that workspace is told in its audit record; nothing of it changes.
      const customer = idOf(obj.customer, "customer");
      const owner = customer === null ? null : await workspaceBy(deps, "stripe_customer_id", customer);
      return recordOnly(deps, eventId, auditStatement(deps, { event: "billing_checkout_unmatched", workspaceId: owner?.id ?? null, detail: { live: owner !== null && isLive(owner.status) ? 1 : 0 } }));
    }
    const paid = type !== "checkout.session.async_payment_failed" && obj.payment_status === "paid";
    if (obj.client_reference_id !== row.id) return recordOnly(deps, eventId, mismatch(deps, row.id, "reference_differs", paid));
    if (type === "checkout.session.async_payment_failed") {
      return recordOnly(deps, eventId, auditStatement(deps, { event: "billing_payment_failed", workspaceId: row.id, detail: { stage: "checkout" } }));
    }
    if (type === "checkout.session.async_payment_succeeded" && obj.payment_status !== "paid") return recordOnly(deps, eventId, null);
    const subId = subscriptionNamedBy(obj);
    if (subId === null) return recordOnly(deps, eventId, null);
    // Another subscription is live on this workspace already: never replaced, only recorded.
    if (row.subscription !== null && row.subscription !== subId && isLive(row.status)) {
      return recordOnly(deps, eventId, auditStatement(deps, { event: "billing_second_subscription", workspaceId: row.id }));
    }
    const sub = await readSubscription(deps, subId);
    if (sub === null || sub === "missing") return listenerRetry();
    const named = idOf(obj.customer, "customer");
    if ((named !== null && named !== sub.customer) || (row.customer !== null && row.customer !== sub.customer)) return recordOnly(deps, eventId, mismatch(deps, row.id, "customer_differs", paid));
    return answerFor(deps, eventId, row, await storeSubscription(deps, eventId, row, sub, checkout), paid);
  }

  if (type.startsWith("customer.subscription.")) {
    const subId = idOf(obj.id, "subscription");
    if (subId === null) return recordOnly(deps, eventId, null);
    const row = await workspaceBy(deps, "stripe_subscription_id", subId);
    if (row === null) {
      // Not linked (yet): a subscription is linked by its checkout alone. While a checkout is
      // pending, this may be its subscription with the checkout's notice still to come: it is
      // answered 500 so it comes back after that. Otherwise one of a customer on record is noted
      // against that workspace, and changes nothing.
      const customer = idOf(obj.customer, "customer");
      const owner = customer === null ? null : await workspaceBy(deps, "stripe_customer_id", customer);
      if (await mayBeOfAPendingCheckout(deps, obj, owner)) return listenerRetry();
      return recordOnly(deps, eventId, owner === null ? null : auditStatement(deps, { event: "billing_unlinked_subscription", workspaceId: owner.id }));
    }
    return readBackOwn(deps, eventId, row, null);
  }

  if (type.startsWith("invoice.")) {
    const customer = idOf(obj.customer, "customer");
    if (customer === null) return recordOnly(deps, eventId, null);
    const row = await workspaceBy(deps, "stripe_customer_id", customer);
    if (row === null) return recordOnly(deps, eventId, null);
    // A plan change's payment (Plan 14) has its own stage: it is no renewal.
    const stage = obj.billing_reason === "subscription_update" ? "plan_change" : "renewal";
    const audit = type === "invoice.payment_failed" ? auditStatement(deps, { event: "billing_payment_failed", workspaceId: row.id, detail: { stage } }) : null;
    return readBackOwn(deps, eventId, row, audit);
  }

  // The three risk notices: noted against the workspace, then the same read-back.
  const row = await workspaceOfCharge(deps, obj, type);
  if (row === "unreadable") return listenerRetry();
  if (row === null) return recordOnly(deps, eventId, null);
  return readBackOwn(deps, eventId, row, auditStatement(deps, { event: "billing_risk", workspaceId: row.id, detail: { kind: RISK_KINDS[type] } }));
}

// ---- Deleting an account ----

/**
 * The most calls one open checkout's settling may take (counted, 0.1.119 rework): who acts (1: an admin's username), the
 * expire's started row (2, with its retry), the expire and the read after it (2); for a paid checkout's subscription,
 * its read (1, and 1 more for the billing_answer_refused row readSubscription writes when the answer's shape is
 * refused), its started row (2), its cancel and the read after it (2, and 1 more for that read's refused row); then its
 * two records, what it did and the settling with what it read (2 each, with their retries). 16 in all, an upper bound
 * (the read after the cancel is made only when the cancel gave no answer); test/intent-audit.test.ts meters it.
 */
const CALLS_PER_CHECKOUT = 16;

/**
 * Cancels a subscription for a deletion and tells this request's own cancel from a state it only read (rework round
 * 7, Q2): Stripe is asked first; a subscription already over there was not cancelled by this request (`act` false),
 * nor one whose DELETE gave no answer and that a read then found over. Only a DELETE that returned a final status is
 * this request's act, recorded by it whatever happens to the stored state. "missing": Stripe has no such subscription
 * (a read); null: no definite answer.
 */
async function cancelForDeletion(deps: Deps, id: string, started: () => Promise<boolean>, releaseStarted?: () => Promise<boolean>): Promise<{ sub: Subscription; act: boolean } | "missing" | null> {
  if (deps.stripe === undefined) return null;
  const before = await readSubscription(deps, id);
  if (before === "missing") return "missing";
  if (before !== null && isFinal(before.status)) return { sub: before, act: false };
  // Any schedule still on the subscription (one made or edited in Stripe, which no record releases) is released first,
  // after its own started row, so the cancel never runs into it (sandbox fixes 3: a schedule manages its subscription's
  // cancelling, sandbox 2026-12-11).
  if (before !== null && before.schedule !== null && releaseStarted !== undefined) {
    if (!(await releaseStarted())) return null;
    if ((await releaseSchedule(deps, before.schedule, `plan_change_release_delete_${id}_${downNonce()}`)) === null) return null;
  }
  // Its started row before the cancel (0.1.119); not written, Stripe is asked to change nothing.
  if (!(await started())) return null;
  try {
    const a = await deps.stripe.call("DELETE", `/v1/subscriptions/${id}`);
    if (isMissing(a.status, a.body)) return "missing";
    if (a.status === 200 && isObj(a.body)) {
      const sub = subscriptionOf(a.body, id);
      if (sub !== null && isFinal(sub.status)) return { sub, act: true };
    }
  } catch {
    // No answer: asked again below; whatever it finds is a read.
  }
  const read = await readSubscription(deps, id);
  return read === "missing" ? "missing" : read !== null && isFinal(read.status) ? { sub: read, act: false } : null;
}

/**
 * Settles one open checkout of a workspace being deleted: it must be closed at Stripe first.
 * Stripe says it expired (now or before), or has no such checkout: done. Stripe says it was
 * paid: its subscription is cancelled first (cancelForDeletion). Anything else: "failed".
 */
async function settleCheckout(deps: Deps, workspaceId: string, adminId: string, id: string, expiresRead: number, own: string | null, missingIsGone: boolean): Promise<"ok" | "failed"> {
  if (deps.stripe === undefined) return "failed";
  let state: "expired" | "complete" | "missing" | null = null;
  let body: Obj | null = null;
  // True when this request expired it at Stripe (not one found expired already): recorded (rework round 6, N4).
  let expiredHere = false;
  const by = await cancelledBy(deps, adminId);
  // Its started row before the expire (0.1.119); not written, Stripe is asked to change nothing. A started row with no
  // result row after it means the act was started, and either its answer never came or Stripe found nothing to change
  // (the checkout already expired, or paid, so this request expired nothing): look at Stripe.
  if (!(await startedRow(deps, adminId, workspaceId, "checkout_expire", by))) return "failed";
  try {
    const a = await deps.stripe.call("POST", `/v1/checkout/sessions/${id}/expire`);
    if (a.status === 200 && isObj(a.body) && a.body.status === "expired") {
      state = "expired";
      expiredHere = true;
    }
    else if (isMissing(a.status, a.body)) state = "missing";
  } catch {
    // No answer: what Stripe holds is asked below.
  }
  if (state === null) {
    try {
      const a = await deps.stripe.call("GET", `/v1/checkout/sessions/${id}`);
      if (isMissing(a.status, a.body)) state = "missing";
      else if (a.status === 200 && isObj(a.body) && a.body.id === id && (a.body.status === "expired" || a.body.status === "complete")) {
        state = a.body.status;
        body = a.body;
      }
    } catch {
      // No answer: failed below.
    }
  }
  if (state === null) return "failed";
  type Row = { event: "billing_cancelled_for_deletion" | "billing_checkout_expired"; detail: Record<string, string | number | null> };
  // What this request did at Stripe (its own call returned the proof) is recorded by it, exactly once, whatever another
  // request wrote meanwhile; what it only read is recorded at most once, guarded on the checkout's settling (rework
  // round 7, Q1).
  const acts: Row[] = [];
  const reads: Row[] = [];
  if (expiredHere) acts.push({ event: "billing_checkout_expired", detail: { ...by } });
  if (state === "complete") {
    const sub = body === null ? null : subscriptionNamedBy(body);
    // The workspace's own subscription is cancelled already (prepareDeletion); any other is cancelled here.
    if (sub !== null && sub !== own) {
      const cancelled = await cancelForDeletion(deps, sub, () => startedRow(deps, adminId, workspaceId, "subscription_cancel", by, { checkout: 1 }));
      if (cancelled === null) return "failed";
      // Stripe has no such subscription (rework round 6, N1): never recorded as a cancel. The billing sweep takes
      // no 404 as proof, as for the workspace's own subscription (missingAllowsRemoval); an admin's delete
      // records that it was missing.
      if (cancelled === "missing" && !missingIsGone && !missingAllowsRemoval()) return "failed";
      if (cancelled === "missing") reads.push({ event: "billing_cancelled_for_deletion", detail: { checkout: 1, missing: 1, ...by } });
      else if (cancelled.act) acts.push({ event: "billing_cancelled_for_deletion", detail: { checkout: 1, ...by } });
    }
  }
  // Tried twice (rework round 8, R1). Both failing, the step fails and the act is in no record: a later call finds the
  // checkout expired or the subscription over at Stripe, a state it only reads, and claims no act it cannot know it did.
  if (acts.length > 0) {
    const written = await recordTwice(deps, acts.map((r) => auditStatement(deps, { event: r.event, userId: adminId, workspaceId, detail: r.detail })));
    if (written !== "ok" && written !== "exists") return "failed";
  }
  // Settled: it is no longer open, so a later delete request does not ask again; guarded on the end that was read,
  // so of two requests only one settles it, and only that one writes the rows it read.
  const settled = await recordTwice(deps, [
    { sql: "UPDATE stripe_checkout SET expires_at = ? WHERE id = ? AND workspace_id = ? AND expires_at = ?", params: [deps.now(), id, workspaceId, expiresRead] },
    ...reads.map((r) => auditStatement(deps, { event: r.event, userId: adminId, workspaceId, detail: r.detail }, { onlyAfterOneChange: true })),
  ]);
  return settled === "failed" ? "failed" : "ok";
}

/** Who cancelled for a deletion, as the row records it (rework round 5, K2 and K6): the billing sweep, or the admin by username. */
async function cancelledBy(deps: Deps, adminId: string): Promise<Record<string, string | null>> {
  return adminId === SWEEP_ACTOR ? { by: "billing_sweep" } : { actor: await actorNameOf(deps.db, adminId) };
}

/**
 * Before an account and its workspace are deleted (src/account-removal.ts, after the removal is
 * recorded, so the account can no longer be enabled meanwhile): the workspace's subscription is
 * cancelled at Stripe, at once, and stored as ended with an audit row; then every checkout of it
 * that has not expired is closed at Stripe (settleCheckout), within the calls `room` allows.
 * "ok" when all is settled (and at once, with no call, without billing); "more" when checkouts
 * are left for the next request; "failed" when Stripe gave no definite answer, and then nothing
 * may be deleted. `missingIsGone` false (the billing sweep): Stripe's 404 for the subscription is
 * "failed" too, never "gone".
 */
export async function prepareDeletion(deps: Deps, workspaceId: string, adminId: string, room: (cost: number) => boolean, missingIsGone = true): Promise<"ok" | "more" | "failed"> {
  if (!billingConfigured(deps.config)) return "ok";
  const row = await billingRowOf(deps, workspaceId);
  if (row === null) return "ok";
  // A move to Personal scheduled at Stripe is released first (Plan 14 step 3).
  const released = await releaseScheduleForDeletion(deps, workspaceId, adminId, room);
  if (released !== "ok") return released;
  // 0.1.62: every subscription on record that is not definitely over (`canceled`,
  // `incomplete_expired`) is cancelled first, `unpaid` included, which could still be paid.
  if (row.subscription !== null && !isFinal(row.status)) {
    // Counted (0.1.119 rework): who acts (1: an admin's username), the subscription's read (1, and 1 more for the
    // billing_answer_refused row readSubscription writes when the answer's shape is refused), its started row (2, with
    // its retry), its cancel and the read after it (2, and 1 more for that read's refused row), its record (2) and, when
    // its guard fails, the record again (2). 12, an upper bound: test/intent-audit.test.ts meters the worst path at 11.
    // With a schedule still on it: its started row (2) and its release (2) too, so 16.
    if (!room(16)) return "more";
    const by = await cancelledBy(deps, adminId);
    const cancelled = await cancelForDeletion(deps, row.subscription, () => startedRow(deps, adminId, workspaceId, "subscription_cancel", by), () => startedRow(deps, adminId, workspaceId, "schedule_release", by));
    if (cancelled === null) return "failed";
    // The billing sweep takes no 404 as proof that a subscription is gone (missingAllowsRemoval).
    if (cancelled === "missing" && !missingIsGone && !missingAllowsRemoval()) return "failed";
    // Each write is guarded on the subscription and the status read (rework round 7, Q2): of two requests only one
    // stores it. A cancel this request did itself is recorded by it in that write; if the write is undone (another
    // request, or a notice that stored another subscription meanwhile: Q3), it is recorded all the same, unguarded,
    // with `record_changed`, and the step fails for this run only (round 6, M1: never a throw that stops the sweep).
    // A state only read (already over, or missing) is recorded at most once, never as this request's act.
    // Each write is tried twice with the same row id (recordTwice, rework round 8 R1): a write that failed once is
    // recorded once; one that failed twice fails the step, never throws (the caller retries later).
    if (cancelled === "missing") {
      // Stripe has no such subscription: stored as ended, and recorded once (rework round 5, K2).
      const r = await recordTwice(deps, [
        { sql: "UPDATE workspace SET subscription_status = 'canceled', subscription_ended_at = coalesce(subscription_ended_at, ?) WHERE id = ? AND stripe_subscription_id = ? AND subscription_status IS ?", params: [deps.now(), workspaceId, row.subscription, row.status] },
        auditStatement(deps, { event: "billing_cancelled_for_deletion", userId: adminId, workspaceId, detail: { missing: 1, ...by } }, { onlyAfterOneChange: true }),
      ]);
      if (r !== "ok") return "failed";
    } else {
      const rowId = newAuditId();
      const r = await recordTwice(deps, [
        {
          sql: "UPDATE workspace SET subscription_status = ?, subscription_ended_at = ? WHERE id = ? AND stripe_subscription_id = ? AND subscription_status IS ?",
          params: [cancelled.sub.status, cancelled.sub.endedAt ?? deps.now(), workspaceId, row.subscription, row.status],
        },
        ...(cancelled.act ? [auditStatement(deps, { event: "billing_cancelled_for_deletion", userId: adminId, workspaceId, detail: by }, { onlyAfterOneChange: true, id: rowId })] : []),
      ]);
      if (r === "failed") return "failed";
      // "exists": the first try was committed after all, so this step is done; the voids and the checkouts follow
      // (0.1.119 rework: never a return from the whole delete here).
      if (r === "guard") {
        // The record changed meanwhile, or the first try was committed after all (its retry then finds the state
        // stored): the act is written on its own with the same id, never read first (0.1.119: a read can fail). Its
        // id taken means the first try's row is there: committed, one row, and this step is done.
        const again = cancelled.act ? await recordTwice(deps, [auditStatement(deps, { event: "billing_cancelled_for_deletion", userId: adminId, workspaceId, detail: { ...by, record_changed: 1 } }, { id: rowId })]) : null;
        if (again !== "exists") return "failed";
      }
    }
  }
  // Its open invoices are voided (second review N3), each request until none is left open.
  if (row.subscription !== null) {
    // Counted (0.1.119 rework): the list (1), who voids (1), its started row (2) and its record (2), with their retries;
    // each void asks room(3) itself (the void, and the record after it).
    if (!room(6)) return "more";
    const voided = await voidOpenInvoices(deps, workspaceId, adminId, row.subscription, room);
    if (voided !== "ok") return voided;
  }
  // A plan change in hand whose own invoice may still be paid (a bank approval, a payment in flight, a refused card's
  // void not confirmed), also of a subscription the record no longer names: voided, after its started row (merge gate B5).
  const changeVoided = await voidPlanChangeInvoice(deps, workspaceId, adminId, room);
  if (changeVoided !== "ok") return changeVoided;
  if (!room(1)) return "more";
  const open = await deps.db.all<{ id: string; expires_at: number }>("SELECT id, expires_at FROM stripe_checkout WHERE workspace_id = ? AND expires_at > ? ORDER BY id LIMIT 20", [workspaceId, deps.now()]);
  for (const c of open) {
    if (!room(CALLS_PER_CHECKOUT)) return "more";
    if ((await settleCheckout(deps, workspaceId, adminId, c.id, c.expires_at, row.subscription, missingIsGone)) === "failed") return "failed";
  }
  return open.length === 20 ? "more" : "ok";
}

/**
 * The audit rows that are billing problems: a paid checkout no workspace stored, a second paid
 * subscription of one workspace, and a paid checkout that named a workspace's checkout but not
 * its reference or its customer (customer_taken, customer_differs, reference_differs); and (Plan 14) a
 * plan change's invoice paid without the change, or for more than was confirmed. Each is
 * money taken without access, for the admin to look at in Stripe.
 */
const PROBLEM =
  "(event IN ('billing_checkout_unmatched', 'billing_second_subscription', 'billing_answer_refused', 'billing_removal_stopped', 'billing_checkout_paid_unlinked', 'billing_price_mismatch') OR (event = 'billing_checkout_mismatch' AND json_extract(detail, '$.paid') = 1)" +
  // Plan 14: a plan change's invoice paid without Stripe changing the price, for more than was confirmed, paid after a
  // refused card (late), or a change stuck at Stripe.
  " OR (event = 'plan_change_outcome' AND (json_extract(detail, '$.outcome') IN ('paid_unapplied', 'stuck') OR json_extract(detail, '$.differs') = 1 OR json_extract(detail, '$.late') = 1)))";

/** The billing problems the site's admin should look at: the count, and the newest rows (event, workspace, time). */
export async function billingProblems(deps: Deps): Promise<{ count: number; recent: { event: string; workspace_id: string | null; at: number }[] }> {
  const rows = await deps.db.all<{ event: string; workspace_id: string | null; at: number; n: number }>(
    `SELECT event, workspace_id, at, (SELECT count(*) FROM audit WHERE ${PROBLEM}) AS n FROM audit WHERE ${PROBLEM} ORDER BY at DESC, id LIMIT ?`,
    [BILLING_PROBLEMS_LISTED],
  );
  return { count: rows[0]?.n ?? 0, recent: rows.map((r) => ({ event: r.event, workspace_id: r.workspace_id, at: r.at })) };
}

// ---- The plans' prices ----

/** The admin summary's billing_price, from what the last read of the prices found (src/billing-prices.ts). */
export { priceSummary, priceSummaryOf } from "./billing-prices.ts";

/** True for Stripe's refusal of a new checkout's price (400 on line_items[0][price]): archived or deleted since it was read. */
function priceRefused(status: number, body: unknown): boolean {
  return status === 400 && isObj(body) && isObj(body.error) && typeof body.error.param === "string" && body.error.param.startsWith("line_items[0][price]");
}

/**
 * The refusal of a checkout whose plan or price is not the one sold now: the page reloads and shows
 * the prices of now, with its plain sentence (PRICES_CHANGED, src/dash/billing.ts). Nothing was made.
 */
function pricesChanged(): Response {
  // UNAPPROVED wording
  return apiError(409, "prices_changed", "this plan's price is not the one the page showed; reload the page to see the price now");
}

/**
 * The refusal of a checkout while the plans' prices are not known: Stripe could not be asked, or
 * has no monthly Essentials price, or refused the price it gave (src/billing-prices.ts). Nothing was
 * made. The Subscribe page shows its plain sentence (PRICES_UNKNOWN, src/dash/billing.ts).
 */
function pricesUnknown(): Response {
  // UNAPPROVED wording
  return apiError(503, "prices_unknown", "the plans' prices could not be read from Stripe just now; no checkout was made, try again in a few minutes");
}

/** The line for a subscription whose price is none the site sells, of no plan's lookup key, and of another period than the plan stored (planToStore). Fixed text: never an id or an amount. */
// UNAPPROVED wording
export const PRICE_UNKNOWN_PLAN = "billing: a subscription's price is none the site sells and has no plan's lookup key, and its billing period is not the one of the plan stored, so it is stored as Mythicshot Essentials of its period. Look at the subscription's price in Stripe.";
