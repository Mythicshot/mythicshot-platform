// The plans' prices as Stripe gives them, found by their lookup keys (src/billing-rules.ts,
// LOOKUP_KEYS) and kept in memory for a short time.
//
// - The plans read are plansWanted: those STRIPE_PLANS lists; without it every plan on a site that
//   names no price, and exactly the named ones on a site that names any.
// - One call asks for every key the site needs: GET /v1/prices?lookup_keys[]=...&active=true, with
//   each price's other currencies expanded. A plan whose price a setting names (STRIPE_PRICE_ID,
//   STRIPE_PRICE_ID_YEARLY, STRIPE_PRICE_ID_PERSONAL) is left out of it: that price is the plan's,
//   and no lookup is made for it. Its amount is read by its id (GET /v1/prices/<id>), kept the same
//   way: the pages state it, and a checkout sells exactly the plans the pages offer.
// - The answer is kept for PRICE_CACHE_MS, in memory only (the Node process, or the Worker's
//   isolate), then read again on the next request that needs it. A read that got no definite
//   answer is kept PRICE_RETRY_MS only, so an outage costs one call (and one line in the log) per
//   that time and no more. A checkout whose price Stripe refuses reads again at once (fresh).
// - Only settled answers are shared between requests, never a read in progress: on the Worker a
//   request cannot wait on another's I/O, and a read that hangs must not hold the next request.
//   One read per instance at a time: while one is under way (a "reading since" mark, at most
//   PRICE_READ_MS old), another request answers from what is kept, however old, or without the
//   prices, and neither asks Stripe nor writes a line. Each read gives up after PRICE_READ_MS. An
//   answer never replaces one read after it started.
// - Nothing here runs at the start: the start never asks Stripe, so it can neither wait for nor
//   fail on it.
// - A plan whose key has no active price, or whose price the pages cannot state (not recurring,
//   not one period at a time, not the plan's period, not one amount above zero, a quantity
//   transform, prices in other currencies), is not sold, with one fixed line in the log for each
//   problem a read finds. Without the monthly Essentials price nothing is sold.
//
// Nothing of Stripe's answer is logged: the lines are fixed text naming a setting or a lookup key,
// never an id or an amount. The key is never logged or put in an error.
import { LOOKUP_KEYS, PLANS, PLAN_INTERVAL, PRICE_SETTING_OF, overrideOf, plansChargeable, plansWanted, type BillingSettings, type KnownPrice, type Plan, type PriceList } from "./billing-rules.ts";
import { deferOf, type Deps } from "./ports.ts";
import type { StripeForm } from "./stripe.ts";

/** How long an answer of Stripe about the prices is kept before it is read again: 10 minutes. */
export const PRICE_CACHE_MS = 10 * 60 * 1000;
/** How long a read that got no definite answer is kept before Stripe is asked again: 30 seconds. */
export const PRICE_RETRY_MS = 30 * 1000;
/** How long one read of the prices may take before it counts as no answer: 3 seconds. */
export const PRICE_READ_MS = 3000;

