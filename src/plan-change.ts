// Changing plan from the dashboard (Plan 14, step 2): a Mythicshot Personal subscriber moves up to Mythicshot
// Essentials, yearly or monthly, from the Account page's Billing card, with the exact figures first and one
// confirmation. Two requests, both registered only on a site with billing (billingConfigured), self-hosted or not:
//
// - POST /api/v1/billing/plan-change/preview, {"plan": "yearly" | "monthly"}: Stripe's own preview of the invoice the
//   change makes (POST /v1/invoices/create_preview), passed through, never worked out here; with the card Stripe will
//   charge (brand and last four as Stripe gives them) and the screen's words. What was shown is kept in
//   workspace.plan_change (migration 0051) under a random token.
// - POST /api/v1/billing/plan-change, {"token": "<the preview's token>"}: changes the price on the EXISTING
//   subscription at Stripe (POST /v1/subscriptions/<id>), never a cancel and a new sale, with the billing date reset
//   to now ("a new year starts today").
//
// What the money rule promises (rework rounds 1 to 3, after the sandbox of 2026-12-10). The monthly move changes the
// interval, so it is pinned: its preview and its change name the same proration date, and Stripe charges what was
// shown (the change's side is still UNCONFIRMED below). The yearly move keeps the interval and needs the billing date
// reset, beside which Stripe refuses a proration date, so it cannot be pinned: the confirmation asks Stripe for the same
// preview again, in the same request, and refuses unless every figure the step showed is the same (the amount due,
// total, tax, the credit left, the unused part, the new plan's amount, the payment method, and the start and renewal
// days as the page writes them), then sends the change at once. Stripe works out the invoice a moment later. What follows:
// - An invoice Stripe leaves unpaid (the bank's approval, a refused card) for more than was confirmed is voided at once:
//   nothing is charged, and the subscriber is told it did not go through.
// - An invoice Stripe pays at once for more than was confirmed (at most the proration of those moments: a rounding cent
//   on a per-second proration, a day's worth if the two straddle midnight UTC by Stripe's day) is a billing problem
//   (`differs`), and by the owner's decision of 10 Dec 2026 the difference is added to the customer's credit at Stripe,
//   once, up to CREDIT_CAP; more than that is only recorded and mailed to the operator, for a person.
//
// Safety:
// - Data isolation: a session alone (never a token), and the workspace is the session's; a body names a plan or a
//   token and nothing else (any other key is refused). Another workspace's token is a token this one never had.
//   When Teams roles arrive, both routes need a role check (only who may pay may change plan).
// - Once: a confirmation takes the change in hand with a compare-and-set on the column's exact text, with a fresh claim
//   nonce, in the same batch as its audit row (plan_change_requested, the "about to do this" row: no row, no change at
//   Stripe); a double click, a second tab or a second re-take finds it taken. Stripe's Idempotency-Key is made of the
//   workspace and the token, so a resend after a lost answer replays Stripe's first answer and never makes a second change.
// - The plan here changes only when Stripe's signed notice says the subscription has the new price (0.1.82's rule):
//   the change is sent with payment_behavior=pending_if_incomplete, so Stripe keeps the old price until it is paid.
// - Nothing payable is left without a record: any state in which Stripe may hold something of the change (a lost
//   answer, a claim gone stale, a refused card whose void is not confirmed, the bank's approval, a payment in flight)
//   is settled from Stripe's own facts before a new preview, at every notice, and by the daily billing sweep
//   (src/plan-change-rules.ts, cleanUp): while Stripe holds a pending update nothing is voided under it; once it is gone
//   with the old price, the change's invoice and every open invoice of the subscription made since the first claim are
//   voided. A new preview never replaces such a record before that has a definite answer.
//
// Stripe's answers are never rendered, logged or put in an answer beyond the figures, the card's brand and last four,
// and Stripe's own page for the payment. The audit rows hold the workspace, the account, the plans, an amount and its
// currency, and short words; never a Stripe id or an address.
import type { Hono } from "hono";
import { auditStatement } from "./audit.ts";
import { requireAuth } from "./auth.ts";
import { billingRowOf, closing, deletingAccount, paidOfRow, refused, stripePage, stripeUnavailable, subscriptionOf, tooMany, trusted, SUBSCRIPTION_ENDED, type Subscription } from "./billing.ts";
import { billingConfigured, isReadOnly, priceWordsOf, stripeDecimals, WHOLE_UNIT_CURRENCIES, type BillingRow, type PriceList, type Standing } from "./billing-rules.ts";
import { pricesOf } from "./billing-prices.ts";
import { apiError, json, readCapped } from "./http.ts";
import {
  CLAIM_STALE_MS,
  PLAN_CHANGE_MORE_WORDS as U,
  TARGET_NAMES,
  changeCas,
  claimBusy,
  cleanUp,
  movesOffered,
  needsCleanUp,
  outcomeRow,
  readChange,
  recordOf,
  creditFields,
  decidedAs,
  giveCredit,
  stopCollection,
  voidChangeInvoice,
  voidLeftOpen,
  writeChange,
  type ChangeRecord,
  type Figures,
  type SubFacts,
  type Target,
} from "./plan-change-rules.ts";
import { DOWN_OPEN_STATES, downBusy, downOf, needsPersonOrRetry } from "./plan-change-down-rules.ts";
import { downConfirm, downPreview, downUndo, type Kit } from "./plan-change-down.ts";
import { settleAfterNotice } from "./plan-change-rules.ts";
import { isNotNullViolation, type Deps } from "./ports.ts";
import { LIMITS_BILLING, hitLimit, workspaceKey } from "./rate.ts";
import { SUBREQUEST_BUDGET } from "./budget.ts";
import type { StripeForm } from "./stripe.ts";

/**
 * What the sandbox confirmed (test mode, 2026-12-10, API 2026-11-18.endive), each one constant, and what it has not.
 * CONFIRMED: the preview's anchor as an object and no proration date beside it; the monthly preview with a pinned
 * proration date and no anchor; the change's anchor as an object (`billing_cycle_anchor[type]=now`; the plain string is
 * refused); `expand[]=latest_invoice.payments` (deeper is refused: more than 4 levels), each payment's status and its
 * payment intent's id, the intent read with GET /v1/payment_intents/<id>; payment_behavior=pending_if_incomplete with
 * the anchor reset (a good card: 200, price changed, no pending update, invoice paid for exactly the previewed amount);
 * the change's invoice tagged subscription_update, its subscription under parent.subscription_details, no top-level one.
 */
export const CONFIRMED = {
  updateAnchor: ["billing_cycle_anchor[type]", "now"] as const,
  updateExpand: "latest_invoice.payments",
  paymentBehavior: "pending_if_incomplete",
} as const;

