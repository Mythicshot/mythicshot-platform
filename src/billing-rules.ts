// The rules of billing (0.1.57, Plan 2l items 1, 2, 3 and 9): the three settings that switch it
// on, the plans and their prices as Stripe gives them, the plan's and the trial's allowances, and
// where a workspace stands. Pure: it imports nothing, so src/usage.ts (which every upload loads)
// and the settings of both targets can use it whatever the order the modules load in. The routes
// are in src/billing.ts; the prices are read from Stripe by src/billing-prices.ts.
//
// Billing exists only when all three settings are present: STRIPE_API_KEY, STRIPE_WEBHOOK_SECRET
// and STRIPE_PUBLISHABLE_KEY. With any of them missing `config.billing` is absent, and nothing in
// this file changes anything: the allowance is the one of the version before it, byte for byte,
// no route of src/billing.ts is registered, and no workspace is ever read-only.
//
// The prices are not settings. Each plan's price is the active price in Stripe with the plan's
// fixed lookup key (LOOKUP_KEYS): mythicshot_essentials_monthly, mythicshot_essentials_yearly and
// mythicshot_personal_yearly. A price change is made in Stripe alone: create the new price and
// transfer the lookup key to it; the site reads it within PRICE_CACHE_MS (src/billing-prices.ts),
// and a subscriber on the old price keeps it and keeps the plan stored for it. A plan whose key
// has no active price is not sold; without the monthly Essentials price nothing is sold (the pages
// say so plainly) though billing stays on: workspaces keep their trials and subscriptions, and the
// notices are taken. The start never asks Stripe, so whether a price exists is known only once a
// page or a checkout has asked (the admin's summary says what was found).
//
// The three price settings of before, STRIPE_PRICE_ID, STRIPE_PRICE_ID_YEARLY (0.1.76) and
// STRIPE_PRICE_ID_PERSONAL, stay as optional overrides: a price a setting names is that plan's
// price, and no lookup is made for it; without STRIPE_PLANS a site that names any sells exactly the
// plans it names (plansWanted), as before lookup keys. STRIPE_PLANS lists the plans sold. Mythicshot
// Personal is a second plan with an allowance of PERSONAL_BYTES in place of PLAN_BYTES. A
// subscription stored as Personal keeps its plan, its name and its allowance once the plan is
// sold no more. Its mark is a column of its own (subscription_plan_personal, migration 0030), read
// with subscription_plan as one plan (BILLING_COLUMNS_SQL, PLAN_SQL).
//
// With billing on, a workspace stands in one of these places (standingOf), in this order:
// - subscribed: Stripe says `active`, `trialing` or `past_due` (Stripe retries a failed renewal
//   and the account keeps working meanwhile). The allowance is the plan's: PERSONAL_BYTES on the
//   Personal plan, PLAN_BYTES on any other (planBytesOf). A live subscription
//   wins over everything below, the exemptions included. With a cancellation on record it is
//   "ending" on the dashboard, and still subscribed until then. A live status whose stored
//   period ended more than STALE_MS ago is `stale`: it is read back from Stripe before it is
//   trusted (src/billing.ts), and while it cannot be read the workspace is read-only for writes.
// - exempt: a workspace made while billing was off (`billing_trial` 0: every workspace before
//   migration 0021, and every one a site without billing makes) or one of the site's admin: the
//   site's default allowance, no trial, no notice, never read-only, exactly as before billing.
//   So is a workspace with an allowance the admin set by hand that has never had a subscription
//   (room given without a payment).
// - ended: Stripe says `canceled` or `unpaid` (0.1.62: no longer `incomplete_expired`, a first
//   payment that never completed, which is the trial below). Read-only at once: view,
//   download and delete work; upload, publish, rename and widening who may view are refused
//   (src/billing.ts, readOnlyRefusal). The allowance stays the plan's (or the admin's number),
//   so the content it holds is never "over" unless it was over before it ended.
// - trial: no subscription that ever went live (none at all, or one Stripe calls `incomplete`,
//   `incomplete_expired` or `paused`): TRIAL_BYTES for TRIAL_MS from the workspace's creation.
// - trial_over: the same, past TRIAL_MS: read-only like an ended subscription. Removing anything
//   is the next slice, and nothing here deletes, unpublishes or mails.
// An allowance an admin set by hand (workspace.storage_allowance_bytes) is always the size, in
// every place above.

/** The dashboard's two billing pages (src/dash/billing.ts): Subscribe, and where Stripe sends a person back. */
export const SUBSCRIBE_PATH = "/billing/subscribe";
export const RETURN_PATH = "/billing/return";

/** The plan's name, as the approved screens write it. */
export const PLAN_NAME = "Mythicshot Essentials";
/** The Personal plan's name and allowance, as the approved design states them: sold only while it has a price. */
export const PERSONAL_PLAN_NAME = "Mythicshot Personal";
/** 1 GiB: the allowance of a workspace subscribed to the Personal plan, so "1 GB" on the dashboard is never less. */
export const PERSONAL_BYTES = 1_073_741_824;