// UNAPPROVED wording (the log lines of this file)
/** The line for a site whose monthly Essentials price Stripe does not have: nothing is sold. Fixed text. */
export const PRICE_MONTHLY_NOT_FOUND = `billing: Stripe has no active price with the lookup key ${LOOKUP_KEYS.monthly} that STRIPE_API_KEY can see, so nothing is sold. Give the monthly Essentials price that lookup key in Stripe (in the same mode as the key), or set STRIPE_PRICE_ID.`;
/** The lines for a price a setting names that Stripe does not have. Fixed text: the setting, never a value. */
export const PRICE_MISSING = "billing: Stripe has no price STRIPE_PRICE_ID names that STRIPE_API_KEY can see, so nothing is sold. Use the id of a price of the same Stripe account, in the same mode as the key, or remove it to use the price with the lookup key mythicshot_essentials_monthly.";
export const PRICE_YEARLY_MISSING = "billing: Stripe has no price STRIPE_PRICE_ID_YEARLY names that STRIPE_API_KEY can see, so the yearly price is not sold. Use the id of a price of the same Stripe account, in the same mode as the key, or remove it to use the price with the lookup key mythicshot_essentials_yearly.";
export const PRICE_PERSONAL_MISSING = "billing: Stripe has no price STRIPE_PRICE_ID_PERSONAL names that STRIPE_API_KEY can see, so the Personal plan is not sold. Use the id of a price of the same Stripe account, in the same mode as the key, or remove it to use the price with the lookup key mythicshot_personal_yearly.";
const MISSING_LINE: Record<Plan, string> = { monthly: PRICE_MISSING, yearly: PRICE_YEARLY_MISSING, personal: PRICE_PERSONAL_MISSING };
/** The line for a read Stripe refused for the key's permissions (401 or 403). Fixed text. */
export const PRICE_READ_FORBIDDEN = "billing: STRIPE_API_KEY may not read prices, so nothing is sold; give the key Prices: Read.";
/** The line for a read Stripe gave no answer to (none in time, or an error of its own). Fixed text. */
export const PRICE_READ_FAILED = `billing: Stripe did not answer when asked for the plans' prices, so a plan whose price it did not give is not sold; it is asked again in ${PRICE_RETRY_MS / 1000} seconds.`;

/**
 * True for the error of a statement naming a column of migration 0045 (what a subscriber pays, the
 * price a checkout showed) on a database it has not reached, in the words of both targets. Only those
 * columns: a database before open sign-up's 0044 has its own fallback (trialEndToo), and the two compose.
 */
export function isBeforePaid(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/no such column: (?:[a-z_]+\.)?(?:subscription_price_id|subscription_product_id|subscription_amount|subscription_currency|subscription_interval|subscription_price_checked_at|price_id|price_amount|price_currency|price_interval)\b/.test(e.message)) return true;
  }
  return false;
}

