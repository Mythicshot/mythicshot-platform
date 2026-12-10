// Changing plan (Plan 14, step 2): the rules both the routes (src/plan-change.ts) and Stripe's listener
// (src/billing.ts) need, in a module that imports neither, so neither imports the other.
//
// - Which moves are offered: PLAN_CHANGE_MOVES, from the plan stored to the plans it may become now. This build
//   offers Mythicshot Personal to Mythicshot Essentials, yearly or monthly, and nothing else; the later steps of the
//   plan (Essentials to Personal, monthly and yearly) add their moves here and their screens beside these.
// - The change in hand (workspace.plan_change, migration 0051): one JSON record per workspace, what the subscriber
//   was shown and where its confirmation stands. Every write of it is a compare-and-set on the exact text read.
// - What is left at Stripe after a change that was not paid: settleAfterNotice voids it (see src/plan-change.ts for
//   which states leave an invoice, and why).
//
// The plan the workspace has is never decided here: it follows what Stripe's signed notices say the subscription is
// (src/billing.ts, storeSubscription), as before this plan.
import { auditStatement } from "./audit.ts";
import { plansOnSale, type BillingRow, type Plan, type PriceList, type Standing } from "./billing-rules.ts";
import { isNotNullViolation, type Deps, type Stmt } from "./ports.ts";

/** A plan a change may lead to in this build. */
export type Target = "monthly" | "yearly";

/** The plans' names as the box and the messages say them (the approved mockup). */
export const TARGET_NAMES: Readonly<Record<Target, string>> = { monthly: "Mythicshot Essentials, monthly", yearly: "Mythicshot Essentials, yearly" };

/**
 * The Billing card's "Change plan" and its box (the approved mockup, Plan 14), word for word: the box of plans with the
 * current one marked, the step for finishing a payment at Stripe, and the failed payment. The confirmation step's
 * words are made per preview from Stripe's figures (src/plan-change.ts, CONFIRM_WORDS).
 */
export const PLAN_CHANGE_WORDS = {
  change: "Change plan",
  title: "Change plan",
  legend: "Your plan",
  current: "Your plan",
  personal: "Mythicshot Personal",
  personalNote: ". 1 GB.",
  essentialsNote: '. 5 GB, and you can switch off the "Made with Mythicshot" line.',
  twoMonthsFree: ", two months free",
  hint: "You see the exact amount before anything is charged.",
  cancel: "Cancel",
  next: "Continue",
  back: "Back",
  bankTitle: "Your bank wants to confirm this payment",
  bankText: "Finish it on Stripe's page. Your plan changes when the payment goes through; until then you keep your current plan.",
  notNow: "Not now",
  goToStripe: "Go to Stripe",
  failedTitle: "The payment did not go through",
  failedText: "Nothing was charged and your plan has not changed. You can change the card under Manage subscription and try again.",
  close: "Close",
  nowIs: "Your plan is now ",
  stop: ".",
} as const;

/**
 * The sentences the mockup does not have (UNAPPROVED wording, every one): while Stripe's notice of a change is still
 * to come; a preview that was out of date or whose amount changed, shown again with the new figures; and the note
 * beside the yearly plan for a number of free months other than two.
 */
