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
 * - unknown: Stripe gave no definite answer to the change; the same confirmation may be sent again (Stripe's
 *   idempotency key replays the first answer, so it is never made twice);
 * - changed: Stripe changed the subscription's price (paid, or nothing was due); the plan follows Stripe's notice;
 * - bank: the payment waits for the bank's approval on Stripe's page (`url`), until Stripe's pending update expires;
 * - failed: the card was refused and the change's invoice voided at Stripe;
 * - void_due: the card was refused and the void could not be confirmed yet: voided at the next chance;
 * - refused: the subscription or the amount changed since the preview; nothing was asked of Stripe to change;
 * - expired: the bank's approval never came; the pending update lapsed and its invoice was voided.
 */
export type ChangeState = "previewed" | "confirming" | "unknown" | "changed" | "bank" | "failed" | "void_due" | "refused" | "expired";

/** The change in hand, as workspace.plan_change holds it. Stripe's ids, the figures shown, and the state; never a card's details or an address. */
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
  /** The proration date (Stripe's seconds) the preview was worked out for: the change is made for the same moment. */
  pd: number;
  /** What Stripe's preview said is charged today, and its currency. */
  due: number;
  cur: string;
  /** When it was previewed, and when its confirmation was taken (ms). */
  at: number;
  claimed?: number;
  /** The change's invoice, Stripe's pending update's end (Stripe's seconds) and Stripe's page to finish the payment. */
  invoice?: string;
  expires?: number;
  url?: string;
};

const STATES: readonly ChangeState[] = ["previewed", "confirming", "unknown", "changed", "bank", "failed", "void_due", "refused", "expired"];
const TOKEN = /^[0-9a-f]{32}$/;
const PRICE = /^price_[A-Za-z0-9_]{1,250}$/;
const INVOICE = /^in_[A-Za-z0-9_]{1,250}$/;