/**
 * Which plan a subscription is on (0.1.76): "monthly" or "yearly" (Mythicshot Essentials at its
 * monthly or yearly price) or "personal" (Mythicshot Personal, yearly). Stored on the workspace as
 * Stripe's read-back says it (subscription_plan, migration 0027, and for "personal"
 * subscription_plan_personal, migration 0030); a subscription stored before then has none and
 * reads as the monthly plan it was.
 */
export type Plan = "monthly" | "yearly" | "personal";
export const PLANS = ["monthly", "yearly", "personal"] as const;

/**
 * The fixed lookup key of each plan's price in Stripe: the price the site sells a plan at is the
 * active price that carries its key (src/billing-prices.ts). Constants of the product, the same on
 * every install. A price change is a new price in Stripe with the key transferred to it.
 */
export const LOOKUP_KEYS: Readonly<Record<Plan, string>> = {
  monthly: "mythicshot_essentials_monthly",
  yearly: "mythicshot_essentials_yearly",
  personal: "mythicshot_personal_yearly",
};
/** The billing period each plan's price must have, one period at a time. */
export const PLAN_INTERVAL: Readonly<Record<Plan, "month" | "year">> = { monthly: "month", yearly: "year", personal: "year" };

/** A plan's price as the site knows it: its id, and as Stripe gives them its amount (smallest unit), currency, period and product, or null where not read. */
export type KnownPrice = { id: string; amount: number | null; currency: string | null; interval: "month" | "year" | null; product?: string | null };
/** A price whose amount, currency and period are known: one the pages can state. */
export type StatedPrice = KnownPrice & { amount: number; currency: string; interval: "month" | "year" };
/**
 * The prices of the plans as the site knows them now. `state` "unknown" when a read of Stripe
 * gave no definite answer, so the plans that needed it are missing from `prices`; "known" when
 * every read did (a plan missing then has no usable price in Stripe).
 */
export type PriceList = { state: "known" | "unknown"; prices: Partial<Record<Plan, KnownPrice>> };

/** True for a price the pages can state. */
export function isStated(p: KnownPrice | undefined): p is StatedPrice {
  return p !== undefined && p.amount !== null && p.currency !== null && p.interval !== null;
}

/** The order the Subscribe page offers the plans in: Personal, yearly, monthly. */
const OFFER_ORDER = ["personal", "yearly", "monthly"] as const;

/** The plans whose price is stated, in the Subscribe page's order; none without the monthly one (it is required). */
export function plansOnSale(list: PriceList): Plan[] {
  if (!isStated(list.prices.monthly)) return [];
  return OFFER_ORDER.filter((p) => isStated(list.prices[p]));
}

/** The plans a checkout may be made for (a price id known), in the same order; none without the monthly one. */
export function plansChargeable(list: PriceList): Plan[] {
  if (list.prices.monthly === undefined) return [];
  return OFFER_ORDER.filter((p) => list.prices[p] !== undefined);
}

/** The plan whose price in this list has this id, or null. */
export function planOfPriceIn(list: PriceList | null, id: string): Plan | null {
  if (list === null) return null;
  for (const plan of PLANS) if (list.prices[plan]?.id === id) return plan;
  return null;
}

/**
 * The currencies Stripe gives amounts of with no decimals (in whole units) and with three. Every
 * other currency has two. Stripe's own rules, not Intl's data (Intl writes ISK with none, where
 * Stripe takes two).
 * Checked against Stripe's currencies page on 2026-12-01: ISK and UGX are given with two decimals
 * (500 is 5) and charged in whole units only (WHOLE_UNIT_CURRENCIES); HUF and TWD are given with
 * two. The rest of the zero-decimal list and the three-decimal list are from memory, not checked.
 */
export const ZERO_DECIMAL_CURRENCIES: readonly string[] = ["bif", "clp", "djf", "gnf", "jpy", "kmf", "krw", "mga", "pyg", "rwf", "vnd", "vuv", "xaf", "xof", "xpf"];
/** Given with two decimals but written in whole units, with no decimals shown (checked 2026-12-01). */
export const WHOLE_UNIT_CURRENCIES: readonly string[] = ["isk", "ugx"];
export const THREE_DECIMAL_CURRENCIES: readonly string[] = ["bhd", "jod", "kwd", "omr", "tnd"];

/** How many decimals Stripe's amounts of this currency have: 0, 3, or 2 for every other. */
export function stripeDecimals(currency: string): number {
  const c = currency.toLowerCase();
  return ZERO_DECIMAL_CURRENCIES.includes(c) ? 0 : THREE_DECIMAL_CURRENCIES.includes(c) ? 3 : 2;
}

/**
 * An amount as a sentence writes it, from what Stripe gives (never a constant): "$7 a month",
 * "$9.50 a month", "€70 a year". Whole amounts have no decimals. The amount is in the currency's
 * smallest unit, as Stripe gives it, with Stripe's own decimals (stripeDecimals).
 */
