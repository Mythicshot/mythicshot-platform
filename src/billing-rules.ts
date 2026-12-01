// The rules of billing (0.1.57, Plan 2l items 1, 2, 3 and 9): the four settings that switch it
// on, the plan's and the trial's allowances, and where a workspace stands. Pure: it imports
// nothing, so src/usage.ts (which every upload loads) and the settings of both targets can use
// it whatever the order the modules load in. The routes are in src/billing.ts.
//
// Billing exists only when all four settings are present: STRIPE_API_KEY, STRIPE_WEBHOOK_SECRET,
// STRIPE_PRICE_ID and STRIPE_PUBLISHABLE_KEY. With any of them missing `config.billing` is
// absent, and nothing in this file changes anything: the allowance is the one of the version
// before it, byte for byte, no route of src/billing.ts is registered, and no workspace is ever
// read-only.
//
// Beside the four, STRIPE_PRICE_ID_YEARLY (0.1.76) is optional: with it the plan is sold at a yearly
// price too (yearlyOffered), without it at the monthly price only, as before. Without it two things
// still differ from the version before, neither of them shown: the shared stylesheet holds the
// choice's .plan-* rules, and an existing subscription's record takes subscription_plan 'monthly'
// at its next notice from Stripe.
//
// Beside them, STRIPE_PRICE_ID_PERSONAL is optional too: with it a second plan, Mythicshot
// Personal, is sold at a yearly price of its own (personalOffered), with an allowance of
// PERSONAL_BYTES in place of PLAN_BYTES; without it no Personal plan is sold and nothing shown or
// charged changes. A subscription stored as Personal while the setting was there keeps its plan,
// its name and its allowance once the setting is removed, as a yearly one keeps its title. Its
// mark is a column of its own (subscription_plan_personal, migration 0030), read with
// subscription_plan as one plan (BILLING_COLUMNS_SQL, PLAN_SQL).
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
/** The Personal plan's name, price and allowance, as the approved design states them: sold only with STRIPE_PRICE_ID_PERSONAL. */
export const PERSONAL_PLAN_NAME = "Mythicshot Personal";
export const PERSONAL_PRICE_WORDS = "$36 a year";
/** 1 GiB: the allowance of a workspace subscribed to the Personal plan, so "1 GB" on the dashboard is never less. */
export const PERSONAL_BYTES = 1_073_741_824;
/** The plan's two prices as the approved screens write them: monthly (always sold), and yearly (only with STRIPE_PRICE_ID_YEARLY). */
export const MONTHLY_PRICE_WORDS = "$7 a month";
export const YEARLY_PRICE_WORDS = "$70 a year";
/**
 * What each price must be at Stripe for the words above to be true (0.1.76): the start-up check
 * (checkPrice, src/billing.ts) asks for each configured price, and one Stripe definitely says is
 * otherwise is sold no more (checkoutsRefused, yearlyRefused), with a line in the log; the site
 * keeps running. The words are constants of the product, the same on every install, so the
 * prices are too.
 */
export const PRICE_EXPECTED = {
  monthly: { interval: "month", intervalCount: 1, unitAmount: 700, currency: "usd", usageType: "licensed", billingScheme: "per_unit" },
  yearly: { interval: "year", intervalCount: 1, unitAmount: 7000, currency: "usd", usageType: "licensed", billingScheme: "per_unit" },
  personal: { interval: "year", intervalCount: 1, unitAmount: 3600, currency: "usd", usageType: "licensed", billingScheme: "per_unit" },
} as const;
/** Both prices in one phrase (approved by the owner), where a sentence names the price and both are sold. */
export const BOTH_PRICES_WORDS = `${MONTHLY_PRICE_WORDS} or ${YEARLY_PRICE_WORDS}`;

/**
 * Every plan on sale in one phrase, where a sentence names the prices and the Personal plan is
 * sold: each plan by its name, its price or prices and its allowance. `yearly`: the yearly price is
 * sold too.
 */
export function personalOfferWords(yearly: boolean): string {
  // UNAPPROVED wording
  return `${PERSONAL_PLAN_NAME} for ${PERSONAL_PRICE_WORDS} (1 GB) or ${PLAN_NAME} for ${yearly ? BOTH_PRICES_WORDS : MONTHLY_PRICE_WORDS} (5 GB)`;
}

/**
 * Which of the site's prices a subscription is on (0.1.76): "monthly" (STRIPE_PRICE_ID),
 * "yearly" (STRIPE_PRICE_ID_YEARLY) or "personal" (STRIPE_PRICE_ID_PERSONAL, the Personal plan).
 * Stored on the workspace as Stripe's read-back says it (subscription_plan, migration 0027, and
 * for "personal" subscription_plan_personal, migration 0030); a subscription stored before then,
 * or of a price the settings do not name, has none and reads as the monthly plan it was.
 */
export type Plan = "monthly" | "yearly" | "personal";
export const PLANS = ["monthly", "yearly", "personal"] as const;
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
 * The four settings, as checked at the start. The key and the signing secret are never logged,
 * answered or put in an error; the publishable key is public by design (Stripe's page in the
 * browser needs it) and is handed to the Subscribe page by the checkout route.
 */