/** Every entry below is UNCONFIRMED in the sandbox; beside each, what the code does if it is false, and whether that is safe for money. */
export const UNCONFIRMED = {
  // UNCONFIRMED in the sandbox: the monthly change with a pinned proration date and no anchor (the preview takes it).
  // Refused (400): stripe_refused, nothing changed. Ignored: the charge could differ by the moments between the second
  // preview and the change, detected and recorded, and credited up to CREDIT_CAP as the yearly move is (rework round 4,
  // F7; over the cap, mailed to the operator). Safe.
  monthlyProration: "proration_date",
  // UNCONFIRMED in the sandbox: whether a refused card answers 200 with a pending update or 402. Both are handled: the
  // change's open invoice voided, or every open invoice of the change found and voided. Safe.
  failedCard: "200 with pending_update, or 402",
  // UNCONFIRMED in the sandbox: that a void is allowed on a refused card's invoice and discards Stripe's pending update.
  // Either way: nothing is voided under a live pending update, a new preview answers plan_change_blocked, and once it
  // lapses everything open is voided first. Safe.
  voidDiscardsPending: false,
  // UNCONFIRMED in the sandbox: a bank approval's payment intent status (requires_action), what happens to its invoice
  // at the lapse (about 23 hours), and whether the lapse sends pending_update_expired. Handled from Stripe's own facts
  // (the pending update and the price) at every notice, the next preview and the daily sweep; never from a clock. Safe.
  lapseHours: 23,
} as const;

/** The two requests' paths. */
export const PLAN_CHANGE_PATHS = {
  preview: "/api/v1/billing/plan-change/preview",
  confirm: "/api/v1/billing/plan-change",
  /** Plan 14 step 3: "Keep my current plan", the undo of a scheduled move to Personal (src/plan-change-down.ts). */
  undo: "/api/v1/billing/plan-change/undo",
} as const;

/** How long a preview may be confirmed, and a lost answer sent again: older ones are asked again. */
export const PREVIEW_LIFE_MS = 15 * 60 * 1000;
export { CLAIM_STALE_MS };
/**
 * The most calls a clean-up may take inside a preview and still leave it its own (G4): the budget less a preview's worst
 * before it (13: the session, the count, the row with a heal, the delete check, the record) and after it (8: the
 * subscription and the customer's card, the prices, Stripe's preview, the write, a refused row).
 */
const PREVIEW_AFTER_CLEANUP = SUBREQUEST_BUDGET - 13 - 8;
/** The most bytes a body is read to. */
const BODY_MAX = 256;
/** The preview's anchor, as the sandbox takes it (CONFIRMED 2026-12-10): an object; no proration date beside it. */
const PREVIEW_ANCHOR = ["subscription_details[billing_cycle_anchor][type]", "now"] as const;

/**
 * The confirmation step's words (the approved mockup, Files/Mythicshot plan change; render.mjs), each figure Stripe's.
 * The sentences the mockup does not cover are in PLAN_CHANGE_MORE_WORDS (src/plan-change-rules.ts).
 */
export const CONFIRM_WORDS = {
  moveTo: "Move to ",
  oneYear: "Mythicshot Essentials, one year",
  monthly: "Mythicshot Essentials, monthly",
  aMonth: " a month",
  unused: "Unused part of your Personal year",
  unusedCredit: "Unused part of your Personal year, kept as credit",
  chargedToday: "Charged today",
  chargedTo: "Charged today to ",
  ending: " ending ",
  atOnce: "Your plan changes at once: 5 GB from today.",
  renews: " It renews on ",
  renewsFor: " for ",
  creditPays: " The credit pays the first ",
  monthsAnd: " months and ",
  ofThe: " of the ",
  semicolonYour: "; your ",
  isCharged: " is charged ",
  on: " on ",
  andThen: " and ",
  afterThat: " after that.",
  pay: "Pay ",
  andChange: " and change plan",
  change: "Change plan",
  stop: ".",
} as const;

// ---- Words and figures ----

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** A date as the dashboard writes it, "28 February 2027": the UTC day, as every billing date is shown. */
export function dayWords(ms: number): string {
  const d = new Date(ms);
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}

/** An amount with its currency's decimals always shown ("$70.00", "-$18.00"), as the confirmation's lines write it. */
export function moneyWords(amount: number, currency: string): string {
  const code = currency.toUpperCase();
  const digits = stripeDecimals(code);
  const shown = WHOLE_UNIT_CURRENCIES.includes(currency.toLowerCase()) ? 0 : digits;
  try {
    return new Intl.NumberFormat("en-US", { style: "currency", currency: code, minimumFractionDigits: shown, maximumFractionDigits: shown }).format(amount / 10 ** digits);
  } catch {
    return `${(amount / 10 ** digits).toFixed(digits)} ${code}`;
  }
}

/** An amount as a sentence writes a price ("$70", "$9.50"): priceWordsOf without its period. */
function priceAlone(amount: number, currency: string): string {
  return priceWordsOf({ amount, currency, interval: "year" }).replace(/ a year$/, "");
}

/**
 * A card as the confirmation names it, "Visa ending 4242": the brand as Stripe gives it (display_brand, else brand),
 * its words capitalised (a word of three letters or fewer in capitals), and the last four. No brand is written here.
 */
export function cardWords(card: { brand: string; last4: string }): string {
  const words = card.brand.split("_").filter((w) => w !== "");
  // Each word capitalised ("American Express", "Diners Club"); a word of three letters or fewer in capitals ("JCB").
  const brand = words.map((w) => (w.length <= 3 ? w.toUpperCase() : w[0]!.toUpperCase() + w.slice(1))).join(" ");
  return `${brand}${CONFIRM_WORDS.ending}${card.last4}`;
}

// The mockup has "two" and "third"; every other number word and ordinal below is not in it:
// Approved wording (Alex, 10 Dec 2026) (number words and ordinals other than "two" and "third")
const NUMBER_WORDS = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const ORDINALS = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth"];
const numberWord = (n: number) => NUMBER_WORDS[n] ?? String(n);
/** An ordinal as the sentence writes it: a word up to twelfth, then digits with their own suffix (13th, 21st, 22nd, 23rd, 111th), as the approved note says. */
export function ordinalWords(n: number): string {
  if (ORDINALS[n] !== undefined && n > 0) return ORDINALS[n]!;
  const tens = n % 100;
  const suffix = tens >= 11 && tens <= 13 ? "th" : n % 10 === 1 ? "st" : n % 10 === 2 ? "nd" : n % 10 === 3 ? "rd" : "th";
  return `${n}${suffix}`;
}
const ordinal = ordinalWords;

/** `anchor` moved on by whole months of Stripe's calendar from its own day: a day past the month's end is its last day. */
export function monthsAfter(anchor: number, months: number): number {
  const d = new Date(anchor);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth() + months;
  const last = new Date(Date.UTC(y, m + 1, 0)).getUTCDate();
  return Date.UTC(y, m, Math.min(d.getUTCDate(), last), d.getUTCHours(), d.getUTCMinutes(), d.getUTCSeconds());
}

// ---- Reading Stripe ----

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const whole = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v);
const secondsMs = (v: unknown): number | null => (whole(v) && v > 0 && v < 1e11 ? v * 1000 : null);

/** A card as Stripe gives it, with the id of its payment method (pm_…), which the record keeps in place of any card detail (D4). */
type Card = { brand: string; last4: string; pm: string };
/**
 * The subscription as a change needs it: Stripe's read-back, its one item, whether Stripe holds a pending update, and
 * its default payment method: a card, "not_card" (Stripe gave one that is not a card), or null (Stripe gave none).
 */
type Changeable = { sub: Subscription; item: string; pending: boolean; card: Card | "not_card" | null };