export const PLAN_CHANGE_UNAPPROVED = {
  // UNAPPROVED wording
  waiting: "Your plan changes as soon as Stripe confirms it.",
  // UNAPPROVED wording
  amountChanged: "The amount changed since you opened this. Check it before you confirm.",
  // UNAPPROVED wording (the note for 1, or 3 and more, free months: ", 1 month free", ", 3 months free")
  monthsFree: (n: number) => (n === 1 ? ", 1 month free" : `, ${n} months free`),
  // UNAPPROVED wording (a payment still in flight at Stripe)
  processing: "Your payment is being processed. Your plan changes when it goes through.",
  // UNAPPROVED wording (Stripe still holds an earlier attempt: its pending update, about a day)
  blocked: "Stripe is still holding your last attempt to change plan. You can try again once it has ended, within a day.",
  // UNAPPROVED wording (the default payment method is not a card)
  cardNeeded: "Changing plan here needs a card as your payment method. You can change it under Manage subscription.",
  // UNAPPROVED wording (a refused card whose attempt Stripe has not confirmed closed: the failed step without "Nothing was charged")
  failedOpen: "Your plan has not changed. You can change the card under Manage subscription and try again.",
  // UNAPPROVED wording (the confirmation step's lines the mockup does not have)
  tax: "Tax",
  paidFromCredit: "Paid from your credit",
  balance: "Balance on your account",
  // UNAPPROVED wording ("card", for a payment method Stripe gives no brand and last four of; only the words, the change needs a card)
  yourCard: "card",
  // UNAPPROVED wording (the yearly sentence with tax on top, and when the figures do not add up: a discount)
  renewsPlusTax: (date: string, price: string) => `Your plan changes at once: 5 GB from today. It renews on ${date} for ${price} plus tax.`,
  renewsOnly: (date: string) => `Your plan changes at once: 5 GB from today. It renews on ${date}.`,
  // UNAPPROVED wording (the monthly move paid from credit when the months cannot be worked out exactly: credit already there, tax, a discount)
  creditFallback: (card: string, price: string) => `Your plan changes at once: 5 GB from today. Credit on your account pays for the coming months; after that, your ${card} is charged ${price} a month.`,
  // UNAPPROVED wording (the monthly move charged now: less than a month of credit)
  chargedThenMonthly: (card: string, price: string, date: string) => `Your plan changes at once: 5 GB from today. After that, your ${card} is charged ${price} a month from ${date}.`,
  // UNAPPROVED wording (credit that pays whole months exactly; "the first month" for one)
  wholeMonths: (months: string, card: string, amount: string, date: string, price: string) => `Your plan changes at once: 5 GB from today. The credit pays the first ${months}; your ${card} is charged ${amount} on ${date} and ${price} a month after that.`,
} as const;

/**
 * The moves this build offers, by the plan stored: Mythicshot Personal to Mythicshot Essentials, yearly or monthly.
 * Plan 14's later steps (3: Essentials to Personal, scheduled; 4: monthly and yearly) add their entries here.
 */
export const PLAN_CHANGE_MOVES: Readonly<Partial<Record<Plan, readonly Target[]>>> = { personal: ["yearly", "monthly"] };

/**
 * The moves a workspace may make now, in the box's order, or none: only for a live subscription that is active (not
 * past due, not cancelling, not a stale status read-only for writes), with a customer and a subscription on record,
 * whose stored plan has moves, with the plan's own price and the target's both on sale (stated, so the box can say
 * them). Every other workspace (a trial, running or over, an ended subscription, an exempt one, one with a plan the
 * admin gave and no subscription, a subscriber to Essentials) has none.
 */
export function movesOffered(row: BillingRow, standing: Standing, prices: PriceList): Target[] {
  if (standing.kind !== "subscribed" || standing.pastDue || standing.stale || standing.endsAt !== null) return [];
  if (row.status !== "active" || row.subscription === null || row.customer === null) return [];
  const from = row.plan as Plan | null;
  const moves = from === null ? undefined : PLAN_CHANGE_MOVES[from];
  if (moves === undefined || from === null) return [];
  const sale = plansOnSale(prices);
  if (!sale.includes(from)) return [];
  return moves.filter((t) => sale.includes(t));
}

