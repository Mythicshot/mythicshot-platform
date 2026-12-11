// Changing plan (Plan 14, step 2): the rules both the routes (src/plan-change.ts) and Stripe's listener
// (src/billing.ts) need, in a module that imports neither, so neither imports the other.
//
// - Which moves are offered: PLAN_CHANGE_MOVES, from the plan stored to the plans it may become now. This build
//   offers Mythicshot Personal to Mythicshot Essentials, yearly or monthly (step 2), and Mythicshot Essentials, yearly
//   or monthly, to Mythicshot Personal at the end of the paid period (step 3, src/plan-change-down.ts); monthly and
//   yearly (step 4) add theirs here later.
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
import { SWEEP_ACTOR } from "./removal-rules.ts";
import { DOWN_DECIDED_STATES, DOWN_OPEN_STATES, RETRIES_RELEASE_SQL, downOf, needsSql, retriesRelease, settleDown } from "./plan-change-down-rules.ts";

/**
 * The most calls a move down's settling makes (counted by path, sandbox fixes rework 2): the subscription read, its
 * claim's write, then the heaviest branch: a stale claim's schedule read, the day's preview (the money check), the
 * release (and the read after it), the write (its rows in the same batch). The day's own release is lighter: its
 * started row instead of the two reads.
 */
export const DOWN_SETTLE_CALLS = 1 + 1 + 1 + 1 + 2 + 1;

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
 * The sentences beyond the mockup: all approved by Alex on 10 Dec 2026 (the list of rework round 2), but for the
 * ones of rework round 3, each marked UNAPPROVED wording where it stands.
 */
export const PLAN_CHANGE_MORE_WORDS = {
  // Approved wording (Alex, 10 Dec 2026)
  waiting: "Your plan changes as soon as Stripe confirms it.",
  // Approved wording (Alex, 10 Dec 2026)
  amountChanged: "The amount changed since you opened this. Check it before you confirm.",
  // Approved wording (Alex, 10 Dec 2026) (the note for 1, or 3 and more, free months: ", 1 month free", ", 3 months free")
  monthsFree: (n: number) => (n === 1 ? ", 1 month free" : `, ${n} months free`),
  // Approved wording (Alex, 10 Dec 2026) (a payment still in flight at Stripe)
  processing: "Your payment is being processed. Your plan changes when it goes through.",
  // Approved wording (Alex, 10 Dec 2026) (Stripe still holds an earlier attempt: its pending update, about a day)
  blocked: "Stripe is still holding your last attempt to change plan. You can try again once it has ended, within a day.",
  // Approved wording (Alex, 10 Dec 2026) (the default payment method is not a card)
  cardNeeded: "Changing plan here needs a card as your payment method. You can change it under Manage subscription.",
  // Approved wording (Alex, 10 Dec 2026) (a refused card whose attempt Stripe has not confirmed closed: the failed step without "Nothing was charged")
  failedOpen: "Your plan has not changed. You can change the card under Manage subscription and try again.",
  // Approved wording (Alex, 10 Dec 2026) (the confirmation step's lines the mockup does not have)
  tax: "Tax",
  paidFromCredit: "Paid from your credit",
  balance: "Balance on your account",
  // Approved wording (Ember for Alex, 11 Dec 2026) ("card", for a payment method Stripe gives no brand and last four of)
  yourCard: "card",
  // Approved wording (Alex, 10 Dec 2026) (the yearly sentence with tax on top, and when the figures do not add up: a discount)
  renewsPlusTax: (date: string, price: string) => `Your plan changes at once: 5 GB from today. It renews on ${date} for ${price} plus tax.`,
  renewsOnly: (date: string) => `Your plan changes at once: 5 GB from today. It renews on ${date}.`,
  // Approved wording (Alex, 10 Dec 2026) (the monthly move paid from credit when the months cannot be worked out exactly: credit already there, tax, a discount)
  creditFallback: (card: string, price: string) => `Your plan changes at once: 5 GB from today. Credit on your account pays for the coming months; after that, your ${card} is charged ${price} a month.`,
  // Approved wording (Alex, 10 Dec 2026) (the same with tax on top, and with a discount: no amount)
  creditFallbackPlusTax: (card: string, price: string) => `Your plan changes at once: 5 GB from today. Credit on your account pays for the coming months; after that, your ${card} is charged ${price} a month plus tax.`,
  creditFallbackNoAmount: (card: string) => `Your plan changes at once: 5 GB from today. Credit on your account pays for the coming months; after that, your ${card} is charged each month.`,
  // Approved wording (Alex, 10 Dec 2026) (the monthly move charged now: less than a month of credit; with tax on top; with a discount)
  chargedThenMonthly: (card: string, price: string, date: string) => `Your plan changes at once: 5 GB from today. After that, your ${card} is charged ${price} a month from ${date}.`,
  // Approved wording (Ember for Alex, 11 Dec 2026) (the two variants below: with tax on top, and with a discount)
  chargedThenMonthlyPlusTax: (card: string, price: string, date: string) => `Your plan changes at once: 5 GB from today. After that, your ${card} is charged ${price} a month plus tax from ${date}.`,
  chargedThenMonthlyNoAmount: (card: string, date: string) => `Your plan changes at once: 5 GB from today. After that, your ${card} is charged each month from ${date}.`,
  // Approved wording (Alex, 10 Dec 2026) (in place of the approved "Your plan changes at once: 5 GB from today." for a workspace with an allowance of its own, P13)
  atOnceNoFigure: "Your plan changes at once.",
  // Approved wording (Alex, 10 Dec 2026) (a payment found taken without the change: never "nothing was charged"; no refund promised)
  paidUnapplied: "Your payment was taken but your plan has not changed yet. We are looking into it and will put it right.",
  // Approved wording (Alex, 10 Dec 2026) (credit that pays whole months exactly; "the first month" for one)
  wholeMonths: (months: string, card: string, amount: string, date: string, price: string) => `Your plan changes at once: 5 GB from today. The credit pays the first ${months}; your ${card} is charged ${amount} on ${date} and ${price} a month after that.`,
  // Approved wording (Ember for Alex, 10 Dec 2026) (the heading of the step for money taken without the change, rework round 3 D2)
  paidTitle: "Your payment went through, but your plan has not changed",
  // Approved wording (Ember for Alex, 10 Dec 2026) (a change that could not be settled for a day, escalated to the operator, rework round 3 M3)
  stuck: "Your last attempt to change plan is still being sorted out. We have been told and are looking into it.",
  // Approved wording (Ember for Alex, 10 Dec 2026) (Stripe's answer to the confirmation was lost: the same confirmation may be sent again, D5)
  noAnswer: "Stripe did not answer in time. Press the button again: you will not be charged twice.",
  // Approved wording (Ember for Alex, 10 Dec 2026) (credit already there that pays less than the next month, D9)
  creditPart: (card: string, price: string | null) => `Your plan changes at once: 5 GB from today. Credit on your account pays part of your next payment; after that, your ${card} is charged ${price === null ? "each month" : `${price} a month`}.`,
} as const;