/** The card a subscription's default payment method is, expanded, as Stripe gives it; "not_card" for another kind; null for none. */
function cardOf(pm: unknown): Card | "not_card" | null {
  if (!isObj(pm)) return null;
  if (pm.type !== "card" || !isObj(pm.card)) return "not_card";
  const brand = typeof pm.card.display_brand === "string" ? pm.card.display_brand : pm.card.brand;
  const last4 = pm.card.last4;
  if (typeof brand !== "string" || !/^[a-z][a-z_]{0,29}$/.test(brand) || typeof last4 !== "string" || !/^[0-9]{4}$/.test(last4)) return null;
  if (typeof pm.id !== "string" || !/^(?:pm|card|src)_[A-Za-z0-9_]{1,250}$/.test(pm.id)) return null;
  return { brand, last4, pm: pm.id };
}

function changeableOf(b: Obj, id: string): Changeable | null {
  const sub = subscriptionOf(b, id);
  if (sub === null || !isObj(b.items) || !Array.isArray(b.items.data) || b.items.data.length !== 1 || !isObj(b.items.data[0])) return null;
  const item = b.items.data[0].id;
  if (typeof item !== "string" || !/^si_[A-Za-z0-9_]{1,250}$/.test(item)) return null;
  // An old card source with no payment method (default_source, card_ or src_) is no card the change can use (G6).
  const legacy = (b.default_payment_method === null || b.default_payment_method === undefined) && b.default_source !== null && b.default_source !== undefined;
  return { sub, item, pending: sub.pending, card: legacy ? "not_card" : cardOf(b.default_payment_method) };
}

/**
 * GET /v1/subscriptions/<id> with its card (one call): the subscription, or null for no definite answer (a shape
 * refused is recorded). A key that may not read payment methods (403) is recorded as such (P2): no definite answer,
 * never "change your card".
 */
async function readChangeable(deps: Deps, id: string, workspaceId: string, withCard = true): Promise<Changeable | null> {
  if (deps.stripe === undefined || !/^sub_[A-Za-z0-9_]{1,250}$/.test(id)) return null;
  let a;
  try {
    a = await deps.stripe.call("GET", `/v1/subscriptions/${id}`, [["expand[]", "default_payment_method"]]);
  } catch {
    return null;
  }
  if (a.status === 403) {
    await refused(deps, "plan_change_read", "payment_method", workspaceId);
    return null;
  }
  if (a.status !== 200 || !isObj(a.body)) return null;
  const c = changeableOf(a.body, id);
  if (c === null) await refused(deps, "plan_change_read", "subscription", workspaceId);
  // No payment method of the subscription's own: Stripe charges the customer's default (invoice_settings), read with it (D7).
  if (c !== null && withCard && c.card === null) {
    let k;
    try {
      k = await deps.stripe.call("GET", `/v1/customers/${c.sub.customer}`, [["expand[]", "invoice_settings.default_payment_method"]]);
    } catch {
      return null;
    }
    if (k.status === 403) {
      await refused(deps, "plan_change_read", "customer_payment_method", workspaceId);
      return null;
    }
    if (k.status !== 200 || !isObj(k.body)) return null;
    c.card = isObj(k.body.invoice_settings) ? cardOf(k.body.invoice_settings.default_payment_method) : null;
  }
  return c;
}

/** Stripe's preview, as the confirmation step shows it: every figure Stripe's own. */
export type Preview = {
  /** What is charged today (amount_due), its currency, and the invoice's total. */
  due: number;
  cur: string;
  total: number;
  /** The new plan's line or lines, for the target's price, and the unused part of the old plan (as a positive amount). */
  plus: number;
  minus: number;
  /** Tax on top of the lines (exclusive), as Stripe's preview gives it; 0 for none. Tax inside the prices is not added. */
  tax: number;
  /** The customer's balance before (negative: credit; positive: owed), credit that pays part of today, and credit left after. */
  startingBalance: number;
  creditApplied: number;
  balanceOwed: number;
  creditLeft: number;
  /** True when Stripe's figures add up as the lines say (total = new plan − unused + tax on top) with no discount: only then is any later amount worked out. */
  exact: boolean;
  /** The new plan's period, as Stripe's line for it says (ms), and Stripe's own time of the preview (its `created`, seconds), when given. */
  start: number;
  end: number;
  created: number | null;
};

/**
 * Stripe's preview as Preview, or null for an answer of a shape not taken: every line for the target's price (a
 * charge) or the old one (a credit for its unused part), nothing else, the new plan's period on its line, and an
 * amount due of zero or more.
 */
export function previewOf(b: unknown, target: string, from: string): Preview | null {
  if (!isObj(b) || !whole(b.amount_due) || b.amount_due < 0 || typeof b.currency !== "string" || !/^[a-z]{3}$/.test(b.currency) || !whole(b.total)) return null;
  if (!isObj(b.lines) || !Array.isArray(b.lines.data) || b.lines.has_more === true) return null;
  let plus = 0;
  let minus = 0;
  let discounted = false;
  let period: { start: number; end: number; amount: number } | null = null;
  for (const line of b.lines.data) {
    if (!isObj(line) || !whole(line.amount)) return null;
    if (Array.isArray(line.discount_amounts) && line.discount_amounts.some((d) => isObj(d) && whole(d.amount) && d.amount !== 0)) discounted = true;
    const pricing = isObj(line.pricing) && isObj(line.pricing.price_details) ? line.pricing.price_details.price : undefined;
    const price = typeof pricing === "string" ? pricing : isObj(line.price) ? line.price.id : line.price;
    if (line.amount > 0) {
      if (price !== target) return null;
      plus += line.amount;
      const start = isObj(line.period) ? secondsMs(line.period.start) : null;
      const end = isObj(line.period) ? secondsMs(line.period.end) : null;
      if (start !== null && end !== null && (period === null || line.amount > period.amount)) period = { start, end, amount: line.amount };
    } else if (line.amount < 0) {
      if (price !== from) return null;
      minus += -line.amount;
    }
  }
  if (plus === 0 || period === null) return null;
  if (Array.isArray(b.total_discount_amounts) && b.total_discount_amounts.some((d) => isObj(d) && whole(d.amount) && d.amount !== 0)) discounted = true;
  let tax = 0;
  if (Array.isArray(b.total_taxes)) {
    for (const t of b.total_taxes) {
      if (!isObj(t) || !whole(t.amount)) return null;
      if (t.tax_behavior !== "inclusive") tax += t.amount;
    }
  } else if (whole(b.tax)) {
    tax = b.tax;
  }
  const due = b.amount_due;
  const total = b.total;
  const startingBalance = whole(b.starting_balance) ? b.starting_balance : 0;
  const positive = Math.max(total, 0);
  const creditApplied = due < positive ? positive - due : 0;
  const balanceOwed = due > positive ? due - positive : 0;
  // Stripe's own balance after the invoice when the preview gives it; else what its starting balance and this invoice leave.
  const ending = whole(b.ending_balance) ? b.ending_balance : startingBalance + total - due;
  const exact = !discounted && total === plus - minus + tax;
  return { due, cur: b.currency, total, plus, minus, tax, startingBalance, creditApplied, balanceOwed, creditLeft: ending < 0 ? -ending : 0, exact, start: period.start, end: period.end, created: whole(b.created) && b.created > 0 ? b.created : null };
}