/**
 * Where a change in hand stands:
 * - previewed: shown, not confirmed;
 * - confirming: confirmed, being asked of Stripe (a double click or a second tab is refused meanwhile);
 * - unknown: Stripe gave no definite answer to the change, or a resend found the subscription changed: Stripe may have
 *   acted, so whatever it left open is looked for and voided before anything else (cleanUp);
 * - changed: Stripe changed the subscription's price (paid, or nothing was due); the plan follows Stripe's notice;
 * - bank: the payment waits for the bank's approval on Stripe's page (`url`), while Stripe holds its pending update;
 * - processing: the payment is in flight at Stripe: nothing is voided under it, its outcome is waited for;
 * - failed: the card was refused and what the change left open was voided at Stripe;
 * - void_due: the card was refused and the void could not be confirmed yet (Stripe's own collection of a known invoice
 *   is switched off, auto_advance false): voided at the next chance;
 * - refused: the subscription or the amount changed since the preview; nothing was asked of Stripe to change;
 * - stripe_refused: Stripe refused the change request itself (400, 403, 404): nothing was changed;
 * - expired: the bank's approval never came; Stripe discarded its pending update and the invoice was voided.
 */
export type ChangeState = "previewed" | "confirming" | "unknown" | "changed" | "bank" | "processing" | "failed" | "void_due" | "refused" | "stripe_refused" | "expired";

/** The figures the confirmation step showed, from Stripe's preview: the second preview must give the same ones (B6). */
export type Figures = { total: number; tax: number; left: number; plus: number; minus: number; last4: string; brand: string; start: string; end: string };

/** The change in hand, as workspace.plan_change holds it. Stripe's ids, the figures shown, and the state; never an address. */
export type ChangeRecord = {
  v: 1;
  /** The preview's own id, random, handed to the page: the confirmation names it, and the idempotency key is made of it. */
  token: string;
  state: ChangeState;
  target: Target;
  /** The target's price, the price changed from, the subscription and its one item, as Stripe gave them at the preview. */
  price: string;
  from: string;
  sub: string;
  item: string;
  /** What Stripe's preview said is charged today, its currency, and the rest of what the step showed. */
  due: number;
  cur: string;
  fig: Figures;
  /** When it was previewed (ms). */
  at: number;
  /** The first time its confirmation was taken (the window for sending it again), the last time, and that claim's own nonce. */
  first?: number;
  claimed?: number;
  claim?: string;
  /** The change's invoice, Stripe's pending update's end (Stripe's seconds) and Stripe's page to finish the payment. */
  invoice?: string;
  expires?: number;
  url?: string;
};

const STATES: readonly ChangeState[] = ["previewed", "confirming", "unknown", "changed", "bank", "processing", "failed", "void_due", "refused", "stripe_refused", "expired"];
const TOKEN = /^[0-9a-f]{32}$/;
const PRICE = /^price_[A-Za-z0-9_]{1,250}$/;
const INVOICE = /^in_[A-Za-z0-9_]{1,250}$/;
const DAY_WORDS = /^[0-9]{1,2} [A-Z][a-z]{2,8} [0-9]{4}$/;

/** The record a column's text holds, or null for none or for anything not of its shape (read as none, never trusted). */
export function recordOf(text: string | null): ChangeRecord | null {
  if (text === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(v)) return null;
  const r = v;
  const whole = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  const int = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x);
  if (r.v !== 1 || typeof r.token !== "string" || !TOKEN.test(r.token) || !STATES.includes(r.state as ChangeState)) return null;
  if ((r.target !== "monthly" && r.target !== "yearly") || typeof r.price !== "string" || !PRICE.test(r.price) || typeof r.from !== "string" || !PRICE.test(r.from)) return null;
  if (typeof r.sub !== "string" || !/^sub_[A-Za-z0-9_]{1,250}$/.test(r.sub) || typeof r.item !== "string" || !/^si_[A-Za-z0-9_]{1,250}$/.test(r.item)) return null;
  if (!whole(r.due) || typeof r.cur !== "string" || !/^[a-z]{3}$/.test(r.cur) || !whole(r.at)) return null;
  const f = r.fig;
  if (!isObj(f) || !int(f.total) || !int(f.tax) || !whole(f.left) || !whole(f.plus) || !whole(f.minus) || typeof f.last4 !== "string" || typeof f.brand !== "string" || typeof f.start !== "string" || !DAY_WORDS.test(f.start) || typeof f.end !== "string" || !DAY_WORDS.test(f.end)) return null;
  for (const k of ["first", "claimed", "expires"] as const) if (r[k] !== undefined && !whole(r[k])) return null;
  if (r.claim !== undefined && (typeof r.claim !== "string" || !TOKEN.test(r.claim))) return null;
  if (r.invoice !== undefined && (typeof r.invoice !== "string" || !INVOICE.test(r.invoice))) return null;
  if (r.url !== undefined && typeof r.url !== "string") return null;
  return r as unknown as ChangeRecord;
}

