// Changing plan from the dashboard (Plan 14, step 2): a Mythicshot Personal subscriber moves up to Mythicshot
// Essentials, yearly or monthly, from the Account page's Billing card, with the exact figures first and one
// confirmation. Two requests, both registered only on a site with billing (billingConfigured), self-hosted or not:
//
// - POST /api/v1/billing/plan-change/preview, {"plan": "yearly" | "monthly"}: Stripe's own preview of the invoice the
//   change makes (POST /v1/invoices/create_preview), passed through, never worked out here; with the card Stripe will
//   charge (brand and last four as Stripe gives them) and the screen's words. The preview is pinned in
//   workspace.plan_change (migration 0051) under a random token: the subscription, its item, both prices, the
//   proration date Stripe worked the figures out for, and the amount due today.
// - POST /api/v1/billing/plan-change, {"token": "<the preview's token>"}: changes the price on the EXISTING
//   subscription at Stripe (POST /v1/subscriptions/<id>), never a cancel and a new sale, for the same moment as the
//   preview (proration_date) and with the billing date reset to now in both ("a new year starts today"; the sandbox
//   trial of 2026-12-09 found Stripe keeps the old date otherwise).
//
// Safety:
// - Data isolation: a session alone (never a token), and the workspace is the session's; a body names a plan or a
//   token and nothing else (any other key is refused). Another workspace's token is a token this one never had.
// - The figure shown is the figure charged: the confirmation reads the subscription again and asks Stripe for the
//   same preview again (the same proration date); any difference (another item, price, status, a pending update, a
//   cancellation, another amount due) refuses it with nothing asked of Stripe to change. The change itself names the
//   same proration date, so Stripe works out the same invoice. Should Stripe's invoice ever say more than was
//   confirmed, an unpaid one is voided at once and nothing is charged.
// - Once: a confirmation takes the change in hand with a compare-and-set on the column's exact text, in the same
//   batch as its audit row (plan_change_requested, the "about to do this" row: no row, no change at Stripe); a double
//   click or a second tab finds it taken. Stripe's Idempotency-Key is made of the workspace and the token, so a retry
//   after a lost answer replays Stripe's first answer and never makes a second change.
// - The plan on this site changes only when Stripe's signed notice says the subscription has the new price (the rule
//   of 0.1.82, src/billing.ts storeSubscription): the change is sent with payment_behavior=pending_if_incomplete, so
//   Stripe leaves the subscription's price as it was until the change's invoice is paid. Paid at once (or nothing
//   due: the monthly move, whose unused part becomes credit), Stripe applies it and its notice moves the plan.
// - The bank wants to approve the payment (the payment intent requires an action): the subscriber is sent to Stripe's
//   own page for that invoice (hosted_invoice_url, https://invoice.stripe.com only) to finish it; until it is paid
//   the subscription stays Personal at Stripe and here. Not finished before Stripe's pending update lapses (about 23
//   hours), its invoice is voided at the next notice or preview after that (src/plan-change-rules.ts,
//   settleAfterNotice), so it can never be paid later for a change Stripe no longer makes.
// - The card is refused: Stripe keeps the subscription as it was (the pending update is never applied) and its open
//   invoice is voided here at once, so nothing is left that could charge later without a new confirmation. A void
//   that gets no definite answer is tried again at the next notice or preview ("void_due").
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
import { PAID_UNAPPLIED, TARGET_NAMES, changeCas, movesOffered, outcomeRow, readChange, recordOf, voidChangeInvoice, writeChange, type ChangeRecord, type Target } from "./plan-change-rules.ts";
import { isNotNullViolation, type Deps } from "./ports.ts";
import { LIMITS_BILLING, hitLimit, workspaceKey } from "./rate.ts";
import type { StripeForm } from "./stripe.ts";

/** The two requests' paths. */
export const PLAN_CHANGE_PATHS = {
  preview: "/api/v1/billing/plan-change/preview",
  confirm: "/api/v1/billing/plan-change",
} as const;