export function priceWordsOf(p: { amount: number; currency: string; interval: "month" | "year" }): string {
  const code = p.currency.toUpperCase();
  let text: string;
  try {
    const digits = stripeDecimals(code);
    const value = p.amount / 10 ** digits;
    const shown = WHOLE_UNIT_CURRENCIES.includes(p.currency.toLowerCase()) ? 0 : digits;
    const whole = Number.isInteger(value);
    text = new Intl.NumberFormat("en-US", { style: "currency", currency: code, minimumFractionDigits: whole ? 0 : shown, maximumFractionDigits: shown }).format(value);
  } catch {
    const digits = stripeDecimals(code);
    text = `${(p.amount / 10 ** digits).toFixed(digits)} ${code}`;
  }
  return `${text} a ${p.interval}`;
}

/**
 * The plans on sale as the pages and mails state them: each price in words, and how many months
 * of the monthly price the yearly one saves when that is a whole number of at least one (the note
 * beside the yearly choice). offerOf gives null when nothing is on sale (prices not known right
 * now, or no monthly price).
 */
export type Offer = { monthly: string; yearly?: string; personal?: string; monthsFree?: number; ids?: Partial<Record<Plan, string>> };

export function offerOf(list: PriceList): Offer | null {
  const sale = plansOnSale(list);
  if (sale.length === 0) return null;
  const m = list.prices.monthly as StatedPrice;
  // The price id of each plan on sale: the page carries it, and a checkout must name it.
  const ids: Partial<Record<Plan, string>> = {};
  for (const plan of sale) ids[plan] = list.prices[plan]!.id;
  const offer: Offer = { monthly: priceWordsOf(m), ids };
  const y = list.prices.yearly;
  if (sale.includes("yearly") && isStated(y)) {
    offer.yearly = priceWordsOf(y);
    const saved = 12 * m.amount - y.amount;
    if (y.currency === m.currency && m.amount > 0 && saved > 0 && saved % m.amount === 0) offer.monthsFree = saved / m.amount;
  }
  const p = list.prices.personal;
  if (sale.includes("personal") && isStated(p)) offer.personal = priceWordsOf(p);
  return offer;
}

/** An amount, currency and period as words, or null when one of them is not known. */
export function paidWords(amount: number | null, currency: string | null, interval: string | null): string | null {
  if (amount === null || currency === null || (interval !== "month" && interval !== "year")) return null;
  return priceWordsOf({ amount, currency, interval });
}

/** Both Essentials prices in one phrase (the owner's approved form, "<monthly> or <yearly>"), or the monthly one alone. */
export function essentialsPriceWords(offer: Offer): string {
  return offer.yearly !== undefined ? `${offer.monthly} or ${offer.yearly}` : offer.monthly;
}

/**
 * Every plan on sale in one phrase, where a sentence names the prices and the Personal plan is
 * sold: each plan by its name, its price or prices and its allowance.
 */
export function personalOfferWords(offer: Offer): string {
  // UNAPPROVED wording
  return `${PERSONAL_PLAN_NAME} for ${offer.personal} (1 GB) or ${PLAN_NAME} for ${essentialsPriceWords(offer)} (5 GB)`;
}
/** 5 GiB: the allowance of a workspace subscribed to Mythicshot Essentials, so "5 GB" on the dashboard is never less. */
export const PLAN_BYTES = 5_368_709_120;
/** 100 MB (1024 × 1024 × 100): the allowance of a workspace on its trial. */
export const TRIAL_BYTES = 104_857_600;

const DAY_MS = 86_400_000;
/** How long the trial lasts, from the workspace's creation. */
export const TRIAL_MS = 90 * DAY_MS;
/** How long a lapsed workspace's links stay up after its subscription ended (shown only; the next slice acts on it). */
export const LINKS_GRACE_MS = 30 * DAY_MS;
/** How long after a subscription ended its content is removed (shown only; the next slice acts on it). */
export const REMOVAL_MS = 90 * DAY_MS;
export const DAY = DAY_MS;
/** How long past its stored period's end a live status is trusted without asking Stripe again. */
export const STALE_MS = 3 * DAY_MS;
/** How long a read-back's outcome stands for a stale row before Stripe is asked again. */
export const HEAL_EVERY_MS = 60_000;
/** How long Stripe's confirmation of a live status with an old period end is trusted. */
export const CONFIRMED_FOR_MS = DAY_MS;

/** Stripe's subscription statuses in which the workspace has the plan. */
export const LIVE_STATUSES = ["active", "trialing", "past_due"] as const;
/** Stripe's subscription statuses that end it: the workspace is read-only. */
export const ENDED_STATUSES = ["canceled", "unpaid", "incomplete_expired"] as const;
/**
 * The ended statuses of a subscription that once went live (0.1.62): the workspace is read-only
 * and on the ended clock. `incomplete_expired` is not one of them: a first payment that never
 * completed is a subscription that never went live, so the workspace stays on its trial.
 */
export const LAPSED_STATUSES = ["canceled", "unpaid"] as const;
/**
 * The statuses Stripe never moves a subscription out of (0.1.62): nothing more can be charged.
 * Every other subscription on record is cancelled at Stripe before a removal or a delete.
 */
export const FINAL_STATUSES = ["canceled", "incomplete_expired"] as const;
/** Every status migration 0021 takes: the live and ended ones, and the two that are neither. */
export const STRIPE_STATUSES = [...LIVE_STATUSES, ...ENDED_STATUSES, "incomplete", "paused"] as const;
export type StripeStatus = (typeof STRIPE_STATUSES)[number];