/** The line for a plan's price that the pages cannot state, so that plan is not sold. Fixed text: the setting or the lookup key, never a value. */
export function priceUnusable(plan: Plan, named: boolean): string {
  const which = named ? `the price ${PRICE_SETTING_OF[plan]} names` : `the price with the lookup key ${LOOKUP_KEYS[plan]}`;
  const what = plan === "monthly" ? "nothing is sold" : plan === "yearly" ? "the yearly price is not sold" : "the Personal plan is not sold";
  return `billing: ${which} is not one the pages can state, so ${what}. Use an active recurring price of one amount per unit, billed one ${PLAN_INTERVAL[plan]} at a time.`;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const PRICE_ID = /^price_[A-Za-z0-9_]{1,250}$/;
const PRODUCT_ID = /^prod_[A-Za-z0-9_]{1,250}$/;

/** A price object's product id (the id, or the expanded product's), or null. */
export function productOf(price: unknown): string | null {
  if (!isObj(price)) return null;
  const p = isObj(price.product) ? price.product.id : price.product;
  return typeof p === "string" && PRODUCT_ID.test(p) ? p : null;
}

/** True when a price object holds amounts in no currency but its own (currency_options, expanded). */
function oneCurrency(b: Obj): boolean {
  if (b.currency_options === undefined || b.currency_options === null) return true;
  if (!isObj(b.currency_options)) return false;
  return Object.keys(b.currency_options).every((c) => c === b.currency);
}

/**
 * A price object of Stripe as the price of `plan`, when the pages can state it: active, recurring,
 * licensed per unit, one period at a time of the plan's period, one whole amount above zero, a
 * currency and no other, no quantity transform. "unusable" for a price object that is not; null for
 * anything that is not a price object.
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
    (b.transform_quantity === undefined || b.transform_quantity === null) &&
    typeof b.unit_amount === "number" &&
    Number.isSafeInteger(b.unit_amount) &&
    b.unit_amount > 0 &&
    typeof b.currency === "string" &&
    /^[a-z]{3}$/.test(b.currency) &&
    oneCurrency(b);
  if (!usable) return "unusable";
  return { id: b.id, amount: b.unit_amount as number, currency: b.currency as string, interval: PLAN_INTERVAL[plan], product: productOf(b) };
}

/** One kept answer: when its read started (and its place in the order reads started in), until when it stands, and what it said. */
type Kept<T> = { at: number; seq: number; until: number; value: T };
/** The order reads start in: an answer never replaces one whose read started later, whatever the clock says. */
let seqNow = 0;

/** What the one lookup call found: each plan's price, "failed" when there was no definite answer, or "busy" when another read was under way and nothing was kept. */
type Looked = Partial<Record<Plan, KnownPrice>> | "failed" | "busy";
/** What a read of one named price found (or "busy", as above). */
type Read = KnownPrice | "missing" | "unusable" | "failed" | "busy";

const lookups = new Map<string, Kept<Looked>>();
/** Reads under way, by their key: when each started. A request that finds one answers without asking Stripe. */
const reading = new Map<string, number>();
const reads = new Map<string, Kept<Read>>();
/** The last list each set of settings gave (for the admin's summary), and the last one with a lookup that answered (for a plan's identity). */
const lastLists = new Map<string, { at: number; seq: number; list: PriceList }>();
const lastGood = new Map<string, { at: number; seq: number; list: PriceList }>();

/** The settings as a key of the memory: the API key (a site with another key is another account), the names and the plans. */
const settingsKey = (b: BillingSettings) => `${b.apiKey}\u0000${b.priceId ?? ""}\u0000${b.priceIdYearly ?? ""}\u0000${b.priceIdPersonal ?? ""}\u0000${(b.plans ?? []).join(",")}`;

/** Forgets every answer kept: for the tests, which run many sites in one process. */
export function clearPriceCache(): void {
  lookups.clear();
  reads.clear();
  reading.clear();
  lastLists.clear();
  lastGood.clear();
}

/** The form of the one lookup call for these plans: their keys, active prices only, other currencies expanded. */
export function lookupForm(plans: readonly Plan[]): StripeForm {
  return [...plans.map((p) => ["lookup_keys[]", LOOKUP_KEYS[p]] as const), ["active", "true"], ["limit", "10"], ["expand[]", "data.currency_options"]];
}

/** Keeps an answer, unless one read after this one started is kept already. */
function keep<T>(map: Map<string, Kept<T>>, key: string, at: number, seq: number, now: number, value: T, failed: boolean): void {
  const there = map.get(key);
  if (there !== undefined && there.seq > seq) return;
  map.set(key, { at, seq, until: now + (failed ? PRICE_RETRY_MS : PRICE_CACHE_MS), value });
}

/** A call to Stripe that gives up after PRICE_READ_MS: "timeout" then, as no answer. */
async function timed<T>(call: () => Promise<T>): Promise<T | "timeout"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const give = new Promise<"timeout">((resolve) => {
    timer = setTimeout(() => resolve("timeout"), PRICE_READ_MS);
  });
  try {
    return await Promise.race([call(), give]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/**
 * Marks a read under way for `key`, or says another is (then null): one read per instance at a
 * time, without sharing it. A mark older than PRICE_READ_MS is taken over (its read has given up).
 */
function startReading(key: string, now: number): (() => void) | null {
  const since = reading.get(key);
  if (since !== undefined && now >= since && now - since < PRICE_READ_MS) return null;
  reading.set(key, now);
  return () => {
    if (reading.get(key) === now) reading.delete(key);
  };
}

/** The line for a read that failed: Stripe refused the key (401, 403), or gave no answer. */
function failedLine(status: number | null): string {
  return status === 401 || status === 403 ? PRICE_READ_FORBIDDEN : PRICE_READ_FAILED;
}

async function lookUp(deps: Deps, plans: Plan[], fresh: boolean): Promise<Looked> {
  const billing = deps.config.billing!;
  const key = `${billing.apiKey}\u0000${plans.join(",")}`;
  const started = deps.now();
  const seq = ++seqNow;
  const kept = lookups.get(key);
  if (!fresh && kept !== undefined && started < kept.until && started >= kept.at) return kept.value;
  const done = startReading(`lookup\u0000${key}`, started);
  if (done === null) return kept?.value ?? "busy";
  try {
    return await lookUpNow(deps, key, plans, started, seq);
  } finally {
    done();
  }
}

async function lookUpNow(deps: Deps, key: string, plans: Plan[], started: number, seq: number): Promise<Looked> {
  let value: Looked = "failed";
  let status: number | null = null;
  const stripe = deps.stripe;
  if (stripe !== undefined) {
    try {
      const a = await timed(() => stripe.call("GET", "/v1/prices", lookupForm(plans)));
      if (a !== "timeout") {
        status = a.status;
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
      }
    } catch {
      // No answer: kept a short time only.
    }
  }
  if (value === "failed") console.error(failedLine(status));
  keep(lookups, key, started, seq, deps.now(), value, value === "failed");
  return value;
}

async function readNamed(deps: Deps, plan: Plan, id: string, fresh: boolean): Promise<Read> {
  const billing = deps.config.billing!;
  const key = `${billing.apiKey}\u0000${plan}\u0000${id}`;
  const started = deps.now();
  const seq = ++seqNow;
  const kept = reads.get(key);
  if (!fresh && kept !== undefined && started < kept.until && started >= kept.at) return kept.value;
  const done = startReading(`read\u0000${key}`, started);
  if (done === null) return kept?.value ?? "busy";
  try {
    return await readNamedNow(deps, key, plan, id, started, seq);
  } finally {
    done();
  }
}

async function readNamedNow(deps: Deps, key: string, plan: Plan, id: string, started: number, seq: number): Promise<Read> {
  let value: Read = "failed";
  let status: number | null = null;
  const stripe = deps.stripe;
  if (stripe !== undefined && PRICE_ID.test(id)) {
    try {
      const a = await timed(() => stripe.call("GET", `/v1/prices/${id}`, [["expand[]", "currency_options"]]));
      if (a !== "timeout") {
        status = a.status;
        if (a.status === 200 && isObj(a.body) && a.body.id === id) {
          const price = priceOf(a.body, plan);
          value = price === null || price === "unusable" ? "unusable" : price;
        } else if (a.status === 404 && isObj(a.body) && isObj(a.body.error) && a.body.error.code === "resource_missing") {
          value = "missing";
        }
      }
    } catch {
      // No answer: kept a short time only.
    }
    if (value === "missing") console.error(MISSING_LINE[plan]);
    if (value === "unusable") console.error(priceUnusable(plan, true));
    if (value === "failed") console.error(failedLine(status));
  }
  keep(reads, key, started, seq, deps.now(), value, value === "failed");
  return value;
}

/**
 * The plans' prices now (see the top of this file). A price a setting names is read by its id for
 * its amount; with `amounts` false it is its id alone and nothing is asked for it. `fresh`: every
 * answer kept is passed over and Stripe asked again (a checkout whose price Stripe refused). Never
 * throws; with billing off, nothing is known.
 */
export async function pricesOf(deps: Deps, opts: { amounts?: boolean; fresh?: boolean } = {}): Promise<PriceList> {
  const billing = deps.config.billing;
  if (billing === undefined || billing === null) return { state: "unknown", prices: {} };
  const amounts = opts.amounts !== false;
  const fresh = opts.fresh === true;
  const started = deps.now();
  const seq = ++seqNow;
  const wanted = plansWanted(billing);
  const prices: Partial<Record<Plan, KnownPrice>> = {};
  let known = true;
  const looked = wanted.filter((p) => overrideOf(billing, p) === undefined);
  const [found, ...named] = await Promise.all([
    looked.length > 0 ? lookUp(deps, looked, fresh) : Promise.resolve<Looked>({}),
    ...wanted.map(async (plan): Promise<[Plan, Read] | null> => {
      const id = overrideOf(billing, plan);
      if (id === undefined) return null;
      if (!amounts) return [plan, { id, amount: null, currency: null, interval: null }];
      return [plan, await readNamed(deps, plan, id, fresh)];
    }),
  ]);
  if (found === "failed" || found === "busy") known = false;
  else Object.assign(prices, found);
  for (const n of named) {
    if (n === null) continue;
    const [plan, read] = n;
    const id = overrideOf(billing, plan)!;
    if (read === "missing" || read === "unusable") continue;
    // A named price whose amount could not be read is still the plan's price, but the pages cannot state it: not sold now.
    if (read === "failed" || read === "busy") {
      known = false;
      prices[plan] = { id, amount: null, currency: null, interval: null };
    } else {
      prices[plan] = read;
    }
  }
  const list: PriceList = { state: known ? "known" : "unknown", prices };
  const k = settingsKey(billing);
  const last = lastLists.get(k);
  if (last === undefined || last.seq < seq) lastLists.set(k, { at: started, seq, list });
  const good = lastGood.get(k);
  if (found !== "failed" && found !== "busy" && (good === undefined || good.seq < seq)) lastGood.set(k, { at: started, seq, list });
  return list;
}

/**
 * For what must answer without waiting on Stripe (the billing state, the dashboard's billing script):
 * when the prices kept are not fresh, reads them after the answer (the request's deferred work), for
 * the next one; one read per instance at a time (startReading).
 */
export function refreshSoon(deps: Deps): void {
  if (!deps.config.billing || pricesFresh(deps)) return;
  deferOf(deps)(pricesOf(deps));
}

/** The prices this site read last (whatever their age), or null before any read: for what must answer without waiting on Stripe. */
export function cachedPrices(billing: BillingSettings): PriceList | null {
  return lastLists.get(settingsKey(billing))?.list ?? null;
}

/** True when the prices kept for these settings are still within PRICE_CACHE_MS (or PRICE_RETRY_MS after a failure). */
export function pricesFresh(deps: Deps): boolean {
  const billing = deps.config.billing;
  if (billing === undefined || billing === null) return true;
  const last = lastLists.get(settingsKey(billing));
  return last !== undefined && deps.now() - last.at < (last.list.state === "known" ? PRICE_CACHE_MS : PRICE_RETRY_MS);
}

/**
 * The prices this site knew last, without asking Stripe: the settings' own, and the last answer of
 * the lookup that answered (whatever its age), or the settings' own alone before any. For a plan's
 * identity in a notice, which must not wait on Stripe.
 */
export function lastKnownPrices(billing: BillingSettings): PriceList {
  const good = lastGood.get(settingsKey(billing))?.list;
  const prices: Partial<Record<Plan, KnownPrice>> = { ...(good?.prices ?? {}) };
  for (const plan of PLANS) {
    const id = overrideOf(billing, plan);
    if (id !== undefined && prices[plan]?.id !== id) prices[plan] = { id, amount: null, currency: null, interval: null };
  }
  return { state: good === undefined ? "unknown" : "known", prices };
}

/** The plans on sale, in the Subscribe page's order, the monthly one always, after the (kept) read of the prices: the same on every instance. */
export async function plansSold(deps: Deps): Promise<Plan[]> {
  if (!deps.config.billing) return ["monthly"];
  const sold = plansChargeable(await pricesOf(deps));
  return sold.length === 0 ? ["monthly"] : sold;
}

/** The plans the site sold at its last read, without asking Stripe (the settings' own before any). */
export function plansKnown(billing: BillingSettings): Plan[] {
  const sold = plansChargeable(cachedPrices(billing) ?? lastKnownPrices(billing));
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
  const last = lastLists.get(settingsKey(config.billing))?.list;
  if (last === undefined) return "not_checked";
  if (last.state === "unknown") return "could_not_check";
  return last.prices.monthly !== undefined ? "ok" : "missing";
}

/** The admin summary's `billing_price` after the (kept) read of the prices: the same on every instance. */
export async function priceSummary(deps: Deps): Promise<"ok" | "could_not_check" | "not_checked" | "missing"> {
  if (deps.config.billing) await pricesOf(deps);
  return priceSummaryOf(deps.config);
}