/** How long a preview may be confirmed: its figures are Stripe's for its proration date, and older ones are asked again. */
export const PREVIEW_LIFE_MS = 15 * 60 * 1000;
/** A confirmation still being asked of Stripe after this long is taken as one whose answer was lost, and may be sent again. */
export const CLAIM_STALE_MS = 2 * 60 * 1000;
/** The most bytes a body is read to. */
const BODY_MAX = 256;
/** The most open invoices a refused card's clean-up looks at, and voids. */
const VOIDS_AT_MOST = 3;


/**
 * The confirmation step's words (the approved mockup, Files/Mythicshot plan change; render.mjs), each figure Stripe's.
 * The sentences the mockup does not cover are marked UNAPPROVED wording where they are made.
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
  const brand = words.map((w, i) => (w.length <= 3 ? w.toUpperCase() : i === 0 ? w[0]!.toUpperCase() + w.slice(1) : w)).join(" ");
  return `${brand}${CONFIRM_WORDS.ending}${card.last4}`;
}

const NUMBER_WORDS = ["", "one", "two", "three", "four", "five", "six", "seven", "eight", "nine", "ten", "eleven", "twelve"];
const ORDINALS = ["", "first", "second", "third", "fourth", "fifth", "sixth", "seventh", "eighth", "ninth", "tenth", "eleventh", "twelfth", "thirteenth"];
const numberWord = (n: number) => NUMBER_WORDS[n] ?? String(n);
const ordinal = (n: number) => ORDINALS[n] ?? `${n}th`;

/** `ms` moved on by whole months of Stripe's calendar from `anchor`'s day: a day past the month's end is its last day. */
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

/** The subscription as a change needs it: Stripe's read-back, its one item, Stripe's pending update and the card. */
type Changeable = { sub: Subscription; item: string; pending: boolean; card: { brand: string; last4: string } | null };

/** The card a subscription's default payment method is, expanded, as Stripe gives it; null for none or not a card. */
function cardOf(pm: unknown): { brand: string; last4: string } | null {
  if (!isObj(pm) || pm.type !== "card" || !isObj(pm.card)) return null;
  const brand = typeof pm.card.display_brand === "string" ? pm.card.display_brand : pm.card.brand;
  const last4 = pm.card.last4;
  if (typeof brand !== "string" || !/^[a-z][a-z_]{0,29}$/.test(brand) || typeof last4 !== "string" || !/^[0-9]{4}$/.test(last4)) return null;
  return { brand, last4 };
}

function changeableOf(b: Obj, id: string): Changeable | null {
  const sub = subscriptionOf(b, id);
  if (sub === null || !isObj(b.items) || !Array.isArray(b.items.data) || b.items.data.length !== 1 || !isObj(b.items.data[0])) return null;
  const item = b.items.data[0].id;
  if (typeof item !== "string" || !/^si_[A-Za-z0-9_]{1,250}$/.test(item)) return null;
  return { sub, item, pending: b.pending_update !== null && b.pending_update !== undefined, card: cardOf(b.default_payment_method) };
}

/**
 * GET /v1/subscriptions/<id> with its card (one call; two when the key may not read payment methods, then without the
 * card): the subscription, or null for no definite answer (a shape refused is recorded).
 */
async function readChangeable(deps: Deps, id: string, workspaceId: string): Promise<Changeable | null> {
  if (deps.stripe === undefined || !/^sub_[A-Za-z0-9_]{1,250}$/.test(id)) return null;
  let a;
  try {
    a = await deps.stripe.call("GET", `/v1/subscriptions/${id}`, [["expand[]", "default_payment_method"]]);
    // A key that may not read payment methods (403): the subscription without its card, which is then not named.
    if (a.status === 403) a = await deps.stripe.call("GET", `/v1/subscriptions/${id}`);
  } catch {
    return null;
  }
  if (a.status !== 200 || !isObj(a.body)) return null;
  const c = changeableOf(a.body, id);
  if (c === null) await refused(deps, "plan_change_read", "subscription", workspaceId);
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
  /** Tax, as Stripe's preview gives it (total_taxes); 0 for none. */
  tax: number;
  /** Credit on the customer's balance that pays part of today's invoice, and credit left on it after the invoice. */
  creditApplied: number;
  creditLeft: number;
  /** The new plan's period, as Stripe's line for it says (ms). */
  start: number;
  end: number;
};