/** True for the error of a database migration 0051 has not reached: workspace.plan_change missing, in either target's words. */
export function isBeforePlanChange(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/(?:^|: )no such column: (?:[a-z_]+\.)?plan_change(?:$|:| at offset )/.test(e.message)) return true;
  }
  return false;
}

/** The column's text for one workspace (one call): its text or null, or "before" on a database migration 0051 has not reached. */
export async function readChange(deps: Deps, workspaceId: string): Promise<{ text: string | null } | "before"> {
  try {
    const r = await deps.db.first<{ plan_change: string | null }>("SELECT plan_change FROM workspace WHERE id = ?", [workspaceId]);
    return { text: r?.plan_change ?? null };
  } catch (err) {
    if (isBeforePlanChange(err)) return "before";
    throw err;
  }
}

/** The statement that sets the column to `next` only while it still holds exactly `was` (null for none). */
export function changeCas(workspaceId: string, was: string | null, next: ChangeRecord | null): Stmt {
  return { sql: "UPDATE workspace SET plan_change = ? WHERE id = ? AND plan_change IS ?", params: [next === null ? null : JSON.stringify(next), workspaceId, was] };
}

/**
 * Writes `next` in place of `was` with `rows` (audit rows, written only when the column was still `was`), in one
 * batch: "ok", or "lost" when the column changed meanwhile (nothing written).
 */
export async function writeChange(deps: Deps, workspaceId: string, was: string | null, next: ChangeRecord, rows: Stmt[] = []): Promise<"ok" | "lost"> {
  const cas = changeCas(workspaceId, was, next);
  if (rows.length === 0) return (await deps.db.run(cas.sql, cas.params)).changes === 1 ? "ok" : "lost";
  try {
    await deps.db.batch([cas, ...rows]);
    return "ok";
  } catch (err) {
    // An audit row written onlyAfterOneChange: the column changed meanwhile, and nothing was written.
    if (isNotNullViolation(err)) return "lost";
    throw err;
  }
}

/** The audit row of a change's outcome (`plan_change_outcome`): the account (null for Stripe's notice or the sweep), the plan, and short words and numbers only. */
export function outcomeRow(deps: Deps, workspaceId: string, userId: string | null, rec: ChangeRecord, outcome: string, more: Record<string, number> = {}): Stmt {
  return auditStatement(deps, { event: "plan_change_outcome", userId, workspaceId, detail: { outcome, plan: rec.target, plan_was: "personal", ...more } }, { onlyAfterOneChange: true });
}

/** A confirmation still being asked of Stripe after this long is taken as one whose answer was lost, and may be taken again. */
export const CLAIM_STALE_MS = 2 * 60 * 1000;

/** True while a claim on the record is recent: a confirmation is (or was a moment ago) asking Stripe, and nothing may act under it. */
export function claimBusy(rec: ChangeRecord, now: number): boolean {
  return (rec.state === "confirming" || rec.state === "unknown") && (rec.claimed ?? 0) > now - CLAIM_STALE_MS;
}

/** The states in which Stripe may hold something of the change that is not settled: looked at (cleanUp) before anything else. */
const OPEN_STATES: readonly ChangeState[] = ["confirming", "unknown", "bank", "processing", "void_due"];
export function needsCleanUp(rec: ChangeRecord | null): rec is ChangeRecord {
  return rec !== null && OPEN_STATES.includes(rec.state);
}