/** A move the box may offer: a Target (step 2, at once) or "personal" (step 3, scheduled for the end of the paid period). */
export type Move = Target | "personal";

/**
 * The moves this build offers, by the plan stored: Mythicshot Personal to Mythicshot Essentials, yearly or monthly
 * (step 2), and Mythicshot Essentials, yearly or monthly, to Mythicshot Personal (step 3). Plan 14's step 4 (monthly
 * and yearly) adds its entries here.
 */
export const PLAN_CHANGE_MOVES: Readonly<Partial<Record<Plan, readonly Move[]>>> = { personal: ["yearly", "monthly"], yearly: ["personal"], monthly: ["personal"] };

/**
 * The moves a workspace may make now, in the box's order, or none: only for a live subscription that is active (not
 * past due, not cancelling, not a stale status read-only for writes), with a customer and a subscription on record,
 * whose stored plan has moves, with the plan's own price and the target's both on sale (stated, so the box can say
 * them). Every other workspace (a trial, running or over, an ended subscription, an exempt one, one with a plan the
 * admin gave and no subscription) has none. A move down already scheduled is told by the column, not here: the state
 * answer offers no move while one stands (src/billing.ts).
 */
export function movesOffered(row: BillingRow, standing: Standing, prices: PriceList, at: { schedule?: boolean } = {}): Move[] {
  // A subscription that names a schedule (ours, still attached after the move down was done): no move runs into it.
  if (at.schedule === true) return [];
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
 * - expired: the bank's approval never came; Stripe discarded its pending update and the invoice was voided;
 * - paid_unapplied: a clean-up found the change's invoice paid while the price did not change: money taken without the
 *   change, a billing problem for the admin, and never "nothing was charged" to the subscriber;
 * - refunded: money taken without the change was given back in full (a credit note for the whole payment on the change's
 *   own invoice): settled, and the subscriber may preview again (rework round 4, F2).
 */
export type ChangeState = "previewed" | "confirming" | "unknown" | "changed" | "bank" | "processing" | "failed" | "void_due" | "refused" | "stripe_refused" | "expired" | "paid_unapplied" | "refunded";

/**
 * The figures the confirmation step showed, from Stripe's preview: the second preview must give the same ones (B6). Of
 * the card only the id of the payment method Stripe will charge (pm_…, a Stripe reference; rework round 3 D4): no card
 * details are kept, and another card with the same last four is told apart.
 */
export type Figures = { total: number; tax: number; left: number; plus: number; minus: number; card: string; start: string; end: string };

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
  /** The subscription's customer: a clean-up voids only invoices of this customer and subscription (S3). */
  customer: string;
  /** The monthly move's proration date (Stripe's seconds), pinned in its preview and its change; none for the yearly move. */
  pd?: number;
  /** Stripe's own time at the preview (its `created`, else the server's), the subscription's period end then (Stripe's seconds). */
  st?: number;
  /** `st` is Stripe's own time (its preview's `created`, within 5 minutes of the server's): marked, never inferred (rework 1 m2). */
  stStripe?: 1;
  pe?: number;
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
  /** The change's invoice, what Stripe invoiced for it (amount_due), Stripe's pending update's end (Stripe's seconds) and Stripe's page to finish the payment. */
  invoice?: string;
  charged?: number;
  /** A yearly overcharge's credit (the owner's decision of 10 Dec 2026): given (cents), or still to give. */
  credited?: number;
  creditDue?: number;
  /** An overcharge over CREDIT_CAP, for a person to credit by hand (merge gate B1); cleared only by `plan-change clear`. */
  overDue?: number;
  /** Paid without the change from the customer's credit: how much credit it used (rework 2 R1). */
  creditUsed?: number;
  /** How many clean-ups found no definite answer, when the first of them was (F6), whether the operator was told it is stuck, and when it was last looked at. */
  tries?: number;
  firstUnknown?: number;
  stuck?: 1;
  checked?: number;
  expires?: number;
  url?: string;
};