export type BillingSettings = {
  apiKey: string;
  webhookSecret: string;
  priceId: string;
  publishableKey: string;
  /**
   * The yearly price (0.1.76), from the optional STRIPE_PRICE_ID_YEARLY. Absent (the key is
   * not there at all): the site sells the monthly price only, as before (the README lists what still differs).
   */
  priceIdYearly?: string;
  /**
   * The Personal plan's price, from the optional STRIPE_PRICE_ID_PERSONAL. Absent (the key is not
   * there at all): no Personal plan is sold, and the settings are those of before.
   */
  priceIdPersonal?: string;
  /**
   * Set by the entries only, after the start-up price check (0.1.76), never by a setting:
   * `checkoutsRefused` when Stripe definitely says the monthly price is not the one the pages
   * state (no new checkout is made; everything else works), `yearlyRefused` when it says so of the
   * yearly price, or that there is none (the site sells the monthly price only, as without the
   * setting; a subscription already on the yearly price keeps its plan). Absent: as configured.
   */
  checkoutsRefused?: true;
  yearlyRefused?: true;
  /** Set by the entries only, as yearlyRefused is: Stripe says the Personal price is not the one the pages state, or that there is none. No Personal plan is sold. */
  personalRefused?: true;
};

/** The names of the four settings, in the order they are checked. */
export const BILLING_SETTINGS = ["STRIPE_API_KEY", "STRIPE_WEBHOOK_SECRET", "STRIPE_PRICE_ID", "STRIPE_PUBLISHABLE_KEY"] as const;
/** The optional fifth setting (0.1.76): the yearly price, beside the four. */
export const YEARLY_PRICE_SETTING = "STRIPE_PRICE_ID_YEARLY";
/** The optional sixth setting: the Personal plan's price, beside the four. */
export const PERSONAL_PRICE_SETTING = "STRIPE_PRICE_ID_PERSONAL";
/** The shape of a price id as the settings take it. */
const PRICE_ID = /^price_[A-Za-z0-9_]{1,250}$/;

const SHAPES: Record<(typeof BILLING_SETTINGS)[number], { test: (v: string) => boolean; says: string }> = {
  STRIPE_API_KEY: { test: (v) => v.startsWith("rk_") || v.startsWith("sk_"), says: "a Stripe key, which starts with rk_ (a restricted key) or sk_" },
  STRIPE_WEBHOOK_SECRET: { test: (v) => v.startsWith("whsec_"), says: "the listener's signing secret, which starts with whsec_" },
  STRIPE_PRICE_ID: { test: (v) => v.startsWith("price_"), says: "the id of a Stripe price, which starts with price_" },
  STRIPE_PUBLISHABLE_KEY: { test: (v) => v.startsWith("pk_"), says: "a Stripe publishable key, which starts with pk_" },
};

/**
 * The billing settings from the four raw values. Each is trimmed. A value that is unset,
 * empty or only spaces is missing. With all four missing billing is off (`billing` null) and
 * nothing else is said; with some but not all, it is a problem naming the missing ones. The two
 * keys must be of one mode, both test or both live. A value that is present but not of its shape (or not text at all) is a
 * problem: one fixed line that names the setting and never repeats its value, for the entry to
 * refuse to start with. Nothing about a key is checked but its prefix.
 */