/** The most open invoices one clean-up looks at and voids. */
export const VOIDS_AT_MOST = 3;
/** The most calls one clean-up makes (cleanUp): the change's own invoice (2), the list (1), its voids (2 each), the write (1). */
export const CLEANUP_CALLS = 2 + 1 + 2 * VOIDS_AT_MOST + 1;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * Makes one invoice unpayable at Stripe: void an open one (POST /v1/invoices/<id>/void), delete a draft (DELETE
 * /v1/invoices/<id>); on a refusal, GET /v1/invoices/<id> to see why. "void" (void now or before, or a draft deleted),
 * "gone" (Stripe has no such invoice: it cannot be paid), "paid", or null when Stripe gave no definite answer. At most
 * two calls.
 */
export async function voidChangeInvoice(deps: Deps, invoice: string): Promise<"void" | "gone" | "paid" | null> {
  if (deps.stripe === undefined || !INVOICE.test(invoice)) return null;
  try {
    const v = await deps.stripe.call("POST", `/v1/invoices/${invoice}/void`);
    if (v.status === 200 && isObj(v.body) && v.body.id === invoice && v.body.status === "void") return "void";
    if (v.status === 404) return "gone";
    const g = await deps.stripe.call("GET", `/v1/invoices/${invoice}`);
    if (g.status === 404) return "gone";
    if (g.status !== 200 || !isObj(g.body) || g.body.id !== invoice) return null;
    if (g.body.status === "void") return "void";
    if (g.body.status === "paid") return "paid";
    if (g.body.status === "draft") {
      const d = await deps.stripe.call("DELETE", `/v1/invoices/${invoice}`);
      return d.status === 200 || d.status === 404 ? "void" : null;
    }
    return null;
  } catch {
    return null;
  }
}

/** Switches off Stripe's own collection of an invoice whose void could not be confirmed (POST /v1/invoices/<id>, auto_advance=false). One call; best effort. */
export async function stopCollection(deps: Deps, invoice: string): Promise<void> {
  if (deps.stripe === undefined || !INVOICE.test(invoice)) return;
  try {
    await deps.stripe.call("POST", `/v1/invoices/${invoice}`, [["auto_advance", "false"]]);
  } catch {
    // The void is tried again at the next chance either way.
  }
}

/**
 * Voids the subscription's open invoices made since `afterSeconds` (GET /v1/invoices with subscription, status=open
 * and created[gte], then voidChangeInvoice for each), so what a change left open is found by when it was made and on
 * which subscription, never by Stripe's tag alone; a renewal (billing_reason subscription_cycle) is left. True when
 * none is left open (and the list was seen whole), with how many were voided; false when Stripe gave no definite
 * answer. At most 1 + 2 × VOIDS_AT_MOST calls.
 */
export async function voidLeftOpen(deps: Deps, sub: string, afterSeconds: number): Promise<{ ok: boolean; voided: number }> {
  if (deps.stripe === undefined) return { ok: false, voided: 0 };
  let list;
  try {
    list = await deps.stripe.call("GET", "/v1/invoices", [["subscription", sub], ["status", "open"], ["created[gte]", String(Math.max(0, Math.floor(afterSeconds)))], ["limit", String(VOIDS_AT_MOST)]]);
  } catch {
    return { ok: false, voided: 0 };
  }
  if (list.status !== 200 || !isObj(list.body) || !Array.isArray(list.body.data)) return { ok: false, voided: 0 };
  let voided = 0;
  for (const inv of list.body.data) {
    if (!isObj(inv) || typeof inv.id !== "string") return { ok: false, voided };
    if (inv.status !== "open" || (inv.subscription !== undefined && inv.subscription !== sub) || inv.billing_reason === "subscription_cycle") continue;
    const v = await voidChangeInvoice(deps, inv.id);
    if (v === null || v === "paid") return { ok: false, voided };
    voided += 1;
  }
  return { ok: list.body.has_more !== true, voided };
}