const STATES: readonly ChangeState[] = ["previewed", "confirming", "unknown", "changed", "bank", "processing", "failed", "void_due", "refused", "stripe_refused", "expired", "paid_unapplied", "refunded"];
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
  if (typeof r.customer !== "string" || !/^cus_[A-Za-z0-9_]{1,250}$/.test(r.customer)) return null;
  if (!isObj(f) || !int(f.total) || !int(f.tax) || !whole(f.left) || !whole(f.plus) || !whole(f.minus) || typeof f.card !== "string" || !/^(?:pm|card|src)_[A-Za-z0-9_]{1,250}$/.test(f.card) || typeof f.start !== "string" || !DAY_WORDS.test(f.start) || typeof f.end !== "string" || !DAY_WORDS.test(f.end)) return null;
  for (const k of ["first", "claimed", "expires", "pd", "charged", "st", "pe", "credited", "creditDue", "tries", "checked", "firstUnknown", "overDue", "creditUsed"] as const) if (r[k] !== undefined && !whole(r[k])) return null;
  if (r.stStripe !== undefined && r.stStripe !== 1) return null;
  if (r.stuck !== undefined && r.stuck !== 1) return null;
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
export function outcomeRow(deps: Deps, workspaceId: string, by: Actor, rec: ChangeRecord, outcome: string, more: Record<string, number> = {}): Stmt {
  // Who wrote it (P11): the account (its own preview or confirmation), Stripe's notice (no account), or the billing
  // sweep (the server's id, by billing_sweep), as every row of the sweep's is written.
  const sweep = by === "sweep";
  return auditStatement(deps, { event: "plan_change_outcome", userId: sweep ? SWEEP_ACTOR : by, workspaceId, detail: { outcome, plan: rec.target, plan_was: "personal", ...more, ...(sweep ? { by: "billing_sweep" } : {}) } }, { onlyAfterOneChange: true });
}

/** Who settles a change: an account's id, null for Stripe's notice, or the billing sweep. */
export type Actor = string | null | "sweep";

/**
 * A confirmation still being asked of Stripe after this long is taken as one whose answer was lost, and may be taken
 * again: its worst case is about 25 calls at Stripe's 10-second time-out, so a claim lives longer than that (round 3).
 * A confirmation whose answer was lost is busy for UNKNOWN_BUSY_MS only (Stripe's own in-flight 409), then may be sent again.
 */
export const CLAIM_STALE_MS = 5 * 60 * 1000;
export const UNKNOWN_BUSY_MS = 30 * 1000;

/** True while a claim on the record is recent: a confirmation or a clean-up is asking Stripe, and nothing may act under it. */
export function claimBusy(rec: ChangeRecord, now: number): boolean {
  if (rec.state === "confirming") return (rec.claimed ?? 0) > now - CLAIM_STALE_MS;
  if (rec.state === "unknown") return (rec.claimed ?? 0) > now - UNKNOWN_BUSY_MS;
  return false;
}

/** The states in which Stripe may hold something of the change that is not settled: looked at (cleanUp) before anything else. */
export const OPEN_STATES: readonly ChangeState[] = ["confirming", "unknown", "bank", "processing", "void_due"];
/** The states of a change decided and settled: kept a week for the subscriber's own repeats, then cleared (P3). Money taken without the change stays (D1). */
export const DECIDED_STATES: readonly ChangeState[] = ["previewed", "changed", "failed", "refused", "stripe_refused", "expired", "refunded"];
export const DECIDED_KEEP_MS = 7 * 86_400_000;
/** How long after its first claim a change found failed or expired is looked at again, for a slow first sending that completed after all (F3). */
export const RECHECK_MS = 60 * 60 * 1000;
/**
 * Whether a record needs looking at: an open change, money taken without it (until the price arrives: D1), a credit
 * still to give (B), or a change found failed or expired within RECHECK_MS of its first claim (F3). `now` for the last.
 */
export function needsCleanUp(rec: ChangeRecord | null, now?: number): rec is ChangeRecord {
  if (rec === null) return false;
  if (OPEN_STATES.includes(rec.state) || rec.state === "paid_unapplied" || (rec.state === "changed" && rec.creditDue !== undefined)) return true;
  return now !== undefined && (rec.state === "failed" || rec.state === "expired") && rec.first !== undefined && now - rec.first < RECHECK_MS;
}

/** The most open invoices one clean-up voids, and the most pages of Stripe's list it reads. */
export const VOIDS_AT_MOST = 3;
export const LIST_PAGES_AT_MOST = 3;
/** The change's window around Stripe's own time at its preview: 10 minutes before, 45 after (M4, F5). */
export const WINDOW_BEFORE_S = 10 * 60;
/** The margin before a window on Stripe's own time (rework 1 m1). */
export const WINDOW_STRIPE_BEFORE_S = 120;
export const WINDOW_AFTER_S = 45 * 60;
/** The largest overcharge credited by itself (the owner's decision of 10 Dec 2026): more is no rounding, and needs a person. */
export const CREDIT_CAP = 100;
/**
 * The operator is told once (M3) when a change has had no definite answer for STUCK_AFTER_MS since its first unknown
 * result, or for STUCK_TRIES clean-ups spanning at least STUCK_TRIES_SPAN_MS (F6).
 */