/** The figures a preview shows, as kept with it and compared with the second preview's (B6); of the card only its payment method's id (D4). */
function figuresOf(p: Preview, card: Card): Figures {
  return { total: p.total, tax: p.tax, left: p.creditLeft, plus: p.plus, minus: p.minus, card: card.pm, start: dayWords(p.start), end: dayWords(p.end) };
}
const sameFigures = (a: Figures, b: Figures) => (Object.keys(a) as (keyof Figures)[]).every((k) => a[k] === b[k]);

/** The form of Stripe's preview of the change (POST /v1/invoices/create_preview): the same change the confirmation makes. */
function previewForm(customer: string, sub: string, item: string, price: string, pd: number | undefined): StripeForm {
  return [
    ["customer", customer],
    ["subscription", sub],
    ["subscription_details[items][0][id]", item],
    ["subscription_details[items][0][price]", price],
    ["subscription_details[proration_behavior]", "always_invoice"],
    // The monthly move changes the interval, which starts a new period by itself: no anchor, and its moment pinned. The
    // yearly move keeps the interval: "a new year starts today" needs the anchor (sandbox trial, 2026-12-09), in its
    // form and with no proration date beside it, as the sandbox takes it (2026-12-10).
    pd !== undefined ? ["subscription_details[proration_date]", String(pd)] : [PREVIEW_ANCHOR[0], PREVIEW_ANCHOR[1]],
  ];
}

/** Stripe's preview (one call), or null for no definite answer (a shape refused is recorded). */
async function askPreview(deps: Deps, workspaceId: string, customer: string, rec: Pick<ChangeRecord, "sub" | "item" | "price" | "from" | "pd">): Promise<Preview | null> {
  if (deps.stripe === undefined) return null;
  let a;
  try {
    a = await deps.stripe.call("POST", "/v1/invoices/create_preview", previewForm(customer, rec.sub, rec.item, rec.price, rec.pd));
  } catch {
    return null;
  }
  // A key that may not preview invoices (403: no Invoices permission) is recorded, so the admin can tell why (G5).
  if (a.status === 403) await refused(deps, "plan_change_preview", "permission", workspaceId);
  if (a.status !== 200) return null;
  const p = previewOf(a.body, rec.price, rec.from);
  if (p === null) await refused(deps, "plan_change_preview", "lines", workspaceId);
  return p;
}

// ---- The confirmation step's screen ----

/** The confirmation step as the page draws it: its heading, its lines and total, the sentence under them and the button. */
export type Screen = { title: string; lines: [string, string][]; total: [string, string]; foot: string; go: string };

/**
 * The confirmation step for Stripe's figures: the mockup's cases (the yearly move charged now, the monthly move paid
 * from credit), each in its words, and the cases the mockup does not draw in PLAN_CHANGE_MORE_WORDS's. A later amount
 * (the yearly renewal's, the monthly charge after the credit) is said only when Stripe's figures add up exactly (no
 * discount, tax only on top); the months the credit pays only when there was no credit before and no tax.
 */
export function screenOf(target: Target, p: Preview, card: Pick<Card, "brand" | "last4"> | null, opts: { ownAllowance?: boolean } = {}): Screen {
  const w = CONFIRM_WORDS;
  const m = (n: number) => moneyWords(n, p.cur);
  const cardName = card === null ? U.yourCard : cardWords(card);
  const price = priceAlone(p.plus, p.cur);
  // The unused part is "kept as credit" only when it is more than the new plan's first period, and so becomes credit.
  const credited = target === "monthly" && p.total <= 0;
  const lines: [string, string][] = [];
  lines.push(target === "yearly" ? [w.oneYear, m(p.plus)] : [w.monthly, m(p.plus) + w.aMonth]);
  if (p.minus > 0) lines.push(credited ? [w.unusedCredit, m(p.minus)] : [w.unused, m(-p.minus)]);
  if (p.tax !== 0) lines.push([U.tax, m(p.tax)]);
  if (p.creditApplied > 0) lines.push([U.paidFromCredit, m(-p.creditApplied)]);
  if (p.balanceOwed > 0) lines.push([U.balance, m(p.balanceOwed)]);
  const total: [string, string] = [p.due > 0 && card !== null ? w.chargedTo + cardName : w.chargedToday, m(p.due)];
  const go = p.due > 0 ? `${w.pay}${m(p.due)}${w.andChange}` : w.change;
  let foot: string;
  if (target === "yearly") {
    foot = !p.exact ? U.renewsOnly(dayWords(p.end)) : p.tax !== 0 ? U.renewsPlusTax(dayWords(p.end), price) : `${w.atOnce}${w.renews}${dayWords(p.end)}${w.renewsFor}${price}${w.stop}`;
  } else if (!credited) {
    foot = !p.exact ? U.chargedThenMonthlyNoAmount(cardName, dayWords(p.end)) : p.tax !== 0 ? U.chargedThenMonthlyPlusTax(cardName, price, dayWords(p.end)) : U.chargedThenMonthly(cardName, price, dayWords(p.end));
  } else if (!p.exact || p.tax !== 0 || p.startingBalance !== 0) {
    // Credit left under a month does not pay "the coming months" (D9).
    // No credit left at all: the next payment is a whole one (G3), as the charged-now sentences say it.
    if (p.creditLeft === 0) foot = !p.exact ? U.chargedThenMonthlyNoAmount(cardName, dayWords(p.end)) : p.tax !== 0 ? U.chargedThenMonthlyPlusTax(cardName, price, dayWords(p.end)) : U.chargedThenMonthly(cardName, price, dayWords(p.end));
    else if (p.creditLeft < p.plus) foot = U.creditPart(cardName, !p.exact ? null : p.tax !== 0 ? `${price} plus tax` : price);
    else foot = !p.exact ? U.creditFallbackNoAmount(cardName) : p.tax !== 0 ? U.creditFallbackPlusTax(cardName, price) : U.creditFallback(cardName, price);
  } else {
    // The credit left after today's month pays whole months, then part of one: what is charged then, and on which day.
    const full = Math.floor(p.creditLeft / p.plus);
    const rest = p.creditLeft - full * p.plus;
    const paid = 1 + full;
    if (rest > 0) {
      // The approved sentence (two months and part of the third). The variant for one month, and numbers and ordinals past
      // the mockup's ("two", "third"), are not in the mockup:
      // Approved wording (Alex, 10 Dec 2026) (" The credit pays the first month and "; number words other than "two"; ordinals other than "third")
      const months = paid === 1 ? `${w.creditPays}month and ` : `${w.creditPays}${numberWord(paid)}${w.monthsAnd}`;
      foot = `${w.atOnce}${months}${m(rest)}${w.ofThe}${ordinal(paid + 1)}${w.semicolonYour}${cardName}${w.isCharged}${m(p.plus - rest)}${w.on}${dayWords(monthsAfter(p.start, paid))}${w.andThen}${price}${w.aMonth}${w.afterThat}`;
    } else {
      foot = U.wholeMonths(paid === 1 ? "month" : `${numberWord(paid)} months`, cardName, m(p.plus), dayWords(monthsAfter(p.start, paid)), price);
    }
  }
  // A workspace with an allowance of its own does not get 5 GB from the plan (P13): the sentence without the figure.
  if (opts.ownAllowance === true && foot.startsWith(w.atOnce)) foot = U.atOnceNoFigure + foot.slice(w.atOnce.length);
  return { title: w.moveTo + TARGET_NAMES[target], lines, total, foot, go };
}