/**
 * The settings, as checked at the start. The key and the signing secret are never logged,
 * answered or put in an error; the publishable key is public by design (Stripe's page in the
 * browser needs it) and is handed to the Subscribe page by the checkout route.
 */
export type BillingSettings = {
  apiKey: string;
  webhookSecret: string;
  publishableKey: string;
  /**
   * The three optional overrides of a plan's price (STRIPE_PRICE_ID, STRIPE_PRICE_ID_YEARLY and
   * STRIPE_PRICE_ID_PERSONAL): a price named here is that plan's price, and no lookup is made for
   * it. Absent (the key is not there at all): the plan's price is the one with its lookup key.
   */
  priceId?: string;
  priceIdYearly?: string;
  priceIdPersonal?: string;
  /**
   * The plans sold, from the optional STRIPE_PLANS (monthly always among them). Absent: every plan
   * whose lookup key finds a price on a site that names no price, and exactly the plans named on a
   * site that names any (plansWanted).
   */
  plans?: Plan[];
};

/** The names of the three settings that switch billing on, in the order they are checked. */
export const BILLING_SETTINGS = ["STRIPE_API_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PUBLISHABLE_KEY"] as const;
/** The optional overrides of the plans' prices, each beside the three. */
export const MONTHLY_PRICE_SETTING = "STRIPE_PRICE_ID";
export const YEARLY_PRICE_SETTING = "STRIPE_PRICE_ID_YEARLY";
export const PERSONAL_PRICE_SETTING = "STRIPE_PRICE_ID_PERSONAL";
/** The optional list of the plans sold. */
export const PLANS_SETTING = "STRIPE_PLANS";
/** Each plan's override setting. */
export const PRICE_SETTING_OF = { monthly: MONTHLY_PRICE_SETTING, yearly: YEARLY_PRICE_SETTING, personal: PERSONAL_PRICE_SETTING } as const;
/** The shape of a price id as the settings take it. */
const PRICE_ID = /^price_[A-Za-z0-9_]{1,250}$/;

const SHAPES: Record<(typeof BILLING_SETTINGS)[number], { test: (v: string) => boolean; says: string }> = {
  STRIPE_API_KEY: { test: (v) => v.startsWith("rk_") || v.startsWith("sk_"), says: "a Stripe key, which starts with rk_ (a restricted key) or sk_" },
  STRIPE_WEBHOOK_SECRET: { test: (v) => v.startsWith("whsec_"), says: "the listener's signing secret, which starts with whsec_" },
  STRIPE_PUBLISHABLE_KEY: { test: (v) => v.startsWith("pk_"), says: "a Stripe publishable key, which starts with pk_" },
};

type RawBilling = Partial<Record<(typeof BILLING_SETTINGS)[number] | (typeof PRICE_SETTING_OF)[Plan] | typeof PLANS_SETTING, unknown>>;

/**
 * STRIPE_PLANS from its raw value: null when unset, empty or only spaces; the plans when it is a
 * comma-separated list of monthly, yearly and personal, each once, monthly among them; else the one
 * fixed line that names the setting and never the value.
 */
function plansFrom(v: unknown): { ok: true; plans: Plan[] } | { ok: false; problem: string } | null {
  if (v === undefined || v === null) return null;
  // UNAPPROVED wording
  const problem = { ok: false as const, problem: `billing: ${PLANS_SETTING} is not a list of the plans sold, monthly with yearly and personal if they are sold, separated by commas (such as monthly,yearly). Fix it, or remove it.` };
  if (typeof v !== "string") return problem;
  const text = v.trim();
  if (text === "") return null;
  const parts = text.split(",").map((x) => x.trim());
  if (parts.some((x) => !(PLANS as readonly string[]).includes(x)) || new Set(parts).size !== parts.length || !parts.includes("monthly")) return problem;
  return { ok: true, plans: PLANS.filter((x) => parts.includes(x)) };
}

/**
 * The billing settings from the raw values. Each is trimmed. A value that is unset, empty or only
 * spaces is missing. With all three missing (and no price setting) billing is off (`billing`
 * null) and nothing else is said; with some but not all, it is a problem naming the missing ones.
 * The two keys must be of one mode, both test or both live. A value that is present but not of
 * its shape (or not text at all) is a problem: one fixed line that names the setting and never
 * repeats its value, for the entry to refuse to start with. Nothing about a key is checked but its
 * prefix. The three price settings are optional overrides, each of a price id's shape, no two the
 * same price. Nothing here asks Stripe: whether a price exists is known only once a page or a
 * checkout has asked (src/billing-prices.ts).
 */