export const STUCK_TRIES = 6;
export const STUCK_TRIES_SPAN_MS = 3_600_000;
export const STUCK_AFTER_MS = 24 * 3_600_000;
/**
 * The most calls one clean-up makes (cleanUp): its claim (1), the subscription read again (1), the change's own invoice
 * (3: void, read, delete a draft), the subscription's latest invoice read (1: F3), the list's pages (LIST_PAGES_AT_MOST), each void (3), a credit (2: the list of the
 * customer's balance and the credit), the write (1), and the stuck row's (1). S6.
 */
export const CLEANUP_CALLS = 1 + 1 + 3 + 1 + LIST_PAGES_AT_MOST + 3 * VOIDS_AT_MOST + 2 + 1 + 1;

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/** A change's record once decided: Stripe's page for the payment is not kept (D4). */
export function decidedAs(rec: ChangeRecord, state: ChangeState): ChangeRecord {
  const { url: _url, ...rest } = rec;
  return { ...rest, state };
}

/**
 * Makes one invoice unpayable at Stripe: void an open one (POST /v1/invoices/<id>/void), delete a draft (DELETE
 * /v1/invoices/<id>); on a refusal, GET /v1/invoices/<id> to see why. "void" (void now or before, or a draft deleted),
 * "gone" (Stripe has no such invoice: it cannot be paid), "paid" (with what was paid, when Stripe says it), or null when
 * Stripe gave no definite answer. At most three calls.
 */