// ---- The requests ----

// The API's refusals: as billing's own API errors (stripeUnavailable, alreadySubscribed, deletingAccount), their
// detail strings are for developers and not marked; the page shows its own sentences for them.
function notOffered(): Response {
  return apiError(409, "plan_change_not_offered", "this workspace's plan cannot be changed here now");
}
function staleToken(): Response {
  return apiError(409, "plan_change_stale", "this preview is not the latest or is too old; ask for the preview again");
}
function changedSince(): Response {
  return apiError(409, "plan_change_changed", "the subscription or the amount changed since the preview; nothing was charged, ask for the preview again");
}
function busy(): Response {
  return apiError(409, "plan_change_busy", "a plan change for this workspace is in progress; try again in a moment");
}
function blocked(): Response {
  return apiError(409, "plan_change_blocked", "Stripe still holds an earlier attempt to change this plan; try again once it has ended");
}
function cardNeeded(): Response {
  return apiError(409, "plan_change_card_needed", "changing plan here needs a card as the subscription's payment method");
}
function unavailable(): Response {
  return apiError(503, "plan_change_unavailable", "changing plan needs the site's database to be updated first");
}
function paymentPending(url: string): Response {
  return json(409, { error: "payment_pending", detail: "an earlier plan change waits for the bank's approval on Stripe's page", url });
}
function paidUnapplied(): Response {
  return apiError(409, "plan_change_paid_unapplied", "an earlier plan change's payment went through without the change; the operator is told and puts it right");
}
function stuck(): Response {
  return apiError(409, "plan_change_stuck", "an earlier plan change could not be settled at Stripe; the operator is told");
}
function noAnswer(): Response {
  return apiError(502, "plan_change_no_answer", "Stripe's answer to the change did not come; send the same confirmation again, it is never made twice");
}
function scheduledAlready(): Response {
  return apiError(409, "plan_change_scheduled", "a move to Mythicshot Personal is scheduled for this workspace; undo it first");
}
function paymentProcessing(): Response {
  return apiError(409, "payment_processing", "an earlier plan change's payment is still being processed at Stripe");
}

/** The body: exactly one key, `key`, of a string; anything else is null. */
async function bodyOf(req: Request, key: "plan" | "token"): Promise<string | null> {
  const raw = await readCapped(req, BODY_MAX);
  if (raw === "too_large" || raw.byteLength === 0) return null;
  let v: unknown;
  try {
    v = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return null;
  }
  if (!isObj(v) || Object.keys(v).length !== 1 || typeof v[key] !== "string") return null;
  return v[key] as string;
}