export function billingFromSettings(raw: RawBilling): { ok: true; billing: BillingSettings | null } | { ok: false; problem: string } {
  const values: Partial<Record<(typeof BILLING_SETTINGS)[number], string>> = {};
  for (const name of BILLING_SETTINGS) {
    const v = raw[name];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") return { ok: false, problem: `billing: ${name} is not ${SHAPES[name].says}. Fix it, or remove all three Stripe settings to run without billing.` };
    const text = v.trim();
    if (text === "") continue;
    if (!SHAPES[name].test(text)) return { ok: false, problem: `billing: ${name} is not ${SHAPES[name].says}. Fix it, or remove all three Stripe settings to run without billing.` };
    values[name] = text;
  }
  const { STRIPE_API_KEY: apiKey, STRIPE_WEBHOOK_SECRET: webhookSecret, STRIPE_PUBLISHABLE_KEY: publishableKey } = values;
  const missing = BILLING_SETTINGS.filter((name) => values[name] === undefined);
  // The optional overrides: unset, empty or only spaces is not there at all.
  const prices: Partial<Record<Plan, string>> = {};
  for (const plan of PLANS) {
    const found = priceFrom(plan, raw[PRICE_SETTING_OF[plan]]);
    if (found !== null && !found.ok) return found;
    if (found !== null) prices[plan] = found.price;
  }
  const plans = plansFrom(raw[PLANS_SETTING]);
  if (plans !== null && !plans.ok) return plans;
  // None at all: billing is off, exactly as before billing existed. A price setting alone is not billing.
  if (missing.length === BILLING_SETTINGS.length && Object.keys(prices).length === 0 && plans === null) return { ok: true, billing: null };
  if (apiKey === undefined || webhookSecret === undefined || publishableKey === undefined) {
    return { ok: false, problem: `billing: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing. Set all three Stripe settings to switch billing on, or none of them to leave it off.` };
  }
  const apiMode = keyMode(apiKey);
  if (apiMode === null || apiMode !== keyMode(publishableKey)) {
    return { ok: false, problem: "billing: STRIPE_API_KEY and STRIPE_PUBLISHABLE_KEY must both be test keys (rk_test_ or sk_test_ with pk_test_) or both live keys (rk_live_ or sk_live_ with pk_live_)." };
  }
  // A price named for a plan that is not sold.
  if (plans !== null) {
    for (const plan of PLANS) {
      // UNAPPROVED wording
      if (prices[plan] !== undefined && !plans.plans.includes(plan)) return { ok: false, problem: `billing: ${PRICE_SETTING_OF[plan]} names a price of a plan ${PLANS_SETTING} does not list. Add ${plan} to ${PLANS_SETTING}, or remove ${PRICE_SETTING_OF[plan]}.` };
    }
  }
  // No two plans at one price.
  for (const [a, b] of [["yearly", "monthly"], ["personal", "monthly"], ["personal", "yearly"]] as const) {
    if (prices[a] !== undefined && prices[a] === prices[b]) {
      // UNAPPROVED wording (generalised from the approved line for the yearly price)
      return { ok: false, problem: `billing: ${PRICE_SETTING_OF[a]} names the same price as ${PRICE_SETTING_OF[b]}. Set it to the id of the ${a === "personal" ? "Personal" : "yearly"} price, or remove it to use the price with the lookup key ${LOOKUP_KEYS[a]}.` };
    }
  }
  return {
    ok: true,
    billing: {
      apiKey,
      webhookSecret,
      ...(prices.monthly !== undefined ? { priceId: prices.monthly } : {}),
      publishableKey,
      ...(prices.yearly !== undefined ? { priceIdYearly: prices.yearly } : {}),
      ...(prices.personal !== undefined ? { priceIdPersonal: prices.personal } : {}),
      ...(plans !== null ? { plans: plans.plans } : {}),
    },
  };
}

/**
 * The plans this site may sell (src/billing-prices.ts reads a price for each): those STRIPE_PLANS
 * lists; without it, every plan on a site that names no price (each found by its lookup key), and
 * exactly the plans named on a site that names any (no lookup at all, as before lookup keys).
 */
export function plansWanted(billing: BillingSettings): Plan[] {
  if (billing.plans !== undefined) return [...billing.plans];
  const named = PLANS.filter((p) => overrideOf(billing, p) !== undefined);
  return named.length === 0 ? [...PLANS] : named;
}

/**
 * One optional price setting from its raw value: null when unset, empty or only spaces; the price
 * when it is of a price id's shape; else the one fixed line that names the setting and never the value.
 */
function priceFrom(plan: Plan, v: unknown): { ok: true; price: string } | { ok: false; problem: string } | null {
  if (v === undefined || v === null) return null;
  // UNAPPROVED wording (the end of the line: a price setting is now an override)
  const problem = { ok: false as const, problem: `billing: ${PRICE_SETTING_OF[plan]} is not the id of a Stripe price, which starts with price_. Fix it, or remove it to use the price with the lookup key ${LOOKUP_KEYS[plan]}.` };
  if (typeof v !== "string") return problem;
  const text = v.trim();
  if (text === "") return null;
  return PRICE_ID.test(text) ? { ok: true, price: text } : problem;
}

/** The price a setting names for this plan (an override), or undefined. */
export function overrideOf(billing: BillingSettings, plan: Plan): string | undefined {
  return plan === "monthly" ? billing.priceId : plan === "yearly" ? billing.priceIdYearly : billing.priceIdPersonal;
}

/** The name of a stored plan: PERSONAL_PLAN_NAME for "personal", PLAN_NAME for any other or none. */
export function planNameOf(plan: string | null): string {
  return plan === "personal" ? PERSONAL_PLAN_NAME : PLAN_NAME;
}

