// The plans' prices as Stripe gives them, found by their lookup keys (src/billing-rules.ts,
// LOOKUP_KEYS) and kept in memory for a short time.
//
// - One call asks for every key the site needs: GET /v1/prices?lookup_keys[]=...&active=true. A
//   plan whose price a setting names (STRIPE_PRICE_ID, STRIPE_PRICE_ID_YEARLY,
//   STRIPE_PRICE_ID_PERSONAL) is left out of it: that price is the plan's, and no lookup is made
//   for it. Its amount is read by its id (GET /v1/prices/<id>), kept the same way: the pages state
//   it, and a checkout sells exactly the plans the pages offer.
// - The answer is kept for PRICE_CACHE_MS, in memory only (the Node process, or the Worker's
//   isolate), then read again on the next request that needs it. A read that got no definite
//   answer is kept PRICE_RETRY_MS only, so an outage costs one call per that time and no more. A
//   checkout whose price Stripe refuses reads again at once (fresh), so a price archived with its
//   key moved to a new one is picked up by the next try, with no restart.
// - Nothing here runs at the start: the start never asks Stripe, so it can neither wait for nor
//   fail on it. Whether a price exists is known once a page or a checkout has asked; until then the
//   admin's summary says not_checked.
// - A plan whose key has no active price, or whose price the pages cannot state (not recurring,
//   not one period at a time, not the plan's period, no single amount), is not sold, with one
//   fixed line in the log for each problem a read finds. Without the monthly Essentials price
//   nothing is sold.
//
// Nothing of Stripe's answer is logged: the lines are fixed text naming a setting or a lookup key,
// never an id or an amount. The key is never logged or put in an error.
import { LOOKUP_KEYS, PLANS, PLAN_INTERVAL, PRICE_SETTING_OF, overrideOf, plansChargeable, type BillingSettings, type KnownPrice, type Plan, type PriceList } from "./billing-rules.ts";
import type { Deps } from "./ports.ts";
import type { StripeForm } from "./stripe.ts";

/** How long an answer of Stripe about the prices is kept before it is read again: 10 minutes. */
export const PRICE_CACHE_MS = 10 * 60 * 1000;
/** How long a read that got no definite answer is kept before Stripe is asked again: 30 seconds. */
export const PRICE_RETRY_MS = 30 * 1000;

/** The line for a site whose monthly Essentials price Stripe does not have: nothing is sold. Fixed text. */
// UNAPPROVED wording (the log lines of this file)
export const PRICE_MONTHLY_NOT_FOUND = `billing: Stripe has no active price with the lookup key ${LOOKUP_KEYS.monthly} that STRIPE_API_KEY can see, so nothing is sold. Give the monthly Essentials price that lookup key in Stripe (in the same mode as the key), or set STRIPE_PRICE_ID.`;
/** The lines for a price a setting names that Stripe does not have. Fixed text: the setting, never a value. */
export const PRICE_MISSING = "billing: Stripe has no price STRIPE_PRICE_ID names that STRIPE_API_KEY can see, so nothing is sold. Use the id of a price of the same Stripe account, in the same mode as the key, or remove it to use the price with the lookup key mythicshot_essentials_monthly.";
export const PRICE_YEARLY_MISSING = "billing: Stripe has no price STRIPE_PRICE_ID_YEARLY names that STRIPE_API_KEY can see, so the yearly price is not sold. Use the id of a price of the same Stripe account, in the same mode as the key, or remove it to use the price with the lookup key mythicshot_essentials_yearly.";
export const PRICE_PERSONAL_MISSING = "billing: Stripe has no price STRIPE_PRICE_ID_PERSONAL names that STRIPE_API_KEY can see, so the Personal plan is not sold. Use the id of a price of the same Stripe account, in the same mode as the key, or remove it to use the price with the lookup key mythicshot_personal_yearly.";
const MISSING_LINE: Record<Plan, string> = { monthly: PRICE_MISSING, yearly: PRICE_YEARLY_MISSING, personal: PRICE_PERSONAL_MISSING };