export function billingFromSettings(raw: Partial<Record<(typeof BILLING_SETTINGS)[number] | typeof YEARLY_PRICE_SETTING | typeof PERSONAL_PRICE_SETTING, unknown>>): { ok: true; billing: BillingSettings | null } | { ok: false; problem: string } {
  const values: Partial<Record<(typeof BILLING_SETTINGS)[number], string>> = {};
  for (const name of BILLING_SETTINGS) {
    const v = raw[name];
    if (v === undefined || v === null) continue;
    if (typeof v !== "string") return { ok: false, problem: `billing: ${name} is not ${SHAPES[name].says}. Fix it, or remove all four Stripe settings to run without billing.` };
    const text = v.trim();
    if (text === "") continue;
    if (!SHAPES[name].test(text)) return { ok: false, problem: `billing: ${name} is not ${SHAPES[name].says}. Fix it, or remove all four Stripe settings to run without billing.` };
    values[name] = text;
  }
  const { STRIPE_API_KEY: apiKey, STRIPE_WEBHOOK_SECRET: webhookSecret, STRIPE_PRICE_ID: priceId, STRIPE_PUBLISHABLE_KEY: publishableKey } = values;
  const missing = BILLING_SETTINGS.filter((name) => values[name] === undefined);
  // The optional yearly price (0.1.76): unset, empty or only spaces is not there at all.
  const yearly = yearlyFrom(raw[YEARLY_PRICE_SETTING]);
  if (yearly !== null && !yearly.ok) return yearly;
  // The optional Personal price, the same way.
  const personal = personalFrom(raw[PERSONAL_PRICE_SETTING]);
  if (personal !== null && !personal.ok) return personal;
  // None at all: billing is off, exactly as before billing existed. A yearly or Personal price alone is not billing.
  if (missing.length === BILLING_SETTINGS.length && yearly === null && personal === null) return { ok: true, billing: null };
  if (apiKey === undefined || webhookSecret === undefined || priceId === undefined || publishableKey === undefined) {
    return { ok: false, problem: `billing: ${missing.join(", ")} ${missing.length === 1 ? "is" : "are"} missing. Set all four Stripe settings to switch billing on, or none of them to leave it off.` };
  }
  const apiMode = keyMode(apiKey);
  if (apiMode === null || apiMode !== keyMode(publishableKey)) {
    return { ok: false, problem: "billing: STRIPE_API_KEY and STRIPE_PUBLISHABLE_KEY must both be test keys (rk_test_ or sk_test_ with pk_test_) or both live keys (rk_live_ or sk_live_ with pk_live_)." };
  }
  if (yearly !== null && yearly.price === priceId) return { ok: false, problem: `billing: ${YEARLY_PRICE_SETTING} names the same price as STRIPE_PRICE_ID. Set it to the id of the yearly price, or remove it to sell the monthly price only.` };
  // UNAPPROVED wording (the two lines below, parallel to the yearly price's)
  if (personal !== null && personal.price === priceId) return { ok: false, problem: `billing: ${PERSONAL_PRICE_SETTING} names the same price as STRIPE_PRICE_ID. Set it to the id of the Personal price, or remove it to sell no Personal plan.` };
  if (personal !== null && yearly !== null && personal.price === yearly.price) return { ok: false, problem: `billing: ${PERSONAL_PRICE_SETTING} names the same price as ${YEARLY_PRICE_SETTING}. Set it to the id of the Personal price, or remove it to sell no Personal plan.` };
  const settings: BillingSettings = yearly === null ? { apiKey, webhookSecret, priceId, publishableKey } : { apiKey, webhookSecret, priceId, publishableKey, priceIdYearly: yearly.price };
  return { ok: true, billing: personal === null ? settings : { ...settings, priceIdPersonal: personal.price } };
}

/**
 * The optional yearly price from its raw value: null when unset, empty or only spaces; the price
 * when it is of a price id's shape; else the one fixed line that names the setting and never the value.
 */
function yearlyFrom(v: unknown): { ok: true; price: string } | { ok: false; problem: string } | null {
  if (v === undefined || v === null) return null;
  const problem = { ok: false as const, problem: `billing: ${YEARLY_PRICE_SETTING} is not the id of a Stripe price, which starts with price_. Fix it, or remove it to sell the monthly price only.` };
  if (typeof v !== "string") return problem;
  const text = v.trim();
  if (text === "") return null;
  return PRICE_ID.test(text) ? { ok: true, price: text } : problem;
}

/** The optional Personal price from its raw value, as yearlyFrom reads the yearly one. */
function personalFrom(v: unknown): { ok: true; price: string } | { ok: false; problem: string } | null {
  if (v === undefined || v === null) return null;
  // UNAPPROVED wording
  const problem = { ok: false as const, problem: `billing: ${PERSONAL_PRICE_SETTING} is not the id of a Stripe price, which starts with price_. Fix it, or remove it to sell no Personal plan.` };
  if (typeof v !== "string") return problem;
  const text = v.trim();
  if (text === "") return null;
  return PRICE_ID.test(text) ? { ok: true, price: text } : problem;
}

/** True when the site sells the yearly price beside the monthly one (STRIPE_PRICE_ID_YEARLY set). */
export function yearlyOffered(config: { billing?: BillingSettings | null }): boolean {
  return config.billing !== undefined && config.billing !== null && typeof config.billing.priceIdYearly === "string" && config.billing.yearlyRefused !== true;
}

/** True when the site sells the Personal plan (STRIPE_PRICE_ID_PERSONAL set, and its price not refused at the start). */
export function personalOffered(config: { billing?: BillingSettings | null }): boolean {
  return config.billing !== undefined && config.billing !== null && typeof config.billing.priceIdPersonal === "string" && config.billing.personalRefused !== true;
}

/** The plans on sale, in the order the Subscribe page offers them: Personal, yearly, monthly; the monthly one always. */
export function plansOffered(config: { billing?: BillingSettings | null }): Plan[] {
  return [...(personalOffered(config) ? (["personal"] as const) : []), ...(yearlyOffered(config) ? (["yearly"] as const) : []), "monthly"];
}

/** The price id the site charges for a plan: the yearly or Personal one only where the site sells it, else the monthly one. */
export function priceOfPlan(billing: BillingSettings, plan: Plan): string {
  if (plan === "personal" && personalOffered({ billing })) return billing.priceIdPersonal!;
  return plan === "yearly" && yearlyOffered({ billing }) ? billing.priceIdYearly! : billing.priceId;
}

/** The plan a configured price id is the price of, or null for a price the settings do not name. */
export function planOfPrice(billing: BillingSettings, price: string): Plan | null {
  if (price === billing.priceId) return "monthly";
  if (typeof billing.priceIdYearly === "string" && price === billing.priceIdYearly) return "yearly";
  if (typeof billing.priceIdPersonal === "string" && price === billing.priceIdPersonal) return "personal";
  return null;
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