/**
 * Settles a change in hand that may have left something at Stripe (needsCleanUp), with what Stripe says of the
 * subscription now (its price and whether it holds a pending update):
 * - the target's price: Stripe applied it (paid in time): "changed";
 * - a pending update: Stripe still holds the change (the bank's approval, a payment in flight, a refused card's update
 *   that voiding did not discard): nothing is voided under it: "pending";
 * - otherwise Stripe never applied it, or discarded it: the change's own invoice, and every open invoice of the
 *   subscription made since the first claim, is voided (expired for the bank's approval, cleaned_up for the rest).
 *   Found paid without the change: `paid_unapplied`, a billing problem.
 * "clean" when the record no longer holds anything open (written, with its outcome row, compare-and-set on `text`),
 * "pending", or "unknown" when Stripe gave no definite answer (nothing written; tried again at the next chance).
 * `room` (the sweep's budget) is asked for CLEANUP_CALLS before any call to Stripe.
 */
export async function cleanUp(deps: Deps, workspaceId: string, text: string, rec: ChangeRecord, price: string | null, pending: boolean, room?: (cost: number) => boolean): Promise<{ result: "clean" | "pending" | "unknown"; text: string }> {
  const write = async (next: ChangeRecord, outcome: string, more: Record<string, number> = {}) => {
    const done = await writeChange(deps, workspaceId, text, next, [outcomeRow(deps, workspaceId, null, rec, outcome, more)]);
    return done === "ok" ? { result: "clean" as const, text: JSON.stringify(next) } : { result: "unknown" as const, text };
  };
  if (price !== null && price === rec.price) return write({ ...rec, state: "changed" }, "changed", rec.state === "bank" ? { bank: 1 } : rec.state === "void_due" ? { late: 1 } : {});
  if (pending) return { result: "pending", text };
  if (room !== undefined && !room(CLEANUP_CALLS)) return { result: "unknown", text };
  let voided = 0;
  if (rec.invoice !== undefined) {
    const v = await voidChangeInvoice(deps, rec.invoice);
    if (v === null) return { result: "unknown", text };
    if (v === "paid") {
      console.error(PAID_UNAPPLIED);
      return write({ ...rec, state: "failed" }, "paid_unapplied");
    }
    if (v === "void") voided += 1;
  }
  const after = Math.floor((rec.first ?? rec.claimed ?? rec.at) / 1000) - 60;
  const left = await voidLeftOpen(deps, rec.sub, after);
  if (!left.ok) return { result: "unknown", text };
  voided += left.voided;
  const lapsed = rec.state === "bank" || rec.state === "processing";
  return write({ ...rec, state: lapsed ? "expired" : "failed" }, lapsed ? "expired" : "cleaned_up", voided > 0 ? { voided } : {});
}

/**
 * After Stripe's notice read the workspace's subscription back and stored it (src/billing.ts, readBackOwn), and in the
 * billing sweep's daily read of each live subscription (recheckPrice): a change in hand that may have left something at
 * Stripe is settled with what Stripe says now (cleanUp). One call when there is none; never throws, never changes the
 * notice's answer. `room`: the sweep's budget, asked for the read and for the clean-up.
 */
export async function settleAfterNotice(deps: Deps, workspaceId: string, price: string | null, pending: boolean, room?: (cost: number) => boolean): Promise<void> {
  try {
    if (room !== undefined && !room(1)) return;
    const read = await readChange(deps, workspaceId);
    if (read === "before" || read.text === null) return;
    const rec = recordOf(read.text);
    if (!needsCleanUp(rec) || claimBusy(rec, deps.now())) return;
    await cleanUp(deps, workspaceId, read.text, rec, price, pending, room);
  } catch {
    // The notice's own work is done; the change is settled at the next chance.
  }
}

/** The line when a change's invoice was found paid without Stripe changing the price. Fixed text: never an id or an amount. */
// UNAPPROVED wording
export const PAID_UNAPPLIED = "billing: a plan change's invoice was paid while the subscription's price did not change. Look at the workspace's subscription in Stripe and put it right by hand.";