function newToken(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** The session's workspace's row and where it stands (a stale live status read back first), or the refusal. */
async function standingFor(deps: Deps, workspaceId: string, userId: string): Promise<{ row: BillingRow; standing: Standing } | Response> {
  const read = await billingRowOf(deps, workspaceId);
  if (read === null) return apiError(404, "not_found", "no such workspace");
  const t = await trusted(deps, read);
  if (isReadOnly(t.standing)) return apiError(SUBSCRIPTION_ENDED.status, SUBSCRIPTION_ENDED.error, SUBSCRIPTION_ENDED.detail);
  if (await closing(deps, workspaceId, userId)) return deletingAccount();
  return t;
}

/** Whether a subscription read now is still the one a change may be made on: the record's own, active, of the price changed from, with no pending update, schedule or cancellation. */
function stillChangeable(c: Changeable, row: BillingRow, from: string, item: string | null): boolean {
  // A subscription schedule (step 3's move down, or one made in Stripe) would run into the change: none may be attached.
  return c.sub.customer === row.customer && c.sub.id === row.subscription && c.sub.status === "active" && c.sub.price === from && !c.pending && c.sub.schedule === null && c.sub.cancelAt === null && c.sub.cancelAtPeriodEnd === 0 && (item === null || c.item === item);
}

/** The price a Personal subscription pays now, as the site knows it: the Personal price on sale, or the one stored for it. */
function personalPriceOk(price: string | null, row: BillingRow, prices: PriceList): boolean {
  if (price === null || row.plan !== "personal") return false;
  return price === prices.prices.personal?.id || price === paidOfRow(row).price_id;
}

/** What a decided change answers, the first time and to every repeat of its confirmation. */
function decided(rec: ChangeRecord): Response {
  if (rec.state === "changed") return json(200, { outcome: "changed", plan: rec.target, name: TARGET_NAMES[rec.target] });
  if (rec.state === "bank" && rec.url !== undefined) return json(200, { outcome: "bank", url: rec.url });
  if (rec.state === "processing") return json(200, { outcome: "processing", plan: rec.target });
  if (rec.state === "refused") return changedSince();
  if (rec.state === "stripe_refused") return stripeUnavailable();
  // Money taken without the change (P1): never the failed card's step, never "nothing was charged".
  if (rec.state === "paid_unapplied") return json(200, { outcome: "paid_unapplied" });
  // A refused card whose attempt Stripe has not confirmed closed: the page does not say nothing can be charged.
  if (rec.state === "void_due") return json(200, { outcome: "failed", closed: false });
  return json(200, { outcome: "failed" });
}

export { TARGET_NAMES };

/** What step 3's module (src/plan-change-down.ts) uses of this one. */
const KIT: Kit = {
  money: moneyWords,
  day: dayWords,
  json,
  newToken,
  notOffered,
  staleToken,
  changedSince,
  busy,
  noAnswer,
  // A stale claim settled as Stripe's notice settles it (one subscription read, and the settling's own calls), then the column read again.
  settle: async (deps, ws, userId) => {
    const r = await settleAfterNotice(deps, ws, (id, d) => factsOf(d, id, ws), userId);
    if (r === "unknown" || r === "skipped") return null;
    const read = await readChange(deps, ws);
    return read === "before" ? null : read.text;
  },
};

/** The undo's body: none, or exactly {} (any key is refused: the workspace is the session's). */
async function emptyBody(req: Request): Promise<boolean> {
  const raw = await readCapped(req, BODY_MAX);
  if (raw === "too_large") return false;
  if (raw.byteLength === 0) return true;
  try {
    const v: unknown = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
    return isObj(v) && Object.keys(v).length === 0;
  } catch {
    return false;
  }
}

/** What a clean-up needs of a subscription, read now (one call): its price and pending update, or null for no definite answer. */
async function factsOf(deps: Deps, id: string, workspaceId: string): Promise<SubFacts> {
  const c = await readChangeable(deps, id, workspaceId, false);
  return c === null ? null : { price: c.sub.price, pending: c.pending, latestInvoice: c.sub.latestInvoice, status: c.sub.status, schedule: c.sub.schedule, cancelling: c.sub.cancelAt !== null || c.sub.cancelAtPeriodEnd === 1 };
}

export function planChangeRoutes(app: Hono, deps: Deps): void {
  if (!billingConfigured(deps.config)) return;

  /**
   * POST /api/v1/billing/plan-change/undo (Plan 14 step 3): "Keep my current plan". Releases the session's own
   * workspace's scheduled move to Personal at Stripe; the body is empty or {}. Counted per workspace
   * (LIMITS_BILLING.planChange). Answers {"outcome": "kept"}, or 409 plan_change_not_scheduled.
   * Teams (later): a role check here, only who may pay may change plan.
   */
  app.post(PLAN_CHANGE_PATHS.undo, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const ws = auth.workspaceId;
    if (!(await emptyBody(c.req.raw))) return apiError(400, "bad_request", "the body must be empty: the workspace is the session's");
    const limit = await hitLimit(deps, LIMITS_BILLING.planChange, await workspaceKey(ws));
    if (limit.over) return tooMany(limit.retryAfterSeconds);
    const read = await readChange(deps, ws);
    if (read === "before") return unavailable();
    if (await closing(deps, ws, auth.session.userId)) return deletingAccount();
    return downUndo(deps, KIT, ws, auth.session.userId, read.text);
  });

  /**
   * POST /api/v1/billing/plan-change/preview: Stripe's preview of the change to `plan` for the session's own
   * workspace, kept under a new token (replacing an earlier preview only once nothing of it is left open at Stripe),
   * and the confirmation step's words. Counted per workspace (LIMITS_BILLING.planChange).
   * Teams (later): a role check here, only who may pay may change plan.
   */
  app.post(PLAN_CHANGE_PATHS.preview, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const ws = auth.workspaceId;
    const plan = await bodyOf(c.req.raw, "plan");
    if (plan !== "yearly" && plan !== "monthly" && plan !== "personal") return apiError(400, "bad_request", 'the body must name the plan to change to: {"plan": "yearly"}, {"plan": "monthly"} or {"plan": "personal"}');
    const limit = await hitLimit(deps, LIMITS_BILLING.planChange, await workspaceKey(ws));
    if (limit.over) return tooMany(limit.retryAfterSeconds);
    const st = await standingFor(deps, ws, auth.session.userId);
    if (st instanceof Response) return st;
    const { row, standing } = st;
    const read = await readChange(deps, ws);
    if (read === "before") return unavailable();
    let text = read.text;
    // A move-down record that waits for a person (stuck) is the operator's alert: never replaced (rework 2 S3).
    if (downOf(text) !== null && needsPersonOrRetry(text)) return stuck();
    // A move to Personal scheduled at Stripe (step 3) stands until its day or its undo: no other preview replaces it.
    // Settled first from Stripe's facts (the schedule may have been released or changed in Stripe), then refused if it stands.
    const down = downOf(text);
    if (down !== null && DOWN_OPEN_STATES.includes(down.state)) {
      if (downBusy(down, deps.now())) return busy();
      const settled = await settleAfterNotice(deps, ws, (id, d) => factsOf(d, id, ws), auth.session.userId);
      const again = await readChange(deps, ws);
      if (again === "before") return unavailable();
      const still = downOf(again.text);
      // A stale claim the settling could get no answer for is no move scheduled: said as no answer (round 5 R4).
      if (still !== null && settled === "unknown" && (still.state === "down_scheduling" || still.state === "down_releasing")) return noAnswer();
      if (still !== null && DOWN_OPEN_STATES.includes(still.state)) return scheduledAlready();
      text = again.text;
    }
    const held = recordOf(text);
    // A confirmation asking Stripe right now (or whose answer was lost a moment ago): nothing acts under it.
    if (held !== null && claimBusy(held, deps.now())) return busy();
    // Whatever an earlier change may have left at Stripe is settled first, against that change's own subscription (S4),
    // with a claim of its own and a fresh read (S1); the record is never replaced before that is definite. Money taken
    // without the change is answered first, and kept (D1); a change stuck at Stripe is said as such (M3).
    if (needsCleanUp(held, deps.now())) {
      const done = await cleanUp(deps, ws, text!, held, (id, d) => factsOf(d, id, ws), auth.session.userId);
      const after = recordOf(done.text);
      if (after?.state === "paid_unapplied") return paidUnapplied();
      if (done.result !== "clean") {
        if (done.result === "pending") return held.state === "bank" && held.url !== undefined ? paymentPending(held.url) : held.state === "processing" ? paymentProcessing() : blocked();
        return after?.stuck === 1 ? stuck() : stripeUnavailable();
      }
      text = done.text;
      // A heavy clean-up leaves this request too little of its budget for the preview (G4): done; the next press goes on.
      if (done.calls > PREVIEW_AFTER_CLEANUP) return busy();
    }
    // An earlier change whose overcharge over the cap waits for a person (merge gate B1) is never replaced by a new
    // preview: its record is the operator's alert until plan-change clear (an Essentials subscriber may now preview).
    // Nor any record that needs a person or a retry (the one predicate, rework 3 item 0).
    if (needsPersonOrRetry(text)) return stuck();
    // Step 3: Essentials to Personal, scheduled for the end of the paid period (src/plan-change-down.ts).
    if (plan === "personal") {
      const prices = await pricesOf(deps);
      if (!movesOffered(row, standing, prices).includes("personal")) return notOffered();
      return downPreview(deps, KIT, ws, row, prices, text);
    }
    if (row.subscription === null || row.customer === null || row.plan !== "personal") return notOffered();
    const now = await readChangeable(deps, row.subscription, ws);
    if (now === null) return stripeUnavailable();
    // Stripe holds a pending update of no change in hand here (a refused card's, if voiding did not discard it).
    if (now.pending) return blocked();
    const prices = await pricesOf(deps);
    if (!movesOffered(row, standing, prices).includes(plan)) return notOffered();
    if (!stillChangeable(now, row, now.sub.price ?? "", null) || !personalPriceOk(now.sub.price, row, prices)) return notOffered();
    // A card only (B4): another payment method's payment may stay in flight for days. Stripe giving none at all is no
    // definite answer about the card, recorded (P2), never "change your card".
    if (now.card === "not_card") return cardNeeded();
    if (now.card === null) {
      await refused(deps, "plan_change_read", "payment_method", ws);
      return stripeUnavailable();
    }
    const token = newToken();
    // The monthly move is pinned to this moment, in its preview and its change.
    const pin = { sub: row.subscription, item: now.item, price: prices.prices[plan]!.id, from: now.sub.price!, customer: row.customer, ...(plan === "monthly" ? { pd: Math.floor(deps.now() / 1000) } : {}) };
    const p = await askPreview(deps, ws, row.customer, pin);
    if (p === null) return stripeUnavailable();
    // Stripe's own time (the window of what the change may leave, M4), unless it is more than 5 minutes from ours (F5),
    // and the period end then.
    const ours = Math.floor(deps.now() / 1000);
    // Stripe's own time only for a preview not pinned (a pinned monthly preview's `created` may be the pinned moment, the
    // server's: sandbox, 2026-12-11; rework 2 m-C).
    const stripes = pin.pd === undefined && p.created !== null && Math.abs(p.created - ours) <= 300;
    const timing = { st: stripes ? p.created! : ours, ...(stripes ? { stStripe: 1 as const } : {}), ...(now.sub.periodEnd === null ? {} : { pe: Math.floor(now.sub.periodEnd / 1000) }) };
    const rec: ChangeRecord = { v: 1, token, state: "previewed", target: plan, ...pin, ...timing, due: p.due, cur: p.cur, fig: figuresOf(p, now.card), at: deps.now() };
    if ((await writeChange(deps, ws, text, rec)) === "lost") return busy();
    return json(200, {
      token: rec.token,
      plan,
      ...screenOf(plan, p, now.card, { ownAllowance: row.own_allowance !== null }),
      figures: { charged_now: p.due, currency: p.cur, new_plan: p.plus, unused: p.minus, tax: p.tax, credit_applied: p.creditApplied, credit_left: p.creditLeft, period_start: p.start, period_end: p.end, card: { brand: now.card.brand, last4: now.card.last4 } },
    });
  });

  /**
   * POST /api/v1/billing/plan-change: the confirmation of the workspace's latest preview, named by its token. Counted
   * per workspace (LIMITS_BILLING.planChange). Answers 200 with the outcome ("changed": Stripe changed the price, the
   * plan follows its notice; "bank": finish the payment on Stripe's page, `url`; "processing": the payment is in flight;
   * "failed": the card was refused, with `closed: false` while Stripe has not confirmed the attempt closed), the same
   * outcome to every repeat of the same confirmation.
   * Teams (later): a role check here, only who may pay may change plan.
   */
  app.post(PLAN_CHANGE_PATHS.confirm, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const userId = auth.session.userId;
    const ws = auth.workspaceId;
    const token = await bodyOf(c.req.raw, "token");
    if (token === null || !/^[0-9a-f]{32}$/.test(token)) return apiError(400, "bad_request", 'the body must name the preview: {"token": "<the preview\'s token>"}');
    const limit = await hitLimit(deps, LIMITS_BILLING.planChange, await workspaceKey(ws));
    if (limit.over) return tooMany(limit.retryAfterSeconds);
    const read = await readChange(deps, ws);
    if (read === "before") return unavailable();
    // Step 3's record: its own confirmation (src/plan-change-down.ts).
    const down = downOf(read.text);
    if (down !== null) {
      if (down.token !== token) return staleToken();
      const dst = await standingFor(deps, ws, userId);
      if (dst instanceof Response) return dst;
      return downConfirm(deps, KIT, ws, userId, dst.row, read.text!, down);
    }
    const rec = recordOf(read.text);
    if (rec === null || rec.token !== token) return staleToken();
    const now = deps.now();
    // Decided already: the same answer again (a retry after a lost answer, a double click that came second).
    if (rec.state !== "previewed" && rec.state !== "confirming" && rec.state !== "unknown") return decided(rec);
    // Taken by another request that is asking Stripe, or whose answer was lost a moment ago (B9).
    if (claimBusy(rec, now)) return busy();
    const st = await standingFor(deps, ws, userId);
    if (st instanceof Response) return st;
    const { row } = st;
    if (row.subscription !== rec.sub || row.customer === null) return notOffered();
    // A confirmation whose answer from Stripe was lost: sent again with the same key, which replays Stripe's first
    // answer (never a second change), within the preview's life of its first sending; after that, preview again (which
    // first settles whatever it left at Stripe).
    const again = rec.state !== "previewed";
    if (again && (rec.first ?? 0) <= now - PREVIEW_LIFE_MS) return staleToken();
    if (!again && rec.at <= now - PREVIEW_LIFE_MS) return staleToken();
    if (!again && row.plan !== "personal") return notOffered();
    // Taken in hand with a fresh claim, and its "about to do this" row, in one batch: of any number of requests, one goes on (B3).
    const claimed: ChangeRecord = { ...rec, state: "confirming", claim: newToken(), claimed: now, first: rec.first ?? now };
    try {
      await deps.db.batch([
        changeCas(ws, read.text, claimed),
        auditStatement(deps, { event: "plan_change_requested", userId, workspaceId: ws, detail: { plan: rec.target, plan_was: "personal", amount: rec.due, currency: rec.cur, ...(again ? { again: 1 } : {}) } }, { onlyAfterOneChange: true }),
      ]);
    } catch (err) {
      if (isNotNullViolation(err)) return busy();
      throw err;
    }
    const text = JSON.stringify(claimed);
    /**
     * Writes the outcome over this request's own claim. Lost (another request took the change since): the record is
     * read again and Stripe's invoice id kept on it if it has none, never dropped (B3).
     */
    const finish = async (next: ChangeRecord, outcome: string, more: Record<string, number> = {}): Promise<ChangeRecord> => {
      const done = await writeChange(deps, ws, text, next, [outcomeRow(deps, ws, userId, rec, outcome, more)]).catch(() => "lost" as const);
      if (done === "lost" && next.invoice !== undefined) {
        const again2 = await readChange(deps, ws).catch(() => "before" as const);
        const cur = again2 === "before" ? null : recordOf(again2.text);
        if (again2 !== "before" && cur !== null && cur.token === rec.token && cur.invoice === undefined && (cur.state === "confirming" || cur.state === "unknown")) {
          await writeChange(deps, ws, again2.text, { ...cur, invoice: next.invoice }).catch(() => "lost");
        }
      }
      return next;
    };
    // No definite answer: its own error (D5), and the same confirmation may be sent again (Stripe's key replays).
    const unknown = async (invoice?: string) => {
      await finish({ ...claimed, state: "unknown", ...(invoice === undefined ? {} : { invoice }) }, "no_answer");
      return noAnswer();
    };
    // The figure shown is the figure charged: the subscription read again and Stripe's same preview asked again, every
    // figure compared (B6). Only a confirmation sent again whose first sending Stripe may have acted on (the price
    // changed, or a pending update) goes straight to the change: its key replays Stripe's first answer.
    const fresh = await readChangeable(deps, rec.sub, ws);
    if (fresh === null) return unknown(rec.invoice);
    const actedOn = fresh.sub.price === rec.price || fresh.pending;
    if (!(again && actedOn)) {
      // Refused: nothing sent now; after a resend whose first sending may have reached Stripe, the record stays open
      // ("unknown") so that whatever it left is settled before any new preview (B1).
      const refuse = async () => {
        await finish({ ...claimed, state: again ? "unknown" : "refused" }, "refused");
        return changedSince();
      };
      if (!stillChangeable(fresh, row, rec.from, rec.item) || fresh.card === null || fresh.card === "not_card") return refuse();
      const p = await askPreview(deps, ws, row.customer, rec);
      if (p === null) return unknown(rec.invoice);
      if (p.due !== rec.due || p.cur !== rec.cur || !sameFigures(rec.fig, figuresOf(p, fresh.card))) return refuse();
    }
    // A delete recorded since the first check (B12): nothing is sent to change.
    if (await closing(deps, ws, userId)) {
      await finish({ ...claimed, state: again ? "unknown" : "refused" }, "refused");
      return deletingAccount();
    }
    // The change, on the existing subscription: the yearly move with the billing date reset to now (no proration date:
    // Stripe refuses one beside the anchor), the monthly move at its preview's pinned moment (its interval change starts
    // a new period by itself). The bank's approval or a refused card leave the subscription as it was (pending_if_incomplete).
    let a;
    try {
      a = await deps.stripe!.call(
        "POST",
        `/v1/subscriptions/${rec.sub}`,
        [
          ["items[0][id]", rec.item],
          ["items[0][price]", rec.price],
          ["proration_behavior", "always_invoice"],
          rec.pd !== undefined ? [UNCONFIRMED.monthlyProration, String(rec.pd)] : [CONFIRMED.updateAnchor[0], CONFIRMED.updateAnchor[1]],
          ["payment_behavior", CONFIRMED.paymentBehavior],
          ["expand[]", CONFIRMED.updateExpand],
        ],
        `plan_change_${ws}_${rec.token}`,
      );
    } catch {
      return unknown(rec.invoice);
    }
    // The card refused outright (402): nothing changed; anything the attempt left open is voided.
    if (a.status === 402) {
      const cleaned = await voidLeftOpen(deps, claimed);
      return decided(await finish({ ...claimed, state: cleaned.ok ? "failed" : "void_due" }, "card_failed", cleaned.ok ? (cleaned.voided > 0 ? { voided: cleaned.voided } : {}) : { void_due: 1 }));
    }
    if (a.status !== 200 || !isObj(a.body)) {
      // Stripe refused the request itself (400, 403, 404: nothing was changed): recorded for the admin; every answer to
      // it says the payment service did not answer, never the failed card's step (C3). A conflict (409, the same key in
      // use), a limit (429) or no answer is not a refusal: the change stays open and is settled or sent again.
      if (a.status === 400 || a.status === 403 || a.status === 404) {
        await refused(deps, "plan_change_update", `status_${a.status}`, ws);
        return decided(await finish({ ...claimed, state: "stripe_refused" }, "stripe_refused"));
      }
      return unknown(rec.invoice);
    }
    const b = a.body;
    const sub = subscriptionOf(b, rec.sub);
    const inv = isObj(b.latest_invoice) ? b.latest_invoice : null;
    const invId = inv !== null && typeof inv.id === "string" && /^in_[A-Za-z0-9_]{1,250}$/.test(inv.id) ? inv.id : undefined;
    const charged = inv !== null && whole(inv.amount_due) ? inv.amount_due : null;
    // Whatever the answer, the invoice it names is kept on the record (B1).
    if (sub === null) {
      await refused(deps, "plan_change_update", "subscription", ws);
      return unknown(invId ?? rec.invoice);
    }
    // A change made and paid at once: more than confirmed is said, recorded and, for a yearly change, credited (B).
    const madePaid = async (amount: number | null, invoice: string | undefined) => {
      const diff = amount === null ? 0 : amount - rec.due;
      if (diff > 0) console.error(CHARGED_MORE);
      const credit = amount === null ? "none" : await giveCredit(deps, ws, claimed, amount);
      const cf = creditFields(credit, diff);
      return decided(await finish({ ...decidedAs(claimed, "changed"), ...(invoice === undefined ? {} : { invoice }), ...(amount === null ? {} : { charged: amount }), ...cf.rec }, "changed", { ...(diff > 0 ? { differs: 1 } : {}), ...cf.more }));
    };
    if (!sub.pending) {
      if (sub.price !== rec.price) {
        await refused(deps, "plan_change_update", "price", ws);
        return unknown(invId ?? rec.invoice);
      }
      // Paid (or nothing was due), before this code sees it. No amount in Stripe's answer: recorded as a refused answer,
      // never passed over (M3 of round 2).
      if (charged === null) await refused(deps, "plan_change_update", "amount_due", ws);
      return madePaid(charged, invId);
    }
    if (invId === undefined) {
      await refused(deps, "plan_change_update", "latest_invoice", ws);
      return unknown(rec.invoice);
    }
    // Not paid: the subscription is as it was at Stripe. What the payment is waiting for is read from its payment intent
    // (one call more: the change's invoice names only the intent's id). Within what was confirmed, the bank's approval
    // goes to Stripe's page and a payment in flight is waited for; anything else (a refused card, an answer not
    // understood, no amount or a larger one) is voided now.
    const pi = await paymentStatusOf(deps, inv);
    const url = inv !== null ? inv.hosted_invoice_url : null;
    const expires = isObj(b.pending_update) && whole(b.pending_update.expires_at) ? b.pending_update.expires_at : null;
    const within = charged !== null && charged <= rec.due;
    if (pi === "requires_action" && within && stripePage(url, "invoice.stripe.com")) {
      return decided(await finish({ ...claimed, state: "bank", invoice: invId, charged: charged!, url, ...(expires === null ? {} : { expires }) }, "bank_approval"));
    }
    // A payment in flight cannot be voided under it, whatever its amount (S7): it is waited for; more than confirmed is
    // said now and recorded with differs once it succeeds (cleanUp), never twice (M8).
    if (pi === "processing" && charged !== null) {
      if (charged > rec.due) console.error(CHARGED_MORE);
      return decided(await finish({ ...claimed, state: "processing", invoice: invId, charged, ...(expires === null ? {} : { expires }) }, "processing"));
    }
    if (charged !== null && charged > rec.due) console.error(CHARGED_MORE);
    const voided = await voidChangeInvoice(deps, invId);
    // Found paid after charging (the void came too late): Stripe applied it (S7).
    if (voided?.r === "paid") return madePaid(voided.paid ?? charged, invId);
    if (voided === null) {
      // Not confirmed void: Stripe's own collection of it is switched off, and the void tried again at the next chance
      // (B10); what it was for is kept, so a late payment for more is flagged (M1).
      await stopCollection(deps, invId);
      return decided(await finish({ ...claimed, state: "void_due", invoice: invId, ...(charged === null ? {} : { charged }) }, "card_failed", { void_due: 1 }));
    }
    return decided(await finish({ ...decidedAs(claimed, "failed"), invoice: invId }, "card_failed", voided.r === "void" ? { voided: 1 } : {}));
  });
}