/** The record a column's text holds, or null for none or for anything not of its shape (read as none, never trusted). */
export function recordOf(text: string | null): ChangeRecord | null {
  if (text === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (v === null || typeof v !== "object" || Array.isArray(v)) return null;
  const r = v as Record<string, unknown>;
  const whole = (x: unknown) => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;
  if (r.v !== 1 || typeof r.token !== "string" || !TOKEN.test(r.token) || !STATES.includes(r.state as ChangeState)) return null;
  if ((r.target !== "monthly" && r.target !== "yearly") || typeof r.price !== "string" || !PRICE.test(r.price) || typeof r.from !== "string" || !PRICE.test(r.from)) return null;
  if (typeof r.sub !== "string" || !/^sub_[A-Za-z0-9_]{1,250}$/.test(r.sub) || typeof r.item !== "string" || !/^si_[A-Za-z0-9_]{1,250}$/.test(r.item)) return null;
  if (!whole(r.pd) || !whole(r.due) || typeof r.cur !== "string" || !/^[a-z]{3}$/.test(r.cur) || !whole(r.at)) return null;
  if (r.claimed !== undefined && !whole(r.claimed)) return null;
  if (r.invoice !== undefined && (typeof r.invoice !== "string" || !INVOICE.test(r.invoice))) return null;
  if (r.expires !== undefined && !whole(r.expires)) return null;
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

/** The audit row of a change's outcome (`plan_change_outcome`): the account (null for Stripe's notice), the plan, and short words and numbers only. */
export function outcomeRow(deps: Deps, workspaceId: string, userId: string | null, rec: ChangeRecord, outcome: string, more: Record<string, number> = {}): Stmt {
  return auditStatement(deps, { event: "plan_change_outcome", userId, workspaceId, detail: { outcome, plan: rec.target, plan_was: "personal", ...more } }, { onlyAfterOneChange: true });
}

/** How long after Stripe's pending update ends the change's invoice is voided, so a payment finished at its last moment is never voided under it. */
export const EXPIRY_GRACE_MS = 60 * 60 * 1000;

/**
 * Voids a change's invoice at Stripe (POST /v1/invoices/<id>/void; on a refusal, GET /v1/invoices/<id> to see why):
 * "void" when Stripe says it is void (now or before), "paid" when it was paid, null when Stripe gave no definite
 * answer. At most two calls.
 */
export async function voidChangeInvoice(deps: Deps, invoice: string): Promise<"void" | "paid" | null> {
  if (deps.stripe === undefined || !INVOICE.test(invoice)) return null;
  try {
    const v = await deps.stripe.call("POST", `/v1/invoices/${invoice}/void`);
    if (v.status === 200 && isObj(v.body) && v.body.id === invoice && v.body.status === "void") return "void";
    const g = await deps.stripe.call("GET", `/v1/invoices/${invoice}`);
    if (g.status !== 200 || !isObj(g.body) || g.body.id !== invoice) return null;
    return g.body.status === "void" ? "void" : g.body.status === "paid" ? "paid" : null;
  } catch {
    return null;
  }
}

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);

/**
 * After Stripe's notice read the workspace's subscription back and stored it (src/billing.ts, readBackOwn): the
 * change in hand, if any, is settled with what Stripe now says. One call when there is none; never throws, never
 * changes the notice's answer.
 * - "bank" (or "void_due"), and the subscription now has the target's price: paid within Stripe's pending update's
 *   time, so Stripe applied it: "changed".
 * - "bank", past Stripe's pending update's end (with EXPIRY_GRACE_MS): its invoice is voided ("expired"), so it can
 *   no longer be paid without the change it was for. Found paid instead with the price not changed: a billing
 *   problem (`paid_unapplied`), money taken for a change Stripe did not make, for the admin to put right.
 * - "void_due": the void a refused card left to do is tried again.
 * Each write is a compare-and-set on the text read, with its outcome row; of two notices at once one writes.
 */
export async function settleAfterNotice(deps: Deps, workspaceId: string, price: string | null): Promise<void> {
  try {
    const read = await readChange(deps, workspaceId);
    if (read === "before") return;
    const rec = recordOf(read.text);
    if (rec === null) return;
    // Paid within Stripe's pending update's time (the bank approved, or a refused card's invoice paid after all): Stripe applied it.
    if ((rec.state === "bank" || rec.state === "void_due") && price !== null && price === rec.price) {
      await writeChange(deps, workspaceId, read.text, { ...rec, state: "changed" }, [outcomeRow(deps, workspaceId, null, rec, "changed", { bank: 1 })]);
      return;
    }
    const lapsed = rec.state === "bank" && rec.expires !== undefined && deps.now() > rec.expires * 1000 + EXPIRY_GRACE_MS;
    if ((!lapsed && rec.state !== "void_due") || rec.invoice === undefined) return;
    const voided = await voidChangeInvoice(deps, rec.invoice);
    if (voided === null) return;
    if (voided === "paid") {
      console.error(PAID_UNAPPLIED);
      await writeChange(deps, workspaceId, read.text, { ...rec, state: "failed" }, [outcomeRow(deps, workspaceId, null, rec, "paid_unapplied")]);
      return;
    }
    await writeChange(deps, workspaceId, read.text, { ...rec, state: rec.state === "bank" ? "expired" : "failed" }, [outcomeRow(deps, workspaceId, null, rec, rec.state === "bank" ? "expired" : "card_failed", { voided: 1 })]);
  } catch {
    // The notice's own work is done; the change is settled at the next chance.
  }
}

/** The line when a change's invoice was found paid after its pending update lapsed. Fixed text: never an id or an amount. */
// UNAPPROVED wording
export const PAID_UNAPPLIED = "billing: a plan change's invoice was paid after Stripe's pending update had lapsed, so the subscription's price did not change. Look at the workspace's subscription in Stripe and put it right by hand.";