/**
 * Stripe's preview as Preview, or null for an answer of a shape not taken: every line for the target's price (a
 * charge) or the old one (a credit for its unused part), nothing else, the new plan's period on its line, and an
 * amount due that is never more than the invoice's total.
 */
export function previewOf(b: unknown, target: string, from: string): Preview | null {
  if (!isObj(b) || !whole(b.amount_due) || b.amount_due < 0 || typeof b.currency !== "string" || !/^[a-z]{3}$/.test(b.currency) || !whole(b.total)) return null;
  if (!isObj(b.lines) || !Array.isArray(b.lines.data) || b.lines.has_more === true) return null;
  let plus = 0;
  let minus = 0;
  let period: { start: number; end: number; amount: number } | null = null;
  for (const line of b.lines.data) {
    if (!isObj(line) || !whole(line.amount)) return null;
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
  const taxes = Array.isArray(b.total_taxes) ? b.total_taxes : null;
  let tax = 0;
  if (taxes !== null) {
    for (const t of taxes) {
      if (!isObj(t) || !whole(t.amount)) return null;
      tax += t.amount;
    }
  } else if (whole(b.tax)) {
    tax = b.tax;
  }
  const due = b.amount_due;
  const total = b.total;
  if (due > Math.max(total, 0)) return null;
  const creditApplied = total > 0 ? total - due : 0;
  // Stripe's own balance after the invoice when the preview gives it; else what its starting balance and this invoice leave.
  const ending = whole(b.ending_balance) ? b.ending_balance : whole(b.starting_balance) ? b.starting_balance + total - due : null;
  if (ending === null) return null;
  return { due, cur: b.currency, total, plus, minus, tax, creditApplied, creditLeft: ending < 0 ? -ending : 0, start: period.start, end: period.end };
}

/** The form of Stripe's preview of the change (POST /v1/invoices/create_preview): the same change the confirmation makes. */
function previewForm(customer: string, sub: string, item: string, price: string, pd: number): StripeForm {
  return [
    ["customer", customer],
    ["subscription", sub],
    ["subscription_details[items][0][id]", item],
    ["subscription_details[items][0][price]", price],
    ["subscription_details[proration_behavior]", "always_invoice"],
    ["subscription_details[proration_date]", String(pd)],
    // "A new year starts today": without it Stripe keeps the old billing date and the figures differ (sandbox trial, 2026-12-09).
    ["subscription_details[billing_cycle_anchor]", "now"],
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
  if (a.status !== 200) return null;
  const p = previewOf(a.body, rec.price, rec.from);
  if (p === null) await refused(deps, "plan_change_preview", "lines", workspaceId);
  return p;
}

// ---- The confirmation step's screen ----

/** The confirmation step as the page draws it: its heading, its lines and total, the sentence under them and the button. */
export type Screen = { title: string; lines: [string, string][]; total: [string, string]; foot: string; go: string };

/**
 * The confirmation step for Stripe's figures: the mockup's three cases (the yearly move charged now, the monthly move
 * paid from credit), each in its words, and the cases the mockup does not draw in words marked UNAPPROVED.
 */
export function screenOf(target: Target, p: Preview, card: { brand: string; last4: string } | null): Screen {
  const w = CONFIRM_WORDS;
  const m = (n: number) => moneyWords(n, p.cur);
  const cardName = card === null ? null : cardWords(card);
  // UNAPPROVED wording ("your card", for a payment method Stripe gives no card's brand and last four of)
  const yourCard = cardName ?? "card";
  const lines: [string, string][] = [];
  const credited = target === "monthly" && p.due === 0;
  lines.push(target === "yearly" ? [w.oneYear, m(p.plus)] : [w.monthly, m(p.plus) + w.aMonth]);
  if (p.minus > 0) lines.push(credited ? [w.unusedCredit, m(p.minus)] : [w.unused, m(-p.minus)]);
  // UNAPPROVED wording (a line for tax, only when Stripe's preview has some)
  if (p.tax !== 0) lines.push(["Tax", m(p.tax)]);
  // UNAPPROVED wording (a line for credit already on the account that pays part of today's charge)
  if (p.creditApplied > 0) lines.push(["Paid from your credit", m(-p.creditApplied)]);
  const total: [string, string] = [p.due > 0 && cardName !== null ? w.chargedTo + cardName : w.chargedToday, m(p.due)];
  const go = p.due > 0 ? `${w.pay}${m(p.due)}${w.andChange}` : w.change;
  let foot: string;
  if (target === "yearly") {
    foot = `${w.atOnce}${w.renews}${dayWords(p.end)}${w.renewsFor}${priceAlone(p.plus, p.cur)}${w.stop}`;
  } else if (!credited) {
    // UNAPPROVED wording (the monthly move when the unused part is less than a month: charged now, then monthly)
    foot = `${w.atOnce} After that, your ${yourCard} is charged ${priceAlone(p.plus, p.cur)}${w.aMonth} from ${dayWords(p.end)}${w.stop}`;
  } else if (p.tax !== 0) {
    // UNAPPROVED wording (credit with tax: later invoices carry tax, so no amount is worked out here)
    foot = `${w.atOnce} The credit pays for the first months; after that, your ${yourCard} is charged ${priceAlone(p.plus, p.cur)}${w.aMonth} plus tax.`;
  } else {
    // The credit left after today's month pays whole months, then part of one: what is charged then, and on which day.
    const full = Math.floor(p.creditLeft / p.plus);
    const rest = p.creditLeft - full * p.plus;
    const paid = 1 + full;
    const firstMonths = paid === 1 ? "month" : `${numberWord(paid)} months`;
    if (rest > 0) {
      // The approved sentence (two months and part of the third); UNAPPROVED wording for one month ("the first month") and for numbers past twelve.
      const months = paid === 1 ? `${w.creditPays}month and ` : `${w.creditPays}${numberWord(paid)}${w.monthsAnd}`;
      foot = `${w.atOnce}${months}${m(rest)}${w.ofThe}${ordinal(paid + 1)}${w.semicolonYour}${yourCard}${w.isCharged}${m(p.plus - rest)}${w.on}${dayWords(monthsAfter(p.start, paid))}${w.andThen}${priceAlone(p.plus, p.cur)}${w.aMonth}${w.afterThat}`;
    } else {
      // UNAPPROVED wording (credit that pays whole months exactly)
      foot = `${w.atOnce}${w.creditPays}${firstMonths}${w.semicolonYour}${yourCard}${w.isCharged}${m(p.plus)}${w.on}${dayWords(monthsAfter(p.start, paid))}${w.andThen}${priceAlone(p.plus, p.cur)}${w.aMonth}${w.afterThat}`;
    }
  }
  return { title: w.moveTo + TARGET_NAMES[target], lines, total, foot, go };
}

// ---- The requests ----

/** The refusal of a change this workspace may not make now (no live Personal subscription, prices not on sale, or another plan). One answer for every reason. */
function notOffered(): Response {
  return apiError(409, "plan_change_not_offered", "this workspace's plan cannot be changed here now");
}
/** A preview that is not the workspace's latest, or too old: preview again. */
function staleToken(): Response {
  return apiError(409, "plan_change_stale", "this preview is not the latest or is too old; ask for the preview again");
}
/** The subscription or the amount changed since the preview: nothing was charged. */
function changedSince(): Response {
  return apiError(409, "plan_change_changed", "the subscription or the amount changed since the preview; nothing was charged, ask for the preview again");
}
/** Another confirmation of this workspace is being asked of Stripe now. */
function busy(): Response {
  return apiError(409, "plan_change_busy", "a plan change for this workspace is in progress; try again in a moment");
}
/** A database before migration 0051. */
function unavailable(): Response {
  return apiError(503, "plan_change_unavailable", "changing plan needs the site's database to be updated first");
}
/** A payment of an earlier change waits for the bank: its page, to finish it. */
function paymentPending(url: string): Response {
  return json(409, { error: "payment_pending", detail: "an earlier plan change waits for the bank's approval on Stripe's page", url });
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

/** Whether a subscription read now is still the one a change may be made on: the record's own, active, of the price changed from, with no pending update or cancellation. */
function stillChangeable(c: Changeable, row: BillingRow, from: string, item: string | null): boolean {
  return c.sub.customer === row.customer && c.sub.id === row.subscription && c.sub.status === "active" && c.sub.price === from && !c.pending && c.sub.cancelAt === null && c.sub.cancelAtPeriodEnd === 0 && (item === null || c.item === item);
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
  if (rec.state === "refused") return changedSince();
  return json(200, { outcome: "failed" });
}

export { TARGET_NAMES };

export function planChangeRoutes(app: Hono, deps: Deps): void {
  if (!billingConfigured(deps.config)) return;

  /**
   * POST /api/v1/billing/plan-change/preview: Stripe's preview of the change to `plan` for the session's own
   * workspace, pinned under a new token (replacing any earlier preview that was not confirmed), and the confirmation
   * step's words. Counted per workspace (LIMITS_BILLING.planChange).
   */
  app.post(PLAN_CHANGE_PATHS.preview, async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { only: "session" });
    if (auth instanceof Response) return auth;
    if (auth.session === undefined) return json(401, { error: "unauthorized" });
    const plan = await bodyOf(c.req.raw, "plan");
    if (plan !== "yearly" && plan !== "monthly") return apiError(400, "bad_request", 'the body must name the plan to change to: {"plan": "yearly"} or {"plan": "monthly"}');
    const limit = await hitLimit(deps, LIMITS_BILLING.planChange, await workspaceKey(auth.workspaceId));
    if (limit.over) return tooMany(limit.retryAfterSeconds);
    const st = await standingFor(deps, auth.workspaceId, auth.session.userId);
    if (st instanceof Response) return st;
    const { row, standing } = st;
    const read = await readChange(deps, auth.workspaceId);
    if (read === "before") return unavailable();
    let held = recordOf(read.text);
    // A confirmation being asked of Stripe right now: not replaced under it.
    if (held !== null && held.state === "confirming" && (held.claimed ?? 0) > deps.now() - CLAIM_STALE_MS) return busy();
    const prices = await pricesOf(deps);
    if (!movesOffered(row, standing, prices).includes(plan) || row.subscription === null || row.customer === null) return notOffered();
    const target = prices.prices[plan]!.id;
    const now = await readChangeable(deps, row.subscription, auth.workspaceId);
    if (now === null) return stripeUnavailable();
    // An earlier change waits for the bank, or left something at Stripe: settled first.
    if (now.pending) {
      if (held !== null && held.state === "bank" && held.url !== undefined && held.sub === row.subscription) return paymentPending(held.url);
      return busy();
    }
    if (held !== null && held.invoice !== undefined && (held.state === "bank" || held.state === "void_due")) {
      const voided = await voidChangeInvoice(deps, held.invoice);
      if (voided === null) return stripeUnavailable();
      // Paid after all: with the price changed, Stripe applied it; without, money was taken for a change Stripe did not make.
      const applied = voided === "paid" && now.sub.price === held.price;
      if (voided === "paid" && !applied) console.error(PAID_UNAPPLIED);
      const next: ChangeRecord = { ...held, state: applied ? "changed" : voided === "paid" ? "failed" : held.state === "bank" ? "expired" : "failed" };
      const word = applied ? "changed" : voided === "paid" ? "paid_unapplied" : held.state === "bank" ? "expired" : "card_failed";
      if ((await writeChange(deps, auth.workspaceId, read.text, next, [outcomeRow(deps, auth.workspaceId, null, held, word, voided === "void" ? { voided: 1 } : {})])) === "lost") return busy();
      read.text = JSON.stringify(next);
      held = next;
    }
    if (!stillChangeable(now, row, now.sub.price ?? "", null) || !personalPriceOk(now.sub.price, row, prices)) return notOffered();
    const pd = Math.floor(deps.now() / 1000);
    const pin = { sub: row.subscription, item: now.item, price: target, from: now.sub.price!, pd };
    const p = await askPreview(deps, auth.workspaceId, row.customer, pin);
    if (p === null) return stripeUnavailable();
    const rec: ChangeRecord = { v: 1, token: newToken(), state: "previewed", target: plan, ...pin, due: p.due, cur: p.cur, at: deps.now() };
    if ((await writeChange(deps, auth.workspaceId, read.text, rec)) === "lost") return busy();
    return json(200, {
      token: rec.token,
      plan,
      ...screenOf(plan, p, now.card),
      figures: { charged_now: p.due, currency: p.cur, new_plan: p.plus, unused: p.minus, tax: p.tax, credit_applied: p.creditApplied, credit_left: p.creditLeft, period_start: p.start, period_end: p.end, card: now.card },
    });
  });

  /**
   * POST /api/v1/billing/plan-change: the confirmation of the workspace's latest preview, named by its token. Counted
   * per workspace (LIMITS_BILLING.planChange). Answers 200 with the outcome ("changed": Stripe changed the price, the
   * plan follows its notice; "bank": finish the payment on Stripe's page, `url`; "failed": the card was refused and
   * nothing was charged), the same outcome to every repeat of the same confirmation.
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
    const rec = recordOf(read.text);
    if (rec === null || rec.token !== token) return staleToken();
    const now = deps.now();
    // Decided already: the same answer again (a retry after a lost answer, a double click that came second).
    if (rec.state !== "previewed" && rec.state !== "confirming" && rec.state !== "unknown") return decided(rec);
    // Taken by another request that is still asking Stripe.
    if (rec.state === "confirming" && (rec.claimed ?? 0) > now - CLAIM_STALE_MS) return busy();
    const st = await standingFor(deps, ws, userId);
    if (st instanceof Response) return st;
    const { row } = st;
    if (row.subscription !== rec.sub || row.customer === null) return notOffered();
    // A confirmation whose answer from Stripe was lost: sent again with the same key, which replays Stripe's first
    // answer (never a second change), within the preview's life of its first sending; after that, preview again.
    const again = rec.state !== "previewed";
    if (again && (rec.claimed ?? 0) <= now - PREVIEW_LIFE_MS) return staleToken();
    if (!again && rec.at <= now - PREVIEW_LIFE_MS) return staleToken();
    if (!again && row.plan !== "personal") return notOffered();
    // Taken in hand, with its "about to do this" row, in one batch: of two requests only one goes on.
    const claimed: ChangeRecord = { ...rec, state: "confirming", claimed: again ? rec.claimed : now };
    try {
      await deps.db.batch([
        changeCas(ws, read.text, claimed),
        auditStatement(deps, { event: "plan_change_requested", userId, workspaceId: ws, detail: { plan: rec.target, plan_was: "personal", amount: rec.due, currency: rec.cur, ...(again ? { again: 1 } : {}) } }, { onlyAfterOneChange: true }),
      ]);
    } catch (err) {
      if (isNotNullViolation(err)) return busy();
      throw err;
    }
    let text = JSON.stringify(claimed);
    const finish = async (next: ChangeRecord, outcome: string, more: Record<string, number> = {}): Promise<Response> => {
      // The outcome is Stripe's whatever this write does: a write that lost (it cannot, the record is taken) changes no answer.
      await writeChange(deps, ws, text, next, [outcomeRow(deps, ws, userId, rec, outcome, more)]).catch(() => "lost");
      text = JSON.stringify(next);
      return decided(next);
    };
    // The figure shown is the figure charged: the subscription read again and Stripe's same preview asked again. Only a
    // confirmation sent again, whose first sending Stripe may have acted on (the price changed, or a pending update),
    // goes straight to the change: its key replays Stripe's first answer.
    const fresh = await readChangeable(deps, rec.sub, ws);
    if (fresh === null) return finishUnknown(deps, ws, userId, rec, text, "no_answer", claimed);
    const actedOn = fresh.sub.price === rec.price || fresh.pending;
    if (!(again && actedOn)) {
      if (!stillChangeable(fresh, row, rec.from, rec.item)) return finish({ ...claimed, state: "refused" }, "refused");
      const p = await askPreview(deps, ws, row.customer, rec);
      if (p === null) return finishUnknown(deps, ws, userId, rec, text, "no_answer", claimed);
      if (p.due !== rec.due || p.cur !== rec.cur) return finish({ ...claimed, state: "refused" }, "refused");
    }
    // The change, on the existing subscription, for the preview's moment; the bank's approval or a refused card leave
    // the subscription as it was (pending_if_incomplete).
    let a;
    try {
      a = await deps.stripe!.call(
        "POST",
        `/v1/subscriptions/${rec.sub}`,
        [
          ["items[0][id]", rec.item],
          ["items[0][price]", rec.price],
          ["proration_behavior", "always_invoice"],
          ["proration_date", String(rec.pd)],
          ["billing_cycle_anchor", "now"],
          ["payment_behavior", "pending_if_incomplete"],
          ["expand[]", "latest_invoice.payments.data.payment.payment_intent"],
        ],
        `plan_change_${ws}_${rec.token}`,
      );
    } catch {
      return finishUnknown(deps, ws, userId, rec, text, "no_answer", claimed);
    }
    // The card refused outright (402): nothing changed; anything the attempt left open is voided.
    if (a.status === 402) {
      const cleaned = await voidLeftOpen(deps, rec.sub);
      return finish({ ...claimed, state: cleaned ? "failed" : "void_due" }, "card_failed", cleaned ? {} : { void_due: 1 });
    }
    if (a.status !== 200 || !isObj(a.body)) {
      // Stripe refused the request itself (400, 403, 404: nothing was changed): recorded for the admin, and the page says
      // the payment service did not answer. A conflict (409, the same key in use), a limit (429) or no answer is not a
      // refusal: the same confirmation may be sent again.
      if (a.status === 400 || a.status === 403 || a.status === 404) {
        await refused(deps, "plan_change_update", `status_${a.status}`, ws);
        await finish({ ...claimed, state: "failed" }, "stripe_refused");
        return stripeUnavailable();
      }
      return finishUnknown(deps, ws, userId, rec, text, "no_answer", claimed);
    }
    const b = a.body;
    const sub = subscriptionOf(b, rec.sub);
    const inv = isObj(b.latest_invoice) ? b.latest_invoice : null;
    const invId = inv !== null && typeof inv.id === "string" && /^in_[A-Za-z0-9_]{1,250}$/.test(inv.id) ? inv.id : null;
    const charged = inv !== null && whole(inv.amount_due) ? inv.amount_due : null;
    const pending = b.pending_update !== null && b.pending_update !== undefined;
    if (sub === null || (pending && invId === null)) {
      await refused(deps, "plan_change_update", sub === null ? "subscription" : "latest_invoice", ws);
      return finishUnknown(deps, ws, userId, rec, text, "no_answer", claimed);
    }
    if (!pending) {
      if (sub.price !== rec.price) {
        await refused(deps, "plan_change_update", "price", ws);
        return finishUnknown(deps, ws, userId, rec, text, "no_answer", claimed);
      }
      // Paid (or nothing was due). Never expected: more charged than confirmed. Said, for the admin, and recorded.
      if (charged !== null && charged > rec.due) console.error(CHARGED_MORE);
      return finish({ ...claimed, state: "changed", ...(invId === null ? {} : { invoice: invId }) }, "changed", charged !== null && charged > rec.due ? { differs: 1 } : {});
    }
    // Not paid: the subscription is as it was at Stripe. The bank's approval, for no more than was confirmed, goes to
    // Stripe's page for it; anything else (a refused card, an answer not understood, a larger amount) is voided now.
    const pi = paymentIntentOf(inv);
    const url = inv !== null ? inv.hosted_invoice_url : null;
    const expires = isObj(b.pending_update) && whole(b.pending_update.expires_at) ? b.pending_update.expires_at : null;
    if (pi === "requires_action" && stripePage(url, "invoice.stripe.com") && (charged === null || charged <= rec.due)) {
      return finish({ ...claimed, state: "bank", invoice: invId!, url, ...(expires === null ? {} : { expires }) }, "bank_approval");
    }
    if (charged !== null && charged > rec.due) console.error(CHARGED_MORE);
    const voided = await voidChangeInvoice(deps, invId!);
    if (voided === "paid") return finish({ ...claimed, state: "changed", invoice: invId! }, "changed");
    return finish({ ...claimed, state: voided === "void" ? "failed" : "void_due", invoice: invId! }, "card_failed", voided === "void" ? { voided: 1 } : { void_due: 1 });
  });
}

/** The status of the payment intent of an invoice Stripe answered expanded (latest_invoice.payments.data[].payment.payment_intent), or null. */
function paymentIntentOf(inv: Obj | null): string | null {
  if (inv === null || !isObj(inv.payments) || !Array.isArray(inv.payments.data)) return null;
  for (const p of inv.payments.data) {
    if (!isObj(p) || !isObj(p.payment) || !isObj(p.payment.payment_intent)) continue;
    const s = p.payment.payment_intent.status;
    if (typeof s === "string") return s;
  }
  return null;
}

/**
 * After Stripe refused the card outright (402): the subscription's open invoices that a change made
 * (billing_reason subscription_update) are voided, so none is left to charge later. True when none is left open.
 */
async function voidLeftOpen(deps: Deps, sub: string): Promise<boolean> {
  if (deps.stripe === undefined) return false;
  let list;
  try {
    list = await deps.stripe.call("GET", "/v1/invoices", [["subscription", sub], ["status", "open"], ["limit", String(VOIDS_AT_MOST)]]);
  } catch {
    return false;
  }
  if (list.status !== 200 || !isObj(list.body) || !Array.isArray(list.body.data)) return false;
  for (const inv of list.body.data) {
    if (!isObj(inv) || typeof inv.id !== "string" || inv.status !== "open" || inv.billing_reason !== "subscription_update") continue;
    if ((await voidChangeInvoice(deps, inv.id)) !== "void") return false;
  }
  return list.body.has_more !== true;
}

/**
 * No definite answer from Stripe: the change stays taken ("unknown"), so the same confirmation may be sent again (the
 * idempotency key replays Stripe's first answer, never a second change), and the page says the payment service did
 * not answer.
 */
async function finishUnknown(deps: Deps, ws: string, userId: string, rec: ChangeRecord, text: string, outcome: string, claimed: ChangeRecord): Promise<Response> {
  await writeChange(deps, ws, text, { ...claimed, state: "unknown" }, [outcomeRow(deps, ws, userId, rec, outcome)]).catch(() => "lost");
  return stripeUnavailable();
}

/** The line when Stripe's invoice for a change says more than the subscriber confirmed. Fixed text: never an id or an amount. */
// UNAPPROVED wording
export const CHARGED_MORE = "billing: Stripe's invoice for a plan change was for more than the subscriber confirmed. An unpaid one is voided; look at the workspace's subscription in Stripe.";