/** The allowance of a stored plan: PERSONAL_BYTES for "personal", PLAN_BYTES for any other or none. */
export function planBytesOf(plan: string | null): number {
  return plan === "personal" ? PERSONAL_BYTES : PLAN_BYTES;
}

/** The mode of a Stripe key from its prefix: test, live, or null when the prefix does not say. */
export function keyMode(key: string): "test" | "live" | null {
  if (/^(?:rk|sk|pk)_test_/.test(key)) return "test";
  if (/^(?:rk|sk|pk)_live_/.test(key)) return "live";
  return null;
}

/** True when both of the site's Stripe keys are test-mode keys (a Stripe sandbox). */
export function testKeys(billing: BillingSettings): boolean {
  return keyMode(billing.apiKey) === "test" && keyMode(billing.publishableKey) === "test";
}

/**
 * The statement that makes a workspace row. Without billing it is the statement of the version
 * before billing, byte for byte, so the workspace has `billing_trial` 0 (exempt, also if billing
 * is switched on later); with billing on the workspace is put on the trial clock.
 */
export function newWorkspaceStatement(deps: { config: { billing?: BillingSettings | null } }, id: string, name: string, now: number, opts: { trialOver?: boolean } = {}): { sql: string; params: (string | number)[] } {
  if (!billingConfigured(deps.config)) return { sql: "INSERT INTO workspace (id, name, created_at) VALUES (?, ?, ?)", params: [id, name, now] };
  // An address that had a trial before (open sign-up, src/signup.ts; migration 0044): its trial ends
  // the moment the workspace is made, so it can subscribe at once and gets no second trial.
  if (opts.trialOver === true) return { sql: "INSERT INTO workspace (id, name, created_at, billing_trial, trial_ends_at) VALUES (?, ?, ?, 1, ?)", params: [id, name, now, now] };
  return { sql: "INSERT INTO workspace (id, name, created_at, billing_trial) VALUES (?, ?, ?, 1)", params: [id, name, now] };
}

/**
 * The end of the trial of the workspace row `ws` names (an alias of the workspace table, such as
 * `workspace`), as SQL, taking no parameter: its own trial end where one is stored first (migration
 * 0044: an address that had a trial before), else TRIAL_MS after its creation. `withEnd` false (a
 * database before 0044): TRIAL_MS after its creation, the text of before.
 */
export const trialEndSql = (ws: string, withEnd: boolean) => (withEnd ? `coalesce(${ws}.trial_ends_at, ${ws}.created_at + ${TRIAL_MS})` : `${ws}.created_at + ${TRIAL_MS}`);

/** True for a workspace whose trial was over the moment it was made: an address that had a trial before (migration 0044). */
export function trialUsedBefore(row: { created_at: number; trial_ends?: number | null }): boolean {
  return typeof row.trial_ends === "number" && row.trial_ends <= row.created_at;
}

/** The end of the trial of a billing row, as trialEndSql reads it. */
export function trialEndOf(row: { created_at: number; trial_ends?: number | null }): number {
  return typeof row.trial_ends === "number" ? row.trial_ends : row.created_at + TRIAL_MS;
}

/** True when the config has billing switched on. */
export function billingConfigured(config: { billing?: BillingSettings | null }): boolean {
  return config.billing !== undefined && config.billing !== null;
}

const quoted = (list: readonly string[]) => list.map((s) => `'${s}'`).join(", ");

/**
 * Whether the row of `workspace` in scope belongs to the site's admin: an account of it is an
 * admin. A scalar expression that takes no parameter.
 */
export const WORKSPACE_IS_ADMIN_SQL =
  "EXISTS (SELECT 1 FROM membership bm JOIN user bu ON bu.id = bm.user_id WHERE bm.workspace_id = workspace.id AND bu.is_admin = 1)";

/**
 * The plan of the row of `workspace` in scope, as one value: 'personal' where its Personal mark is
 * set (migration 0030), else what subscription_plan says ('monthly', 'yearly' or null). It takes no
 * parameter.
 */
export const PLAN_SQL = "CASE WHEN coalesce(workspace.subscription_plan_personal, 0) = 1 AND workspace.subscription_plan IS NULL THEN 'personal' ELSE workspace.subscription_plan END";
// A row with both columns set (after a rollback, an older version wrote subscription_plan on a row
// whose mark it does not know) reads as what subscription_plan says: an Essentials plan, the larger
// allowance, so nobody who may pay for Essentials is held to 1 GB. The next write from Stripe's
// read-back (a notice or a heal) leaves exactly one of the two set (src/billing.ts, planColumns).

/** True for the row of `workspace` in scope on the Personal plan alone (PLAN_SQL's 'personal'); never null. No parameter. */
const PERSONAL_ONLY_SQL = "(coalesce(workspace.subscription_plan_personal, 0) = 1 AND workspace.subscription_plan IS NULL)";

/** The allowance of the plan of the row of `workspace` in scope, as planBytesOf gives it for PLAN_SQL. It takes no parameter. */
const PLAN_BYTES_SQL = `CASE WHEN ${PERSONAL_ONLY_SQL} THEN ${PERSONAL_BYTES} ELSE ${PLAN_BYTES} END`;