/**
 * What the change's payment is waiting for: "paid" when Stripe's invoice says a payment is paid; else its payment
 * intent's status, read with GET /v1/payment_intents/<id> (the sandbox, 2026-12-10: the invoice names only the intent's
 * id); null when neither is given. At most one call.
 */
async function paymentStatusOf(deps: Deps, inv: Obj | null): Promise<string | null> {
  if (inv === null || !isObj(inv.payments) || !Array.isArray(inv.payments.data)) return null;
  let intent: string | null = null;
  for (const p of inv.payments.data) {
    if (!isObj(p)) continue;
    if (p.status === "paid") return "paid";
    if (isObj(p.payment) && typeof p.payment.payment_intent === "string" && /^pi_[A-Za-z0-9_]{1,250}$/.test(p.payment.payment_intent)) intent = p.payment.payment_intent;
  }
  if (intent === null || deps.stripe === undefined) return null;
  try {
    const a = await deps.stripe.call("GET", `/v1/payment_intents/${intent}`);
    return a.status === 200 && isObj(a.body) && a.body.id === intent && typeof a.body.status === "string" ? a.body.status : null;
  } catch {
    return null;
  }
}

/** The line when Stripe's invoice for a change says more than the subscriber confirmed. Fixed text: never an id or an amount. */
// Approved wording (Alex, 10 Dec 2026)
export const CHARGED_MORE = "billing: Stripe's invoice for a plan change was for more than the subscriber confirmed. An unpaid one is voided; a paid one is a billing problem: look at the workspace's subscription in Stripe.";