export async function voidChangeInvoice(deps: Deps, invoice: string): Promise<{ r: "void" | "gone" | "paid"; paid?: number; credit?: number; taken?: boolean } | null> {
  if (deps.stripe === undefined || !INVOICE.test(invoice)) return null;
  try {
    const v = await deps.stripe.call("POST", `/v1/invoices/${invoice}/void`);
    if (v.status === 200 && isObj(v.body) && v.body.id === invoice && v.body.status === "void") return { r: "void" };
    if (v.status === 404) return { r: "gone" };
    const g = await deps.stripe.call("GET", `/v1/invoices/${invoice}`);
    if (g.status === 404) return { r: "gone" };
    if (g.status !== 200 || !isObj(g.body) || g.body.id !== invoice) return null;
    if (g.body.status === "void") return { r: "void" };
    // What it took, from the card and from credit (rework 3 item 4: takenBy).
    if (g.body.status === "paid") {
      const t = takenBy(g.body);
      return { r: "paid", taken: t !== null, ...(t?.card === null || t === null ? {} : { paid: t.card }), ...(t === null || t.credit === null || t.credit === 0 ? {} : { credit: t.credit }) };
    }
    if (g.body.status === "draft") {
      const d = await deps.stripe.call("DELETE", `/v1/invoices/${invoice}`);
      return d.status === 200 || d.status === 404 ? { r: "void" } : null;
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

/** The subscription an invoice is of, as Stripe gives it (parent.subscription_details.subscription; the top-level field on older versions). */
function invoiceSubscription(inv: Record<string, unknown>): unknown {
  const parent = inv.parent;
  if (isObj(parent) && isObj(parent.subscription_details) && parent.subscription_details.subscription !== undefined) {
    const s = parent.subscription_details.subscription;
    return isObj(s) ? s.id : s;
  }
  return isObj(inv.subscription) ? inv.subscription.id : inv.subscription;
}

/** Where a change's window starts and ends (Stripe's seconds): around Stripe's own time at its preview, else the server's at its first claim. */
export function windowOf(rec: ChangeRecord): { from: number; to: number } {
  const at = rec.st ?? Math.floor((rec.first ?? rec.claimed ?? rec.at) / 1000);
  // On Stripe's own time (marked stStripe: its preview's `created`), nothing made before the preview can be the change's:
  // a margin of WINDOW_STRIPE_BEFORE_S only (a pinned monthly preview's `created` may be the pinned moment, the server's:
  // sandbox, 2026-12-11). The day of a move down (its own subscription_update invoice) is told apart by its lines
  // (notThisChange). On the server's own time, or a record from before the mark, the full margin.
  const stripes = rec.st !== undefined && rec.stStripe === 1;
  return { from: Math.max(0, at - (stripes ? WINDOW_STRIPE_BEFORE_S : WINDOW_BEFORE_S)), to: at + WINDOW_AFTER_S };
}

/**
 * True for an invoice that is no part of this change, by its lines (sandbox fixes 2): Stripe gives them all (has_more
 * false, at least one) and none is on the price changed to. The day of a move down is one line on the Personal price; a
 * move up's own invoice always has a line on its Essentials price. With its lines not given, nothing is concluded.
 */
export function notThisChange(inv: Record<string, unknown>, rec: Pick<ChangeRecord, "price">): boolean {
  // Only a subscription update is told apart by its lines; any other kind in the window is as before (F1, rework 1 m3).
  if (inv.billing_reason !== "subscription_update") return false;
  const lines = isObj(inv.lines) && Array.isArray(inv.lines.data) && inv.lines.has_more === false ? inv.lines.data : null;
  if (lines === null || lines.length === 0) return false;
  return !lines.some((l) => {
    if (!isObj(l)) return true;
    const pricing = isObj(l.pricing) && isObj(l.pricing.price_details) ? l.pricing.price_details.price : undefined;
    const price = isObj(pricing) ? pricing.id : typeof pricing === "string" ? pricing : isObj(l.price) ? l.price.id : l.price;
    return price === rec.price;
  });
}

/**
 * Voids the open or draft invoices a change of `sub` left (S3, M7): Stripe's list asked for this customer and
 * subscription, made within the change's window (windowOf, on Stripe's own time: M4), newest first, page by page (at
 * most LIST_PAGES_AT_MOST); each invoice must itself name this customer and this subscription, or nothing is voided at
 * all. A renewal (subscription_cycle) is never touched; only invoices tagged subscription_update, or the record's own,
 * are acted on, and any other kind in the window leaves the change unsettled (F1). True when none is left, with how many
 * were voided; false when Stripe gave no definite answer, another kind is there, or more are left than VOIDS_AT_MOST.
 */
/**
 * What a paid invoice took (rework 2 R1): the card's part (amount_paid) and the credit's (the customer's balance before
 * less after, when Stripe gives both), or null when it took nothing (no amount paid, a total of 0 and no balance moved).
 */
export function takenBy(inv: Record<string, unknown>): { card: number | null; credit: number | null } | null {
  const int = (v: unknown): number | null => (typeof v === "number" && Number.isSafeInteger(v) ? v : null);
  const card = int(inv.amount_paid);
  const total = int(inv.total);
  const start = int(inv.starting_balance);
  const end = int(inv.ending_balance);
  const credit = start !== null && end !== null ? Math.max(0, end - start) : null;
  // An invoice of a shape that says neither amount: taken, amounts unknown (never passed over).
  if (card === null && total === null) return { card: null, credit };
  if ((card ?? 0) <= 0 && (total ?? 0) <= 0 && (credit ?? 0) <= 0) return null;
  // Paid with nothing from the card and no balances given: the total came from the credit.
  return { card, credit: credit ?? ((card ?? 0) === 0 && (total ?? 0) > 0 ? total : null) };
}

export async function voidLeftOpen(deps: Deps, rec: Pick<ChangeRecord, "sub" | "customer" | "pe" | "st" | "stStripe" | "first" | "claimed" | "at" | "invoice" | "price">): Promise<{ ok: boolean; voided: number; paid?: { id: string; amount: number | null; credit: number | null; several: boolean } }> {
  if (deps.stripe === undefined) return { ok: false, voided: 0 };
  const { from, to } = windowOf(rec as ChangeRecord);
  const acting: string[] = [];
  // A change's invoice found PAID in the window (merge gate B3): money taken while the price did not change. Every such
  // invoice is summed and more than one flagged; one paid for 0 is no payment (rework 9).
  let paid: { id: string; amount: number | null; credit: number | null; several: boolean } | undefined;
  let after: string | null = null;
  for (let page = 0; ; page++) {
    if (page === LIST_PAGES_AT_MOST) return { ok: false, voided: 0 };
    let list;
    try {
      const form: [string, string][] = [["customer", rec.customer], ["subscription", rec.sub], ["created[gte]", String(from)], ["created[lte]", String(to)], ["limit", "10"]];
      if (after !== null) form.push(["starting_after", after]);
      list = await deps.stripe.call("GET", "/v1/invoices", form);
    } catch {
      return { ok: false, voided: 0 };
    }
    if (list.status !== 200 || !isObj(list.body) || !Array.isArray(list.body.data)) return { ok: false, voided: 0 };
    for (const inv of list.body.data) {
      if (!isObj(inv) || typeof inv.id !== "string" || !INVOICE.test(inv.id)) return { ok: false, voided: 0 };
      if (inv.customer !== rec.customer && !(isObj(inv.customer) && inv.customer.id === rec.customer)) return { ok: false, voided: 0 };
      if (invoiceSubscription(inv) !== rec.sub) return { ok: false, voided: 0 };
      // Another change's invoice (the day of a move down to Personal): neither voided nor counted (sandbox fixes 2).
      if (notThisChange(inv, rec)) continue;
      if (inv.status === "paid" && inv.billing_reason === "subscription_update") {
        // Paid from the card, or from the customer's credit (amount_paid 0, total over 0: rework 2 R1); only a true zero
        // invoice is no payment.
        const taken = takenBy(inv);
        if (taken === null) continue;
        const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
        paid = paid === undefined ? { id: inv.id, amount: taken.card, credit: taken.credit, several: false } : { id: paid.id, amount: add(paid.amount, taken.card), credit: add(paid.credit, taken.credit), several: true };
        continue;
      }
      if (inv.status !== "open" && inv.status !== "draft") continue;
      // A renewal is never voided or deleted (F1: a subscription invoice's period looks back one period, so no period test
      // tells one apart); the sandbox showed the change's own invoice is tagged subscription_update, also with the anchor
      // reset. Only that tag, or the record's own invoice, is acted on; any other open invoice in the window is left, and
      // the change is not called settled (it is retried, then escalated as stuck: safe).
      if (inv.billing_reason === "subscription_cycle") continue;
      if (inv.billing_reason !== "subscription_update" && inv.id !== rec.invoice) return { ok: false, voided: 0 };
      acting.push(inv.id);
    }
    if (acting.length > VOIDS_AT_MOST) return { ok: false, voided: 0 };
    const last = list.body.data.at(-1);
    if (list.body.has_more !== true || !isObj(last) || typeof last.id !== "string") break;
    after = last.id;
  }
  let voided = 0;
  for (const id of acting) {
    const v = await voidChangeInvoice(deps, id);
    if (v === null || v.r === "paid") return { ok: false, voided };
    if (v.r === "void") voided += 1;
  }
  return { ok: true, voided, ...(paid === undefined ? {} : { paid }) };
}

/**
 * The owner's decision of 10 Dec 2026 (for the yearly move; extended to the monthly move by Ember under Alex's standing
 * permission, rework round 4 F7, so "shown = charged" holds for both): a change paid for more than confirmed has the difference added to
 * the customer's credit at Stripe (POST /v1/customers/<id>/balance_transactions, a negative amount), never more than the
 * measured difference, never over CREDIT_CAP, never twice: the customer's recent balance transactions are looked at
 * first for one of this change (metadata plan_change, the token), and the call carries an idempotency key of the
 * change's token. "credited", "over_cap" (only recorded), "failed" (tried again at the next clean-up), or "none" (no
 * difference, or credited before). At most two calls.
 */
export async function giveCredit(deps: Deps, workspaceId: string, rec: ChangeRecord, charged: number): Promise<"credited" | "over_cap" | "failed" | "none"> {
  const diff = charged - rec.due;
  if (diff <= 0 || rec.credited !== undefined) return "none";
  if (diff > CREDIT_CAP) return "over_cap";
  if (deps.stripe === undefined) return "failed";
  try {
    const seen = await deps.stripe.call("GET", `/v1/customers/${rec.customer}/balance_transactions`, [["limit", "20"]]);
    if (seen.status === 200 && isObj(seen.body) && Array.isArray(seen.body.data) && seen.body.data.some((t) => isObj(t) && isObj(t.metadata) && t.metadata.plan_change === rec.token)) return "credited";
    if (seen.status !== 200) return "failed";
    const a = await deps.stripe.call(
      "POST",
      `/v1/customers/${rec.customer}/balance_transactions`,
      [["amount", String(-diff)], ["currency", rec.cur], ["metadata[plan_change]", rec.token]],
      `plan_change_credit_${workspaceId}_${rec.token}`,
    );
    return a.status === 200 && isObj(a.body) && a.body.amount === -diff ? "credited" : "failed";
  } catch {
    return "failed";
  }
}

/** The outcome words and the record's fields for a credit's result (B). */
export function creditFields(result: "credited" | "over_cap" | "failed" | "none", diff: number): { more: Record<string, number>; rec: Partial<ChangeRecord> } {
  if (result === "credited") return { more: { credited: diff }, rec: { credited: diff, creditDue: undefined } };
  // Over the cap (merge gate B1): kept on the record, mailed to the operator, cleared only by `plan-change clear`.
  if (result === "over_cap") return { more: { credit_over_cap: 1 }, rec: { overDue: diff } };
  if (result === "failed") return { more: { credit_failed: 1 }, rec: { creditDue: diff } };
  return { more: {}, rec: {} };
}

/** What a clean-up needs to know of a subscription: its price and whether Stripe holds a pending update; null for no definite answer. */
export type SubFacts = { price: string | null; pending: boolean; latestInvoice?: string | null; status?: string | null; schedule?: string | null; cancelling?: boolean } | null;

/**
 * What a change's invoice shows of its payment (GET /v1/invoices/<id>, one call): what was paid, when it is the change's
 * (subscription_update) and paid; whether a credit note gives it all back (post_payment_credit_notes_amount, F2); null
 * for no definite answer.
 */
export async function invoicePaid(deps: Deps, invoice: string): Promise<{ paid: number | null; refunded: boolean } | null> {
  if (deps.stripe === undefined || !INVOICE.test(invoice)) return null;
  try {
    const g = await deps.stripe.call("GET", `/v1/invoices/${invoice}`);
    if (g.status === 404) return { paid: null, refunded: false };
    if (g.status !== 200 || !isObj(g.body) || g.body.id !== invoice) return null;
    const b = g.body;
    const amount = typeof b.amount_paid === "number" && Number.isSafeInteger(b.amount_paid) ? b.amount_paid : null;
    const credited = typeof b.post_payment_credit_notes_amount === "number" && Number.isSafeInteger(b.post_payment_credit_notes_amount) ? b.post_payment_credit_notes_amount : 0;
    const paid = b.status === "paid" && b.billing_reason === "subscription_update" ? amount : null;
    return { paid, refunded: b.status === "paid" && amount !== null && amount > 0 && credited >= amount };
  } catch {
    return null;
  }
}

function newNonce(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/**
 * Settles a change in hand that may have left something at Stripe (needsCleanUp). First it takes the change in hand
 * with a claim of its own (compare-and-set on `text`, a fresh nonce; S1), so no confirmation sent again can run beside
 * it; then it reads the change's own subscription again (`readSub(rec.sub)`, never the row's: S4), and only on that
 * fresh read decides:
 * - a credit still to give (B): given, once;
 * - the target's price: Stripe applied it. The change's own invoice, if not known paid, is voided or found paid first
 *   (M5); what was paid is known from the record or read from the invoice (M1); paid for more than confirmed is
 *   `differs` (and a yearly one credited, B); a payment after a refused card is `late`;
 * - money taken without the change (paid_unapplied): kept as it is until the price arrives (D1);
 * - a pending update: Stripe still holds the change: nothing is voided under it; the claim is given back;
 * - otherwise Stripe never applied it, or discarded it: the change's own invoice, and every open or draft invoice of
 *   its customer and subscription in its window, is voided. Found paid without the change: paid_unapplied (P1).
 * A clean-up with no definite answer counts a try; after STUCK_TRIES, or STUCK_AFTER_MS after the first claim, the
 * operator is told once (an outcome row `stuck`, a billing problem: M3). `room` (the sweep's budget) is asked for
 * CLEANUP_CALLS first; "skipped" when it has none.
 */
export async function cleanUp(depsIn: Deps, workspaceId: string, text: string, rec: ChangeRecord, readSub: (id: string, deps: Deps) => Promise<SubFacts>, by: Actor, room?: (cost: number) => boolean): Promise<{ result: "clean" | "pending" | "unknown" | "skipped"; text: string; calls: number }> {
  // Its calls are counted, so a request can tell whether it still has room after it (G4).
  let calls = 0;
  const deps = counting(depsIn, () => void (calls += 1));
  const out = (r: { result: "clean" | "pending" | "unknown" | "skipped"; text: string }) => ({ ...r, calls });
  if (room !== undefined && !room(CLEANUP_CALLS)) return out({ result: "skipped", text });
  const now = deps.now();
  const held: ChangeRecord = { ...rec, claim: newNonce(), claimed: now, checked: now, tries: (rec.tries ?? 0) + 1 };
  if ((await writeChange(deps, workspaceId, text, held)) === "lost") return out({ result: "unknown", text });
  const heldText = JSON.stringify(held);
  const write = async (next: ChangeRecord, outcome: string, more: Record<string, number> = {}) => {
    // A change that settles drops its try count and its stuck mark (merge gate B4).
    const { tries: _t, firstUnknown: _f, stuck: _s, ...clean } = next;
    const done = await writeChange(deps, workspaceId, heldText, clean, [outcomeRow(deps, workspaceId, by, rec, outcome, more)]);
    return out(done === "ok" ? { result: "clean", text: JSON.stringify(clean) } : { result: "unknown", text: heldText });
  };
  // The claim given back as it was, keeping when it was looked at.
  const giveBack = async (result: "clean" | "pending") => {
    const back: ChangeRecord = { ...rec, checked: now };
    return out((await writeChange(deps, workspaceId, heldText, back)) === "ok" ? { result, text: JSON.stringify(back) } : { result, text: heldText });
  };
  // No definite answer: the claim given back, a try counted from the first unknown result, and the operator told once
  // when it has lasted (M3, F6).
  const unknown = async () => {
    const firstUnknown = rec.firstUnknown ?? now;
    const tries = held.tries ?? 1;
    const lasting = now - firstUnknown >= STUCK_AFTER_MS || (tries >= STUCK_TRIES && now - firstUnknown >= STUCK_TRIES_SPAN_MS);
    const escalate = lasting && rec.stuck === undefined;
    const back: ChangeRecord = { ...rec, tries, firstUnknown, checked: now, ...(escalate || rec.stuck === 1 ? { stuck: 1 as const } : {}) };
    const done = await writeChange(deps, workspaceId, heldText, back, escalate ? [outcomeRow(deps, workspaceId, by, rec, "stuck")] : []);
    return out({ result: "unknown", text: done === "ok" ? JSON.stringify(back) : heldText });
  };
  // A credit still to give, on a change already made (B).
  if (rec.state === "changed" && rec.creditDue !== undefined) {
    const charged = rec.due + rec.creditDue;
    const c = await giveCredit(deps, workspaceId, { ...rec, credited: undefined }, charged);
    if (c !== "credited") return unknown();
    return write({ ...rec, credited: rec.creditDue, creditDue: undefined }, "credited", { credited: rec.creditDue });
  }
  const facts = await readSub(rec.sub, deps);
  if (facts === null) return unknown();
  if (facts.price !== null && facts.price === rec.price) {
    // What was paid, only from a payment Stripe shows (F4): the change's own invoice settled first (M5), or, with no
    // invoice known (a lost answer Stripe acted on, or a slow first sending: F3), the subscription's latest invoice when it
    // is the change's and paid. A voided or vanished invoice is no payment: no figure kept before is credited.
    let charged: number | undefined;
    if (rec.invoice !== undefined) {
      const v = await voidChangeInvoice(deps, rec.invoice);
      if (v === null) return unknown();
      if (v.r === "paid") charged = v.paid ?? rec.charged;
    } else if (facts.latestInvoice !== undefined && facts.latestInvoice !== null) {
      const paid = await invoicePaid(deps, facts.latestInvoice);
      if (paid === null) return unknown();
      if (paid.paid !== null) charged = paid.paid;
    }
    const diff = charged !== undefined ? charged - rec.due : 0;
    const credit = charged !== undefined ? await giveCredit(deps, workspaceId, rec, charged) : "none";
    const cf = creditFields(credit, diff);
    const flags = { ...(rec.state === "bank" ? { bank: 1 } : rec.state === "void_due" ? { late: 1 } : {}), ...(diff > 0 ? { differs: 1 } : {}), ...cf.more };
    return write({ ...decidedAs(rec, "changed"), ...(charged === undefined ? {} : { charged }), ...cf.rec }, "changed", flags);
  }
  // A change found failed or expired, looked at again for a slow first sending (F3): the price did not arrive; as it was.
  if (rec.state === "failed" || rec.state === "expired") return giveBack("clean");
  // Money taken without the change: kept until the price arrives (D1), or cleared when it was given back in full (F2).
  if (rec.state === "paid_unapplied") {
    if (rec.invoice !== undefined) {
      const paid = await invoicePaid(deps, rec.invoice);
      if (paid?.refunded === true) return write(decidedAs(rec, "refunded"), "refunded");
    }
    return giveBack("pending");
  }
  if (facts.pending) return giveBack("pending");
  let voided = 0;
  if (rec.invoice !== undefined) {
    const v = await voidChangeInvoice(deps, rec.invoice);
    if (v === null) return unknown();
    if (v.r === "paid") {
      console.error(PAID_UNAPPLIED);
      return write({ ...decidedAs(rec, "paid_unapplied"), ...(v.paid === undefined ? {} : { charged: v.paid }) }, "paid_unapplied");
    }
    if (v.r === "void") voided += 1;
  }
  const left = await voidLeftOpen(deps, rec);
  if (!left.ok) return unknown();
  voided += left.voided;
  // Found paid while the price did not change: money taken without the change, with its amount (B3).
  if (left.paid !== undefined) {
    console.error(PAID_UNAPPLIED);
    return write({ ...decidedAs(rec, "paid_unapplied"), invoice: left.paid.id, ...(left.paid.amount === null ? {} : { charged: left.paid.amount }), ...(left.paid.credit === null || left.paid.credit === 0 ? {} : { creditUsed: left.paid.credit }) }, "paid_unapplied", { ...(voided > 0 ? { voided } : {}), ...(left.paid.several ? { several: 1 } : {}), ...(left.paid.credit === null || left.paid.credit === 0 ? {} : { credit_used: left.paid.credit }) });
  }
  const lapsed = rec.state === "bank" || rec.state === "processing";
  return write(decidedAs(rec, lapsed ? "expired" : "failed"), lapsed ? "expired" : "cleaned_up", voided > 0 ? { voided } : {});
}

/** These deps with every database and Stripe call told to `tick`: what one clean-up spends. */
function counting(deps: Deps, tick: () => void): Deps {
  const db = deps.db;
  const stripe = deps.stripe;
  return {
    ...deps,
    db: { all: (q, p) => (tick(), db.all(q, p)), first: (q, p) => (tick(), db.first(q, p)), run: (q, p) => (tick(), db.run(q, p)), batch: (x) => (tick(), db.batch(x)) },
    ...(stripe === undefined ? {} : { stripe: { call: (m, path, f, k) => (tick(), stripe.call(m, path, f, k)) } }),
  };
}

/**
 * After Stripe's notice read the workspace's subscription back and stored it (src/billing.ts, readBackOwn), and in the
 * billing sweep's own step for open changes: a change in hand that may have left something at Stripe is settled from
 * Stripe's own facts (cleanUp, which reads the change's subscription again). One call when there is none; never throws,
 * never changes a notice's answer. "none" (nothing to settle), "settled", "pending", "unknown", or "skipped" (the
 * sweep's room had no place for it).
 */
export async function settleAfterNotice(deps: Deps, workspaceId: string, readSub: (id: string, deps: Deps) => Promise<SubFacts>, by: Actor, room?: (cost: number) => boolean): Promise<"none" | "settled" | "pending" | "unknown" | "skipped"> {
  try {
    if (room !== undefined && !room(1)) return "skipped";
    const read = await readChange(deps, workspaceId);
    if (read === "before" || read.text === null) return "none";
    // A move down (Plan 14 step 3): settled from the subscription's facts; the sweep also reads its schedule.
    const down = downOf(read.text);
    if (down !== null) {
      if (!DOWN_OPEN_STATES.includes(down.state) && !retriesRelease(down)) return "none";
      if (room !== undefined && !room(DOWN_SETTLE_CALLS)) return "skipped";
      const facts = await readSub(down.sub, deps);
      const r = await settleDown(deps, workspaceId, read.text, down, facts === null ? null : { price: facts.price, status: facts.status ?? null, schedule: facts.schedule ?? null, cancelling: facts.cancelling === true }, by, by === "sweep");
      return r;
    }
    const rec = recordOf(read.text);
    if (!needsCleanUp(rec, deps.now()) || claimBusy(rec, deps.now())) return "none";
    const done = await cleanUp(deps, workspaceId, read.text, rec, readSub, by, room);
    return done.result === "clean" ? "settled" : done.result;
  } catch {
    // The notice's own work is done; the change is settled at the next chance.
    return "unknown";
  }
}

/**
 * The SQL that finds workspaces whose change needs looking at (open, money taken without the change, a credit to give),
 * the one looked at longest ago first (`checked`: M6), and the one that clears a decided change after DECIDED_KEEP_MS (P3).
 * Fixed text.
 */
export const OPEN_CHANGES_SQL = `SELECT id FROM workspace WHERE plan_change IS NOT NULL AND (json_extract(plan_change, '$.state') IN (${[...OPEN_STATES, "paid_unapplied", ...DOWN_OPEN_STATES].map((s) => `'${s}'`).join(", ")}) OR ${RETRIES_RELEASE_SQL} OR json_extract(plan_change, '$.creditDue') IS NOT NULL OR (json_extract(plan_change, '$.state') IN ('failed', 'expired') AND json_extract(plan_change, '$.first') > ?)) ORDER BY coalesce(json_extract(plan_change, '$.checked'), json_extract(plan_change, '$.claimed'), json_extract(plan_change, '$.at')), id LIMIT ?`;
export const CLEAR_DECIDED_SQL = `UPDATE workspace SET plan_change = NULL WHERE plan_change IS NOT NULL AND json_extract(plan_change, '$.state') IN (${[...DECIDED_STATES, ...DOWN_DECIDED_STATES].map((s) => `'${s}'`).join(", ")}) AND NOT ${needsSql("plan_change", { retry: true })} AND json_extract(plan_change, '$.at') < ? AND (json_extract(plan_change, '$.dropped') IS NULL OR coalesce(json_extract(plan_change, '$.checked'), json_extract(plan_change, '$.at')) < ?)`;

/** The line when a change's invoice was found paid without Stripe changing the price. Fixed text: never an id or an amount. */
// Approved wording (Alex, 10 Dec 2026)
export const PAID_UNAPPLIED = "billing: a plan change's invoice was paid while the subscription's price did not change. Look at the workspace's subscription in Stripe and put it right by hand.";