/**
 * The allowance of the row of `workspace` in scope, taking one parameter, the site's default.
 * Without billing it is the text of the version before billing exactly. With billing: the
 * workspace's own number, else its plan's for a live subscription, the site's default for an
 * exempt workspace, its plan's for an ended subscription, else the trial's. A workspace's plan is
 * Personal only while its Personal mark is set, which only a site that sold the Personal plan
 * writes, so on every other workspace the value is the one of the version before it. An exempt
 * workspace (or the admin's) with a live Personal subscription has the larger of the site's
 * default and the plan's 1 GB (none, for no limit), so subscribing never lowers it; one with a live
 * Essentials subscription has the plan's 5 GiB, as before.
 */
export function allowanceSqlOf(config: { billing?: BillingSettings | null }): string {
  if (!billingConfigured(config)) return "coalesce(workspace.storage_allowance_bytes, ?)";
  return (
    "coalesce(workspace.storage_allowance_bytes, CASE" +
    ` WHEN workspace.subscription_status IN (${quoted([...LIVE_STATUSES])}) AND NOT ${PERSONAL_ONLY_SQL} THEN ${PLAN_BYTES}` +
    // max() of a null (no limit) is null; a site default is never below 0, so max(?, 0) is the default itself.
    ` WHEN workspace.billing_trial = 0 OR ${WORKSPACE_IS_ADMIN_SQL} THEN max(?, CASE WHEN workspace.subscription_status IN (${quoted([...LIVE_STATUSES])}) THEN ${PERSONAL_BYTES} ELSE 0 END)` +
    ` WHEN workspace.subscription_status IN (${quoted([...LIVE_STATUSES])}) THEN ${PERSONAL_BYTES}` +
    ` WHEN workspace.subscription_status IN (${quoted([...LAPSED_STATUSES])}) THEN ${PLAN_BYTES_SQL}` +
    ` ELSE ${TRIAL_BYTES} END)`
  );
}

/** The billing columns of a workspace row, as BILLING_COLUMNS_SQL reads them. */
export type BillingRow = {
  id: string;
  created_at: number;
  trial: number;
  admin: number;
  own_allowance: number | null;
  customer: string | null;
  subscription: string | null;
  status: string | null;
  period_end: number | null;
  cancel_at: number | null;
  cancel_at_period_end: number;
  ended_at: number | null;
  checkout_session: string | null;
  checkout_created_at: number | null;
  checkout_expires_at: number | null;
  checked_at: number | null;
  check_ok: number | null;
  confirmed_until: number | null;
  /** The subscription's plan as last stored (PLAN_SQL: subscription_plan, 0.1.76, with its Personal mark, 0030): "monthly", "yearly", "personal", or null when not known. */
  plan: string | null;
  /** The plan of the pending checkout (stripe_checkout.plan, 0.1.76, "personal" by its mark, 0030), or null for one made before then (the monthly price). */
  checkout_plan: string | null;
  /** The two columns `plan` is read from, as stored (subscription_plan and its Personal mark): the store's guard compares these, never `plan`. */
  plan_column: string | null;
  plan_personal: number | null;
  /** The workspace's own trial end (trial_ends_at, migration 0044), or null for the usual TRIAL_MS from its creation. Absent: null. */
  trial_ends?: number | null;
};

/**
 * What a subscriber pays, as Stripe's last read-back said it (migration 0045), and the price the
 * Subscribe page showed for the pending checkout. Read apart from BILLING_COLUMNS_SQL (PAID_COLUMNS_SQL,
 * src/billing.ts paidRowOf), so every path that reads a workspace's billing row, an upload's
 * included, runs as before on a database migration 0045 has not reached: there every one is null.
 */
export type PaidRow = {
  price_id: string | null;
  product_id: string | null;
  amount: number | null;
  currency: string | null;
  interval: string | null;
  checkout_price_id: string | null;
};
/** The columns of PaidRow, over the row `workspace` in scope. They take no parameter. */
export const PAID_COLUMNS_SQL =
  "workspace.subscription_price_id AS price_id, workspace.subscription_product_id AS product_id, workspace.subscription_amount AS amount, " +
  "workspace.subscription_currency AS currency, workspace.subscription_interval AS interval, " +
  "(SELECT bc.price_id FROM stripe_checkout bc WHERE bc.id = workspace.checkout_session_id AND bc.workspace_id = workspace.id) AS checkout_price_id";
/** PaidRow on a database migration 0045 has not reached: nothing paid is known. */
export const NO_PAID: PaidRow = { price_id: null, product_id: null, amount: null, currency: null, interval: null, checkout_price_id: null };