/** The line for a plan's price that the pages cannot state, so that plan is not sold. Fixed text: the setting or the lookup key, never a value. */
export function priceUnusable(plan: Plan, named: boolean): string {
  const which = named ? `the price ${PRICE_SETTING_OF[plan]} names` : `the price with the lookup key ${LOOKUP_KEYS[plan]}`;
  const what = plan === "monthly" ? "nothing is sold" : plan === "yearly" ? "the yearly price is not sold" : "the Personal plan is not sold";
  return `billing: ${which} is not one the pages can state, so ${what}. Use an active recurring price of one amount per unit, billed one ${PLAN_INTERVAL[plan]} at a time.`;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const PRICE_ID = /^price_[A-Za-z0-9_]{1,250}$/;

/**
 * A price object of Stripe as the price of `plan`, when the pages can state it: active, recurring,
 * licensed per unit, one period at a time of the plan's period, one whole amount, a currency.
 * "unusable" for a price object that is not; null for anything that is not a price object.
 */
function priceOf(b: unknown, plan: Plan): KnownPrice | "unusable" | null {
  if (!isObj(b) || typeof b.id !== "string" || !PRICE_ID.test(b.id)) return null;
  const r = isObj(b.recurring) ? b.recurring : null;
  const usable =
    b.active === true &&
    b.type === "recurring" &&
    r !== null &&
    r.interval === PLAN_INTERVAL[plan] &&
    (r.interval_count === undefined || r.interval_count === 1) &&
    (r.usage_type === undefined || r.usage_type === "licensed") &&
    (b.billing_scheme === undefined || b.billing_scheme === "per_unit") &&
    typeof b.unit_amount === "number" &&
    Number.isSafeInteger(b.unit_amount) &&
    b.unit_amount >= 0 &&
    typeof b.currency === "string" &&
    /^[a-z]{3}$/.test(b.currency);
  if (!usable) return "unusable";
  return { id: b.id, amount: b.unit_amount as number, currency: b.currency as string, interval: PLAN_INTERVAL[plan] };
}

/** One kept answer: when it was read, until when it stands, and what it said. */
type Kept<T> = { at: number; until: number; value: T };

/** What the one lookup call found: each plan's price, or "failed" when there was no definite answer. */
type Looked = Partial<Record<Plan, KnownPrice>> | "failed";
/** What a read of one named price found. */
type Read = KnownPrice | "missing" | "unusable" | "failed";

const lookups = new Map<string, Kept<Looked>>();
const reads = new Map<string, Kept<Read>>();
const pending = new Map<string, Promise<unknown>>();
/** The last list each set of settings gave (for the admin's summary), and the last one with a lookup that answered (for a plan's identity). */
const lastLists = new Map<string, PriceList>();
const lastGood = new Map<string, PriceList>();

/** The settings as a key of the memory: the API key (a site with another key is another account) and the names. */
const settingsKey = (b: BillingSettings) => `${b.apiKey}\u0000${b.priceId ?? ""}\u0000${b.priceIdYearly ?? ""}\u0000${b.priceIdPersonal ?? ""}`;

/** Forgets every answer kept: for the tests, which run many sites in one process. */
export function clearPriceCache(): void {
  lookups.clear();
  reads.clear();
  pending.clear();
  lastLists.clear();
  lastGood.clear();
}

/** The form of the one lookup call for these plans. */
export function lookupForm(plans: readonly Plan[]): StripeForm {
  return [...plans.map((p) => ["lookup_keys[]", LOOKUP_KEYS[p]] as const), ["active", "true"], ["limit", "10"]];
}

/** Runs `make` once at a time per key: requests that come while it runs share its answer. */
async function once<T>(key: string, make: () => Promise<T>): Promise<T> {
  const running = pending.get(key) as Promise<T> | undefined;
  if (running !== undefined) return running;
  const p = make().finally(() => pending.delete(key));
  pending.set(key, p);
  return p;
}

async function lookUp(deps: Deps, plans: Plan[], fresh: boolean): Promise<Looked> {
  const billing = deps.config.billing!;
  const key = `${billing.apiKey}\u0000${plans.join(",")}`;
  const now = deps.now();
  const kept = lookups.get(key);
  if (!fresh && kept !== undefined && now < kept.until && now >= kept.at) return kept.value;
  return once(`lookup\u0000${key}`, async () => {
    let value: Looked = "failed";
    const stripe = deps.stripe;
    if (stripe !== undefined) {
      try {
        const a = await stripe.call("GET", "/v1/prices", lookupForm(plans));
        if (a.status === 200 && isObj(a.body) && Array.isArray(a.body.data)) {
          const found: Partial<Record<Plan, KnownPrice>> = {};
          for (const plan of plans) {
            const item = a.body.data.find((p) => isObj(p) && p.lookup_key === LOOKUP_KEYS[plan]);
            if (item === undefined) {
              if (plan === "monthly") console.error(PRICE_MONTHLY_NOT_FOUND);
              continue;
            }
            const price = priceOf(item, plan);
            if (price === null || price === "unusable") console.error(priceUnusable(plan, false));
            else found[plan] = price;
          }
          value = found;
        }
      } catch {
        // No answer: kept a short time only.
      }
    }
    const at = deps.now();
    lookups.set(key, { at, until: at + (value === "failed" ? PRICE_RETRY_MS : PRICE_CACHE_MS), value });
    return value;
  });
}

async function readNamed(deps: Deps, plan: Plan, id: string, fresh: boolean): Promise<Read> {
  const billing = deps.config.billing!;
  const key = `${billing.apiKey}\u0000${plan}\u0000${id}`;
  const now = deps.now();
  const kept = reads.get(key);
  if (!fresh && kept !== undefined && now < kept.until && now >= kept.at) return kept.value;
  return once(`read\u0000${key}`, async () => {
    let value: Read = "failed";
    const stripe = deps.stripe;
    if (stripe !== undefined && PRICE_ID.test(id)) {
      try {
        const a = await stripe.call("GET", `/v1/prices/${id}`);
        if (a.status === 200 && isObj(a.body) && a.body.id === id) {
          const price = priceOf(a.body, plan);
          value = price === null || price === "unusable" ? "unusable" : price;
        } else if (a.status === 404 && isObj(a.body) && isObj(a.body.error) && a.body.error.code === "resource_missing") {
          value = "missing";
        }
      } catch {
        // No answer: kept a short time only.
      }
      if (value === "missing") console.error(MISSING_LINE[plan]);
      if (value === "unusable") console.error(priceUnusable(plan, true));
    }
    const at = deps.now();
    reads.set(key, { at, until: at + (value === "failed" ? PRICE_RETRY_MS : PRICE_CACHE_MS), value });
    return value;
  });
}

/**
 * The plans' prices now (see the top of this file). A price a setting names is read by its id for
 * its amount; with `amounts` false it is its id alone and nothing is asked for it. `fresh`: every answer kept is passed over and Stripe asked
 * again (a checkout whose price Stripe refused). Never throws; with billing off, nothing is known.
 */
export async function pricesOf(deps: Deps, opts: { amounts?: boolean; fresh?: boolean } = {}): Promise<PriceList> {
  const billing = deps.config.billing;
  if (billing === undefined || billing === null) return { state: "unknown", prices: {} };
  const amounts = opts.amounts !== false;
  const fresh = opts.fresh === true;
  const prices: Partial<Record<Plan, KnownPrice>> = {};
  let known = true;
  const looked = PLANS.filter((p) => overrideOf(billing, p) === undefined);
  const [found, ...named] = await Promise.all([
    looked.length > 0 ? lookUp(deps, looked, fresh) : Promise.resolve<Looked>({}),
    ...PLANS.map(async (plan): Promise<[Plan, Read] | null> => {
      const id = overrideOf(billing, plan);
      if (id === undefined) return null;
      if (!amounts) return [plan, { id, amount: null, currency: null, interval: null }];
      return [plan, await readNamed(deps, plan, id, fresh)];
    }),
  ]);
  if (found === "failed") known = false;
  else Object.assign(prices, found);
  for (const n of named) {
    if (n === null) continue;
    const [plan, read] = n;
    const id = overrideOf(billing, plan)!;
    if (read === "missing" || read === "unusable") continue;
    // A named price whose amount could not be read is still the plan's price: a checkout may charge it, the pages cannot state it.
    if (read === "failed") {
      known = false;
      prices[plan] = { id, amount: null, currency: null, interval: null };
    } else {
      prices[plan] = read;
    }
  }
  const list: PriceList = { state: known ? "known" : "unknown", prices };
  const k = settingsKey(billing);
  lastLists.set(k, list);
  if (found !== "failed") lastGood.set(k, list);
  return list;
}

/**
 * The prices this site knew last, without asking Stripe: the settings' own, and the last answer of
 * the lookup that answered (whatever its age), or the settings' own alone before any. For what must
 * not wait on Stripe: a plan's identity in a notice, the digest's totals, the storage mail's line.
 */
export function lastKnownPrices(billing: BillingSettings): PriceList {
  const good = lastGood.get(settingsKey(billing));
  const prices: Partial<Record<Plan, KnownPrice>> = { ...(good?.prices ?? {}) };
  for (const plan of PLANS) {
    const id = overrideOf(billing, plan);
    if (id !== undefined && prices[plan]?.id !== id) prices[plan] = { id, amount: null, currency: null, interval: null };
  }
  return { state: good === undefined ? "unknown" : "known", prices };
}

/**
 * The plans the site sells as far as it knows without asking Stripe (the last read, or before any
 * the settings' own), in the Subscribe page's order, the monthly one always: for the digest's totals, the storage mail's line
 * and whether the state answer names a monthly subscription's period.
 */
export function plansKnown(billing: BillingSettings): Plan[] {
  const sold = plansChargeable(lastLists.get(settingsKey(billing)) ?? lastKnownPrices(billing));
  return sold.length === 0 ? ["monthly"] : sold;
}

/**
 * The admin summary's `billing_price` (src/admin-api.ts): "not_checked" before any read of the
 * prices since the start; "could_not_check" when the last read got no definite answer for a price
 * it needed (Stripe did not answer, or the key may not read prices); else "ok" when it found the
 * monthly price and "missing" when Stripe has none (nothing is sold). The log holds the fixed line of each problem.
 */
export function priceSummaryOf(config: { billing?: BillingSettings | null }): "ok" | "could_not_check" | "not_checked" | "missing" {
  if (config.billing === undefined || config.billing === null) return "not_checked";
  const last = lastLists.get(settingsKey(config.billing));
  if (last === undefined) return "not_checked";
  if (last.state === "unknown") return "could_not_check";
  return last.prices.monthly !== undefined ? "ok" : "missing";
}