/** The columns of BillingRow, over the row `workspace` in scope. They take no parameter. */
export const BILLING_COLUMNS_SQL =
  "workspace.id AS id, workspace.created_at AS created_at, workspace.billing_trial AS trial, " +
  `${WORKSPACE_IS_ADMIN_SQL} AS admin, workspace.storage_allowance_bytes AS own_allowance, ` +
  "workspace.stripe_customer_id AS customer, workspace.stripe_subscription_id AS subscription, workspace.subscription_status AS status, " +
  "workspace.subscription_period_end AS period_end, workspace.subscription_cancel_at AS cancel_at, " +
  "workspace.subscription_cancel_at_period_end AS cancel_at_period_end, workspace.subscription_ended_at AS ended_at, " +
  "workspace.checkout_session_id AS checkout_session, workspace.checkout_created_at AS checkout_created_at, " +
  "(SELECT bc.expires_at FROM stripe_checkout bc WHERE bc.id = workspace.checkout_session_id AND bc.workspace_id = workspace.id) AS checkout_expires_at, " +
  "workspace.billing_checked_at AS checked_at, workspace.billing_check_ok AS check_ok, workspace.billing_confirmed_until AS confirmed_until, " +
  `${PLAN_SQL} AS plan, ` +
  "(SELECT CASE WHEN bc.plan_personal = 1 THEN 'personal' ELSE bc.plan END FROM stripe_checkout bc WHERE bc.id = workspace.checkout_session_id AND bc.workspace_id = workspace.id) AS checkout_plan, " +
  "workspace.subscription_plan AS plan_column, workspace.subscription_plan_personal AS plan_personal";

/**
 * BILLING_COLUMNS_SQL for this site: with billing on, also the workspace's own trial end (migration
 * 0044), which an address that had a trial before gets when it signs up or accepts an invite again;
 * read whatever SIGNUP says, so switching sign-up off never gives such a workspace a trial back.
 * `withEnd` false (a database before 0044, trialEndToo): exactly BILLING_COLUMNS_SQL, the text of before.
 */
export function billingColumnsSql(config: { billing?: BillingSettings | null }, withEnd = true): string {
  return billingConfigured(config) && withEnd ? `${BILLING_COLUMNS_SQL}, workspace.trial_ends_at AS trial_ends` : BILLING_COLUMNS_SQL;
}

/**
 * True for the error of a database open sign-up's migration (0044) has not reached yet: the
 * workspace's trial end, or one of its two tables, is missing, in the words each target uses
 * (`no such column: workspace.trial_ends_at`, `no such table: trial_used`; with D1's own prefix and
 * suffix on Workers).
 */
export function isBeforeOpenSignup(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/(?:^|: )no such (?:column: (?:[a-z_]+\.)?trial_ends_at|table: (?:main\.)?(?:trial_used|signup_code))(?:$|:| at offset )/.test(e.message)) return true;
  }
  return false;
}

/** Runs `run` with the trial end (withEnd true), and on a database before 0044 once more without it. */
export async function trialEndToo<T>(run: (withEnd: boolean) => Promise<T>): Promise<T> {
  try {
    return await run(true);
  } catch (err) {
    if (!isBeforeOpenSignup(err)) throw err;
    return run(false);
  }
}

export type Standing =
  | { kind: "exempt" }
  | { kind: "trial"; endsAt: number }
  | { kind: "trial_over"; endedAt: number }
  | { kind: "subscribed"; pastDue: boolean; periodEnd: number | null; endsAt: number | null; stale: boolean }
  | { kind: "ended"; endedAt: number };

export function isLive(status: string | null): boolean {
  return status !== null && (LIVE_STATUSES as readonly string[]).includes(status);
}

export function isEnded(status: string | null): boolean {
  return status !== null && (ENDED_STATUSES as readonly string[]).includes(status);
}

/** True for an ended subscription that once went live (LAPSED_STATUSES). */
export function isLapsed(status: string | null): boolean {
  return status !== null && (LAPSED_STATUSES as readonly string[]).includes(status);
}

/** True for a status Stripe never leaves (FINAL_STATUSES): no cancel is needed. */
export function isFinal(status: string | null): boolean {
  return status !== null && (FINAL_STATUSES as readonly string[]).includes(status);
}

/** Where a workspace stands at `now` (see the top of this file). */
export function standingOf(row: BillingRow, now: number): Standing {
  if (isLive(row.status)) {
    const endsAt = row.cancel_at !== null ? row.cancel_at : row.cancel_at_period_end === 1 ? row.period_end : null;
    const stale = row.period_end !== null && row.period_end < now - STALE_MS && !(row.confirmed_until !== null && row.confirmed_until > now);
    return { kind: "subscribed", pastDue: row.status === "past_due", periodEnd: row.period_end, endsAt, stale };
  }
  if (row.trial === 0 || row.admin === 1) return { kind: "exempt" };
  // An allowance an admin set by hand is room given without a payment, for a workspace that
  // never had a subscription; once one existed, its end is read-only whatever the allowance.
  if (row.own_allowance !== null && row.subscription === null) return { kind: "exempt" };
  if (isLapsed(row.status)) return { kind: "ended", endedAt: row.ended_at ?? row.cancel_at ?? row.period_end ?? now };
  const endsAt = trialEndOf(row);
  return now < endsAt ? { kind: "trial", endsAt } : { kind: "trial_over", endedAt: endsAt };
}

/** True where upload, publish and share are refused: an ended subscription, a trial that is over, or a live status not confirmed for too long. */
export function isReadOnly(s: Standing): boolean {
  return s.kind === "ended" || s.kind === "trial_over" || (s.kind === "subscribed" && s.stale);
}
