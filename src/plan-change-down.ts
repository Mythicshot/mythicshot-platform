// Changing plan, Plan 14 step 3: Mythicshot Essentials (yearly or monthly) to Mythicshot Personal, scheduled at Stripe
// for the end of the paid period, with undo. Nothing is charged and nothing changes now: Stripe holds a subscription
// schedule made from the subscription, whose second phase is the Personal price, so the move happens even if this site
// is down that day; on the day Stripe changes the price and charges the Personal year, and the plan here follows Stripe's
// notice as for every other change (src/billing.ts, storeSubscription). The record and its settling are in
// src/plan-change-down-rules.ts; the routes are step 2's (src/plan-change.ts: the preview and the confirmation dispatch
// here for {"plan": "personal"} and for a down record's token) plus POST /api/v1/billing/plan-change/undo. The helpers
// both steps share come in as a `Kit`, so this module does not import the routes.
//
// Stripe calls (each write with an idempotency key made of the workspace and the preview's token):
// 1. POST /v1/subscription_schedules, from_subscription=<sub>: a schedule of one phase, the current period on its price.
// 2. POST /v1/subscription_schedules/<id>: phases[0] restated (its price, quantity 1, its start as Stripe gave it, its
//    end at the period's end), phases[1] the Personal price, quantity 1, iterations 1, no proration; end_behavior
//    release (after its Personal year the subscription simply goes on, on the Personal price). Should Stripe refuse it,
//    the schedule of step 1 is released at once, so nothing is left at Stripe.
// 3. Undo: POST /v1/subscription_schedules/<id>/release: the subscription goes on as it is.
// What the sandbox confirmed and did not is in DOWN_CONFIRMED and DOWN_UNCONFIRMED below.
//
// Safety: the session's own workspace only (the undo's body is empty: any key is refused); one record per workspace
// (the step 2 column), taken in hand by compare-and-set with a fresh claim and its plan_change_requested row in one
// batch; a lost answer is busy 30 seconds and the same confirmation then replays Stripe's answers; nothing is charged by
// any call here. Audit rows: plan_change_requested, plan_change_outcome (scheduled, failed, refused, stripe_refused,
// and from the settling changed, schedule_gone, released), plan_change_undone; never a Stripe id.
import { auditStatement } from "./audit.ts";
import { closing, deletingAccount, refused, stripeUnavailable, subscriptionOf, type Subscription } from "./billing.ts";
import { PERSONAL_BYTES, type BillingRow, type PriceList } from "./billing-rules.ts";
import { allowanceOf } from "./billing-rules.ts";
import { DOWN_CLAIM_STALE_MS, DOWN_CLOSE_MS, DOWN_DECIDED_STATES, checkDay, scheduledOf, downBusy, downNext, downNonce, downOf, downOutcomeRow, downResendable, needsPersonOrRetry, releaseKey, releaseSchedule, scheduleIsTheMove, settleDown, writeDown, type DownOutcome, type DownRecord } from "./plan-change-down-rules.ts";
import { isNotNullViolation, type Deps } from "./ports.ts";
import { formatBytes, usageOf } from "./usage.ts";

/**
 * What the sandbox confirmed (see also j-m below, the second trial of 2026-12-11). The trial of 2026-12-09 (test mode, an Essentials monthly subscription): a schedule made
 * from the subscription, a move to Personal scheduled for the period's end with nothing charged meanwhile, and releasing
 * the schedule removing it cleanly. The trial of the scheduled move, 2026-12-11 (API 2026-11-18.endive, a test clock,
 * this module's own calls; the vault note "Plan 14 - Changing plan"):
 * - a. phases[n][iterations] is refused ("Received unknown parameter: phases[iterations]"); phases[1][duration][interval]
 *   year with interval_count 1 is taken;
 * - b. from monthly Essentials with phases[1][billing_cycle_anchor]=phase_start, the day makes one invoice of exactly the
 *   Personal price, one line, paid, its period that day plus a year, the subscription's anchor that day (without the
 *   reset, from monthly, nothing is charged and the period is stretched from the old anchor); POST
 *   /v1/invoices/create_preview with the subscription alone, while scheduled, answers that invoice's total;
 * - c. that invoice's billing_reason is subscription_update, and it names the subscription under parent.subscription_details;
 * - d. automatic_tax stays enabled in both phases as returned, and on the day's invoice (status complete);
 * - e. at the changeover the schedule keeps its two phases and their dates, its current_phase becomes the Personal one
 *   together with the subscription's price, the subscription keeps naming the schedule, and the schedule stays active;
 * - f. releasing during the Personal phase answers released: the subscription stays on Personal, nothing is charged;
 * - g. the create answer's phase 0 ends at the item's current_period_end, starts at the period's start, and carries
 *   automatic_tax {enabled, liability: stripe}, discounts [], default_tax_rates [], metadata {}, its price as a string;
 * - h. cancel_at_period_end set through the API on a subscription a schedule manages is refused (400: update the
 *   schedule instead);
 * - i. a plain subscription update needs billing_cycle_anchor[type]=now (the object form);
 * - j. from YEARLY Essentials with the same call: on the day exactly one paid subscription_update invoice, subtotal =
 *   total = the Personal price, one line, no Essentials renewal; the period a year from that day, the anchor that day;
 *   the schedule two phases, active, its current phase the Personal one;
 * - k. create_preview with the subscription alone while that schedule stands: subtotal = total = the Personal price, one
 *   line on the Personal price with parent.subscription_item_details.proration false, its `created` the day's moment;
 * - l. a preview with billing_cycle_anchor[type]=now: its `created` is Stripe's current time;
 * - m. a preview with a proration_date before the current period's start is refused.
 * From monthly Essentials and from yearly Essentials alike (b, j).
 */
export const DOWN_CONFIRMED = {
  createFrom: "from_subscription",
  release: "release",
  phaseDuration: "phases[1][duration][interval]=year, [interval_count]=1",
  anchorReset: "phases[1][billing_cycle_anchor]=phase_start (from monthly or yearly Essentials)",
  yearlyToPersonal: "yearly Essentials to Personal with the anchor reset",
  dayInvoice: "from monthly or yearly Essentials: one paid subscription_update invoice of exactly the Personal price",
  dayPreview: "create_preview with the subscription alone while scheduled: the day's invoice, created at the day's moment",
  automaticTax: "phases[n][automatic_tax][enabled]=true",
  phaseMovesWithPrice: "current_phase and the item's price change together; two phases kept; schedule active",
  subscriptionNamesSchedule: "subscription.schedule while attached",
  releaseInPersonalPhase: "release after the changeover: Personal kept, nothing charged",
  cancelRefusedWhileScheduled: "cancel_at_period_end refused while a schedule manages the subscription",
  // Confirmed after the second trial (2026-12-11): the site's own schedule reads back phases[1].billing_cycle_anchor
  // "phase_start" (phase 0's null) in the update's answer, on GET and in the list; phase items' price and `subscription`
  // are string ids on GET; invoice lists carry lines.data with has_more false for these invoices.
  readBack: "phases[1].billing_cycle_anchor phase_start read back; string ids; invoice lines listed",
} as const;

/** Every entry is UNCONFIRMED in the sandbox; beside each, what happens if it is false, and whether that is safe for money. */
export const DOWN_UNCONFIRMED = {
  // UNCONFIRMED in the sandbox: what deleting a subscription through the API does to an attached schedule. A delete
  // releases any schedule on the subscription first, so it does not depend on it.
  cancelWithScheduleByApi: "DELETE /v1/subscriptions with a schedule attached",
  // UNCONFIRMED in the sandbox, MUST be checked before switch-on: what Stripe's own customer page does with a
  // subscription a schedule manages (cancel, card change): the API refuses cancel_at_period_end then (h), the page may
  // too, or may not offer it. The settling releases the schedule once it sees the subscription cancelling, so the
  // cancellation governs.
  portalWithSchedule: "Stripe's customer page (cancel, card change) with a schedule attached",
  // UNCONFIRMED in the sandbox: that the create answer's phase 0 carries a subscription's discounts and metadata when it
  // has some (the trial's had none: g), and that restating them (phases[0][discounts][i] with one of discount, coupon or
  // promotion_code; phases[0][metadata][key]) keeps them; default tax rates are not restated, automatic tax being on. If
  // Stripe refused the form, the schedule is released (safe); if it dropped one silently, the Personal year could be
  // charged without a discount the customer had on Essentials: not a double charge, but to check.
  restated: "a discount carried through the phases",
  // UNCONFIRMED in the sandbox: anything that needs another card (a failed charge on the day, a bank approval). The
  // plan follows Stripe's notice; a failed charge is the ordinary past due.
  otherCard: "the day's charge failing or needing the bank",
  // UNCONFIRMED in the sandbox: whether the seller-of-record arrangement (Managed Payments) allows schedules beyond what
  // the trials showed. Should it refuse, every refusal is recorded and nothing is charged. Safe.
  managedPaymentsSchedules: "schedules under the seller-of-record arrangement",
  // UNCONFIRMED, MUST be checked before selling in more than one currency (not before switch-on: USD only today): a
  // customer billed in another currency (the price's currency_options) would have a day's invoice in that currency and
  // amount, never the Personal price as the site knows it, so the day check would refuse every move down. Safe (refused),
  // but no move down for such customers.
  otherCurrency: "a customer billed through currency_options",
} as const;

/** The approved mockup's words for the move down (render.mjs: the confirmation step, the warning, the Billing card's scheduled line and its undo). */
// Approved wording (Alex, mockup of 30 Nov 2026)
export const DOWN_WORDS = {
  title: "Move to Mythicshot Personal",
  keepUntil: "You keep Mythicshot Essentials until",
  thenPersonal: "Then Mythicshot Personal, one year",
  chargedToday: "Charged today",
  footBefore: "Nothing is sent back for the time already paid. You can undo this until ",
  stop: ".",
  goBefore: "Change on ",
  warnUsing: "You are using ",
  // The mockup's "1 GB" is the allowance after the move, written by formatBytes (rework 2 P10: the real figure when it is
  // not 1 GB). Approved wording (Ember for Alex, 11 Dec 2026) (the sentence with another figure)
  warnHas: " and Mythicshot Personal has ",
  warnRest: ". Nothing is deleted, but new uploads are refused until you make room.",
  changesTo: "Changes to ",
  on: " on ",
  undo: "Keep my current plan",
  kept: "You keep your current plan.",
  // Approved wording (Ember for Alex, 11 Dec 2026) (rework 17: a move dropped without the customer's undo)
  dropped: "Your move to Mythicshot Personal is no longer scheduled. Your plan stays as it is.",
  // Approved wording (Ember for Alex, 11 Dec 2026) (rework 2 P2: the undo's refusals on the card)
  tooLate: "It is too late to undo this here: your plan is changing to Mythicshot Personal now.",
  notScheduled: "No move to Mythicshot Personal is scheduled any more. Your plan stays as it is.",
  undoUnavailable: "We could not undo this here. We have been told and are looking into it.",
  noAnswer: "Stripe did not answer in time. Press the button again.",
  // Approved wording (Ember for Alex, 11 Dec 2026) (rework 3 item 17: the undo while another request changes the plan)
  busy: "This is already being changed. Try again in a minute.",
  // Approved wording (Ember for Alex, 11 Dec 2026) (round 5 R5: a move whose schedule was edited in Stripe)
  checking: "Your move to Mythicshot Personal is being checked. We have been told and are looking into it.",
} as const;

/** The helpers of src/plan-change.ts both steps share. */
export type Kit = {
  money: (amount: number, currency: string) => string;
  day: (ms: number) => string;
  json: (status: number, body: unknown) => Response;
  newToken: () => string;
  notOffered: () => Response;
  staleToken: () => Response;
  changedSince: () => Response;
  busy: () => Response;
  noAnswer: () => Response;
  /** The settling of a stale claim, as Stripe's notice settles (rework 6): the column's text after it, or null for no definite answer. */
  settle: (deps: Deps, ws: string, userId: string) => Promise<string | null>;
};

export type DownScreen = { title: string; lines: [string, string][]; total: [string, string]; foot: string; go: string; warn: string | null };

/**
 * The confirmation step for a move down: the mockup's lines (Essentials kept until the period's end, then the Personal
 * year at Stripe's price), nothing charged today, and the warning when the workspace holds more than Personal's allowance.
 */
export function downScreen(o: { ends: number; amount: number; cur: string; used: number; allowance: number | null }, kit: Pick<Kit, "money" | "day"> = defaultKit): DownScreen {
  const w = DOWN_WORDS;
  const date = kit.day(o.ends);
  return {
    title: w.title,
    lines: [
      [w.keepUntil, date],
      [w.thenPersonal, kit.money(o.amount, o.cur)],
    ],
    total: [w.chargedToday, kit.money(0, o.cur)],
    foot: `${w.footBefore}${date}${w.stop}`,
    go: `${w.goBefore}${date}`,
    warn: o.allowance !== null && o.used > o.allowance ? `${w.warnUsing}${formatBytes(o.used)}${w.warnHas}${formatBytes(o.allowance)}${w.warnRest}` : null,
  };
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const defaultKit = {
  money: (n: number, cur: string) => new Intl.NumberFormat("en-US", { style: "currency", currency: cur.toUpperCase() }).format(n / 100),
  day: (ms: number) => {
    const d = new Date(ms);
    return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  },
};

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => v !== null && typeof v === "object" && !Array.isArray(v);
const SCHED = /^sub_sched_[A-Za-z0-9_]{1,250}$/;

/** GET /v1/subscriptions/<id> (one call): the subscription, "missing" (404), or null for no definite answer. */
export async function readSubscription(deps: Deps, id: string): Promise<Subscription | "missing" | null> {
  if (deps.stripe === undefined || !/^sub_[A-Za-z0-9_]{1,250}$/.test(id)) return null;
  try {
    const a = await deps.stripe.call("GET", `/v1/subscriptions/${id}`);
    if (a.status === 404) return "missing";
    return a.status === 200 && isObj(a.body) ? subscriptionOf(a.body, id) : null;
  } catch {
    return null;
  }
}

/** Whether a subscription read now may have a move down scheduled on it: the record's own, active, on `from`, with no schedule, pending update or cancellation. */
function downChangeable(s: Subscription, row: Pick<BillingRow, "customer" | "subscription">, from: string): boolean {
  return s.customer === row.customer && s.id === row.subscription && s.status === "active" && s.price === from && !s.pending && s.schedule === null && s.cancelAt === null && s.cancelAtPeriodEnd === 0 && s.periodEnd !== null;
}
/** The same subscription, still as the move needs it, whatever its schedule: active, on `from`, not cancelling, the same period's end (rework 12). */
function stillAsPreviewed(s: Subscription, rec: DownRecord): boolean {
  return s.customer === rec.customer && s.id === rec.sub && s.status === "active" && s.price === rec.from && !s.pending && s.cancelAt === null && s.cancelAtPeriodEnd === 0 && s.periodEnd === rec.ends;
}

/** How long a preview of a move down may be confirmed (as step 2's). */
const DOWN_PREVIEW_LIFE_MS = 15 * 60 * 1000;

/**
 * The preview of a move down ({"plan": "personal"}), for an Essentials subscriber the moves allow. Reads the
 * subscription (one call) and the workspace's use, keeps the record (compare-and-set on `text`) and answers the screen
 * with `ends`, the moment of the move, so the page writes its days in the viewer's own time (rework M1). No Stripe
 * preview: nothing is charged now. A subscription that names a schedule this site did not make is not offered, and the
 * record says so, so the state answer stops offering it (rework 16).
 */
export async function downPreview(deps: Deps, kit: Kit, ws: string, row: BillingRow, prices: PriceList, text: string | null): Promise<Response> {
  const personal = prices.prices.personal;
  if (row.subscription === null || row.customer === null || (row.plan !== "monthly" && row.plan !== "yearly")) return kit.notOffered();
  if (personal === undefined || personal.amount === null || personal.currency === null) return kit.notOffered();
  const s = await readSubscription(deps, row.subscription);
  if (s === null || s === "missing") return stripeUnavailable();
  if (s.price === null || s.periodEnd === null) return kit.notOffered();
  const base: DownRecord = { v: 1, kind: "down", token: kit.newToken(), state: "down_previewed", plan_was: row.plan, sub: row.subscription, customer: row.customer, from: s.price, to: personal.id, ends: s.periodEnd, amount: personal.amount, cur: personal.currency, at: deps.now() };
  if (s.schedule !== null) {
    // Kept for the operator only over a record nothing depends on (rework 3 item 6): none, a preview, or a decided record
    // with no flag; any other is left as it is and the refusal answered.
    const old = downOf(text);
    const free = text === null || old?.state === "down_previewed" || (old !== null && DOWN_DECIDED_STATES.includes(old.state) && !needsPersonOrRetry(text) && old.dropped !== 1);
    if (free) await writeDown(deps, ws, text, { ...base, state: "down_refused", foreign: 1 }).catch(() => "lost");
    return kit.notOffered();
  }
  if (!downChangeable(s, row, s.price) || s.price === personal.id) return kit.notOffered();
  // Not this close to the day (sandbox fixes rework 3 item 1).
  if (s.periodEnd! - deps.now() < DOWN_CLOSE_MS) return kit.notOffered();
  const usage = await usageOf(deps, ws);
  if ((await writeDown(deps, ws, text, base)) === "lost") return kit.busy();
  // The allowance after the move, by the storage rule (an allowance of the workspace's own, or an exempt one, is kept):
  // warned only when the move lowers it below what is used (rework 13).
  const after = allowanceOf({ ...row, plan: "personal" }, deps.config.storageAllowanceBytes ?? null, deps.now());
  const lowers = after !== null && (usage.allowance === null || after < usage.allowance);
  return kit.json(200, { token: base.token, plan: "personal", ends: base.ends, ...downScreen({ ends: base.ends, amount: base.amount, cur: base.cur, used: usage.used, allowance: lowers ? after : null }, kit) });
}

const idOf = (v: unknown): string | null => (typeof v === "string" ? v : isObj(v) && typeof v.id === "string" ? v.id : null);
const ID = /^[A-Za-z0-9_]{1,250}$/;
/**
 * What the create answer's phase 0 carries beyond its price and dates, as the update restates it (rework 7): its
 * discounts (coupon, discount or promotion code), its default tax rates (also on the Personal phase) and its metadata.
 * Anything not of the expected shape is left out.
 */
function restatedOf(phase: unknown): [string, string][] {
  if (!isObj(phase)) return [];
  const out: [string, string][] = [];
  const discounts = Array.isArray(phase.discounts) ? phase.discounts : [];
  let n = 0;
  for (const d of discounts) {
    // Exactly one of the three per entry, the discount itself first (rework 2 S7).
    for (const k of ["discount", "coupon", "promotion_code"] as const) {
      const v = isObj(d) ? idOf(d[k]) : null;
      if (v !== null && ID.test(v)) {
        out.push([`phases[0][discounts][${n}][${k}]`, v]);
        n += 1;
        break;
      }
    }
  }
  // Default tax rates are not restated: automatic tax is on in both phases (Stripe's tax as seller of record), and
  // Stripe does not take tax rates beside it (rework 2 S7).
  if (isObj(phase.metadata)) for (const [k, v] of Object.entries(phase.metadata)) if (/^[A-Za-z0-9_.-]{1,40}$/.test(k) && typeof v === "string" && v.length <= 500) out.push([`phases[0][metadata][${k}]`, v]);
  return out;
}

/**
 * The confirmation of a move down (the preview's token). Takes the change in hand (compare-and-set, a fresh nonce, with
 * its plan_change_requested row), reads the subscription again (it must be as previewed; on a confirmation sent again
 * that already made its schedule, still active, not cancelling, the same period: rework 12), makes the schedule, keeps
 * its id at once, sets its phases, and answers {"outcome": "scheduled", "plan": "personal", "at": <ms>}. A lost answer
 * leaves down_scheduling: the same confirmation sent again from 30 seconds to 5 minutes after its last claim replays
 * Stripe's answers (the same keys), never a second schedule; after that only the settling acts (rework M4), and a new
 * preview gives a new token (rework M3: Stripe replays a saved 500 for its key).
 */
export async function downConfirm(deps: Deps, kit: Kit, ws: string, userId: string, row: BillingRow, text: string, rec: DownRecord): Promise<Response> {
  const now = deps.now();
  const scheduledAnswer = () => kit.json(200, { outcome: "scheduled", plan: "personal", at: rec.ends });
  // Scheduled: the same answer to a repeat whenever the card shows the scheduled line (rework 4 item 1), held from an undo
  // included (it shows the date); a token of the past only when the card shows no date (edited in Stripe, being checked,
  // or past its moment). Undone, done or gone since: below, a token of the past.
  if (rec.state === "down_scheduled") return scheduledOf(text, now) !== null ? scheduledAnswer() : kit.staleToken();
  // An undo in hand (rework 4 item 9); once its claim is stale, a token of the past (round 5, money 7).
  if (rec.state === "down_releasing") return downBusy(rec, now) ? kit.busy() : kit.staleToken();
  if (rec.state === "down_refused") return kit.changedSince();
  if (rec.state === "down_failed") return stripeUnavailable();
  if (rec.state !== "down_previewed" && rec.state !== "down_scheduling") return kit.staleToken();
  const again = rec.state === "down_scheduling";
  if (again) {
    const r = downResendable(rec, now);
    if (r === "busy") return kit.busy();
    if (r === "stale" || (rec.first ?? 0) <= now - DOWN_PREVIEW_LIFE_MS) return kit.staleToken();
  } else if (rec.at <= now - DOWN_PREVIEW_LIFE_MS) return kit.staleToken();
  if (row.subscription !== rec.sub || row.plan !== rec.plan_was) return kit.notOffered();
  // An older preview confirmed this close to the day schedules nothing (sandbox fixes rework 3 item 1).
  if (!again && rec.ends - now < DOWN_CLOSE_MS) return kit.notOffered();
  const claimed: DownRecord = downNext(rec, { state: "down_scheduling", claim: downNonce(), claimed: now, first: rec.first ?? now });
  try {
    await deps.db.batch([
      { sql: "UPDATE workspace SET plan_change = ? WHERE id = ? AND plan_change IS ?", params: [JSON.stringify(claimed), ws, text] },
      auditStatement(deps, { event: "plan_change_requested", userId, workspaceId: ws, detail: { plan: "personal", plan_was: rec.plan_was, amount: 0, currency: rec.cur, ...(again ? { again: 1 } : {}) } }, { onlyAfterOneChange: true }),
    ]);
  } catch (err) {
    if (isNotNullViolation(err)) return kit.busy();
    throw err;
  }
  let held = JSON.stringify(claimed);
  let cur = claimed;
  // True when the write landed (sandbox fixes rework 3): an answer that asserts a state is given only then.
  const finish = async (state: DownRecord["state"], outcome: DownOutcome, more: Partial<DownRecord> = {}): Promise<boolean> =>
    (await writeDown(deps, ws, held, downNext(cur, { ...more, state }), [downOutcomeRow(deps, ws, userId, rec, outcome)]).catch(() => "lost" as const)) === "ok";
  // Scheduled only once the day's amount matched the Personal price shown (sandbox fixes rework 1 M1): another amount
  // releases the schedule and answers that the amount changed; no definite answer leaves the claim for a resend or the
  // settling, which runs the same check.
  const checkedAnswer = async (id: string): Promise<Response> => {
    const day = await checkDay(deps, rec);
    if (day === null) return lost();
    if (day === "differs") return releaseAnd(id, "down_refused", "refused", kit.changedSince);
    // A definite refusal of the preview (no Invoices permission): never a live schedule left behind (rework 2 m-B 1).
    if (day !== "match") {
      await refused(deps, "plan_change_day", `status_${day.refused}`, ws);
      return releaseAnd(id, "down_failed", "stripe_refused", stripeUnavailable);
    }
    // "Scheduled" only when that write landed; else no answer, and the resend or the settling finishes it.
    if (!(await finish("down_scheduled", "scheduled", { dayChecked: 1 }))) return lost();
    return scheduledAnswer();
  };
  // No definite answer: the claim stays (down_scheduling, with the schedule's id if known); sent again, or settled.
  const lost = () => kit.noAnswer();
  const releaseAnd = async (id: string, state: DownRecord["state"], outcome: DownOutcome, answer: () => Response): Promise<Response> => {
    const r = await releaseSchedule(deps, id, releaseKey(ws, cur));
    if (r === null) return lost();
    await finish(state, outcome);
    return answer();
  };
  const s = await readSubscription(deps, rec.sub);
  if (s === null || s === "missing") return lost();
  // A confirmation sent again whose first sending made the schedule: the subscription names it (or the record does).
  const ours = again && s.schedule !== null && (cur.schedule === undefined || s.schedule === cur.schedule);
  if (ours && !stillAsPreviewed(s, rec)) {
    // Changed since (cancelling, past due, another period): its own schedule released, never phases set on it.
    if (cur.schedule !== undefined) return releaseAnd(cur.schedule, "down_refused", "refused", kit.changedSince);
    return lost();
  }
  if (!ours && !(downChangeable(s, row, rec.from) && s.periodEnd === rec.ends)) {
    // Sent again and the subscription names a schedule the record does not: left to the settling, never released blind.
    if (again && s.schedule !== null) return lost();
    await finish("down_refused", "refused");
    return kit.changedSince();
  }
  if (await closing(deps, ws, userId)) {
    if (cur.schedule !== undefined) return releaseAnd(cur.schedule, "down_refused", "refused", deletingAccount);
    if (!again) {
      await finish("down_refused", "refused");
      return deletingAccount();
    }
    return lost();
  }
  const stripe = deps.stripe!;
  // 1. The schedule, from the subscription (the same key on a resend: Stripe replays its first answer).
  let a;
  try {
    a = await stripe.call("POST", "/v1/subscription_schedules", [["from_subscription", rec.sub]], `plan_change_schedule_${ws}_${rec.token}`);
  } catch {
    return lost();
  }
  if (a.status !== 200 || !isObj(a.body) || typeof a.body.id !== "string" || !SCHED.test(a.body.id)) {
    if (a.status === 400 || a.status === 403 || a.status === 404) {
      await refused(deps, "plan_change_schedule", `status_${a.status}`, ws);
      await finish("down_failed", "stripe_refused");
      return stripeUnavailable();
    }
    return lost();
  }
  const scheduleId = a.body.id;
  const phases = Array.isArray(a.body.phases) ? a.body.phases : [];
  const start = isObj(phases[0]) && typeof phases[0].start_date === "number" && Number.isSafeInteger(phases[0].start_date) ? phases[0].start_date : null;
  // Kept at once, so whatever happens next the schedule is known and can be released.
  if (cur.schedule !== scheduleId) {
    const next: DownRecord = downNext(cur, { schedule: scheduleId });
    if ((await writeDown(deps, ws, held, next).catch(() => "lost" as const)) !== "ok") return lost();
    held = JSON.stringify(next);
    cur = next;
  }
  // Already the move (a replayed create of a schedule whose phases were set): the check, then done.
  if (scheduleIsTheMove(a.body, rec)) return checkedAnswer(scheduleId);
  if (start === null) {
    await refused(deps, "plan_change_schedule", "phases", ws);
    return releaseAnd(scheduleId, "down_failed", "stripe_refused", stripeUnavailable);
  }
  // 2. Its phases: the current one restated up to the period's end (with what the creation answered it carries), then the Personal year.
  let u;
  try {
    u = await stripe.call(
      "POST",
      `/v1/subscription_schedules/${scheduleId}`,
      [
        ["phases[0][items][0][price]", rec.from],
        ["phases[0][items][0][quantity]", "1"],
        ["phases[0][start_date]", String(start)],
        ["phases[0][end_date]", String(Math.floor(rec.ends / 1000))],
        ["phases[0][automatic_tax][enabled]", "true"],
        ["phases[1][items][0][price]", rec.to],
        ["phases[1][items][0][quantity]", "1"],
        // As the sandbox took it (2026-12-11): a duration of one year (iterations is refused), and the billing date reset
        // at the Personal phase's start, so the day charges exactly the Personal price for a year from then.
        ["phases[1][duration][interval]", "year"],
        ["phases[1][duration][interval_count]", "1"],
        ["phases[1][billing_cycle_anchor]", "phase_start"],
        ["phases[1][proration_behavior]", "none"],
        ["phases[1][automatic_tax][enabled]", "true"],
        ...restatedOf(phases[0]),
        ["end_behavior", "release"],
      ],
      `plan_change_phases_${ws}_${rec.token}`,
    );
  } catch {
    return lost();
  }
  // The money check (sandbox fixes 4): Stripe's preview of the day's invoice (checkDay).
  if (u.status === 200 && isObj(u.body) && scheduleIsTheMove(u.body, rec)) return checkedAnswer(scheduleId);
  if (u.status >= 500 || u.status === 409 || u.status === 429 || (u.status === 200 && !isObj(u.body))) return lost();
  // Refused, or an answer that is not the move: the schedule made a moment ago is released, so nothing is left at Stripe.
  await refused(deps, "plan_change_schedule", u.status === 200 ? "phases" : `status_${u.status}`, ws);
  return releaseAnd(scheduleId, "down_failed", "stripe_refused", stripeUnavailable);
}

/**
 * "Keep my current plan" (POST …/plan-change/undo, an empty body). Every write goes through downNext (rework 3 item 0).
 * A claim gone stale is settled first (rework 6); a settler's fresh claim, or a confirmation's or an undo's, answers busy
 * (rework 3 item 9), with an undo whose answer was lost pressed again from 30 seconds. Then, from the subscription read
 * now (one call): at or after the move's moment, or with the Personal price on it, the undo is refused (409
 * plan_change_too_late; the move written done, undo_late when this undo was open: item 11). An undo found applied is
 * kept (S4). Our schedule attached on another price is 409 plan_change_undo_unavailable, stuck from the undo, with its
 * outcome row (M2). Else the claim, the release (its key carries the claim), and the read after: "kept" only on the old
 * price with no schedule, with a plan_change_undone row.
 */
export async function downUndo(deps: Deps, kit: Kit, ws: string, userId: string, text0: string | null): Promise<Response> {
  let text = text0;
  let rec = downOf(text);
  let now = deps.now();
  const tooLate = () => kit.json(409, { error: "plan_change_too_late", detail: "the move to Mythicshot Personal has taken effect or is taking effect now; it can no longer be undone here" });
  const unavailable = () => kit.json(409, { error: "plan_change_undo_unavailable", detail: "the move to Mythicshot Personal cannot be undone here; the operator is told" });
  const shown = (r: DownRecord | null) => r !== null && (r.state === "down_scheduled" || r.state === "down_releasing" || (r.state === "down_scheduling" && r.schedule !== undefined));
  if (!shown(rec)) return notScheduled(kit);
  // Waiting for a person (rework 2 P1): nothing more is tried here.
  if (rec!.stuck === 1) return unavailable();
  // A settler acting now (rework 3 item 9).
  if (rec!.settling === 1 && (rec!.claimed ?? 0) > now - DOWN_CLAIM_STALE_MS) return kit.busy();
  // A confirmation or an undo still in hand: wait; an undo whose answer was lost may be pressed again from 30 seconds.
  if (rec!.state !== "down_scheduled" && downBusy(rec!, now)) {
    if (!(rec!.state === "down_releasing" && downResendable(rec!, now) === "now")) return kit.busy();
  } else if (rec!.state !== "down_scheduled") {
    // Stale: settled first, under the settling's own claim.
    const after = await kit.settle(deps, ws, userId);
    if (after === null) return kit.noAnswer();
    text = after;
    rec = downOf(text);
    now = deps.now();
    if (rec === null) return notScheduled(kit);
    if (rec.state === "down_released" || rec.state === "down_failed" || rec.state === "down_gone") return keptIfSo(deps, kit, rec);
    if (rec.state === "down_done") return tooLate();
    if (rec.state !== "down_scheduled") return kit.noAnswer();
  }
  const r0 = rec!;
  if (r0.schedule === undefined) return notScheduled(kit);
  if (now >= r0.ends) return tooLate();
  const s = await readSubscription(deps, r0.sub);
  if (s === null) return kit.noAnswer();
  const facts = s === "missing" ? { price: null, status: "canceled", schedule: null, cancelling: false } : { price: s.price, status: s.status, schedule: s.schedule, cancelling: s.cancelAt !== null || s.cancelAtPeriodEnd === 1 };
  // The Personal price already on: done; when this undo was open (a resend), undo_late and stuck (item 11). The undo
  // holds the claim, so the settling runs as its owner.
  if (facts.price === r0.to) {
    // Under a claim of its own, so a first undo still in flight is never overtaken (rework 4 item 8).
    const mine = downNext(r0, { claim: downNonce(), claimed: now });
    if ((await writeDown(deps, ws, text, mine).catch(() => "lost" as const)) !== "ok") return kit.busy();
    await settleDown(deps, ws, JSON.stringify(mine), mine, facts, userId, false, true).catch(() => "unknown");
    return tooLate();
  }
  // An undo that landed at Stripe and whose answer was lost: found on the old price with no schedule, it is kept (rework 2 S4).
  if (r0.state === "down_releasing" && facts.price === r0.from && facts.schedule === null && (facts.status === "active" || facts.status === "past_due")) {
    const fresh = downNext(r0, { claim: downNonce(), claimed: now });
    if ((await writeDown(deps, ws, text, fresh)) === "lost") return kit.busy();
    await writeDown(deps, ws, JSON.stringify(fresh), downNext(fresh, { state: "down_released", checked: now }), [auditStatement(deps, { event: "plan_change_undone", userId, workspaceId: ws, detail: { plan: "personal", plan_was: r0.plan_was, by: "account" } }, { onlyAfterOneChange: true })]);
    return kit.json(200, { outcome: "kept" });
  }
  // Our schedule attached but the price neither the old one nor Personal (changed in Stripe): nothing released here; the
  // record is for a person (stuck from the undo, with its outcome row: rework 3 M2), and the card stops offering the undo.
  // Also another schedule on the subscription: it may still move the plan (rework 4 item 4), held from foreign. Said
  // unavailable only when the stuck write and its outcome row landed (rework 4 MAJOR); else no answer.
  const another = facts.schedule !== null && facts.schedule !== r0.schedule;
  // Our schedule still on it while the subscription is not active or past due: it may still act; held too (rework 4 audit).
  const oursBadStatus = facts.schedule === r0.schedule && facts.status !== "active" && facts.status !== "past_due";
  if ((facts.schedule === r0.schedule && facts.price !== r0.from) || another || oursBadStatus) {
    const marked = downNext(r0, { stuck: 1, stuckFrom: another ? "foreign" : "undo", ...(another ? { foreign: 1 as const } : {}), checked: now });
    if ((await writeDown(deps, ws, text, marked, [downOutcomeRow(deps, ws, userId, r0, "undo_unavailable")]).catch(() => "lost" as const)) !== "ok") return kit.noAnswer();
    return unavailable();
  }
  // A past-due subscription may undo too (rework 2 P1); anything else that is not the move any more is settled.
  if (facts.price !== r0.from || facts.schedule !== r0.schedule || (facts.status !== "active" && facts.status !== "past_due")) {
    if (r0.state === "down_scheduled") await settleDown(deps, ws, text!, r0, facts, userId, false).catch(() => "unknown");
    return notScheduled(kit);
  }
  const claimed = downNext(r0, { state: "down_releasing", claim: downNonce(), claimed: now, ufirst: r0.ufirst ?? now });
  if ((await writeDown(deps, ws, text, claimed)) === "lost") return kit.busy();
  const held = JSON.stringify(claimed);
  const r = await releaseSchedule(deps, r0.schedule, releaseKey(ws, claimed));
  if (r === null) return kit.noAnswer();
  if (r === "ended") {
    await writeDown(deps, ws, held, downNext(claimed, { state: "down_gone", checked: now }), [downOutcomeRow(deps, ws, userId, r0, "schedule_gone")]).catch(() => "lost");
    return notScheduled(kit);
  }
  const back = await readSubscription(deps, r0.sub);
  if (back === null || back === "missing") return kit.noAnswer();
  if (back.price === r0.to) {
    await settleDown(deps, ws, held, claimed, { price: back.price, status: back.status, schedule: back.schedule, cancelling: false }, userId, false, true).catch(() => "unknown");
    return tooLate();
  }
  if (back.price !== r0.from || back.schedule !== null) return kit.noAnswer();
  await writeDown(deps, ws, held, downNext(claimed, { state: "down_released", checked: now }), [auditStatement(deps, { event: "plan_change_undone", userId, workspaceId: ws, detail: { plan: "personal", plan_was: r0.plan_was, by: "account" } }, { onlyAfterOneChange: true })]);
  return kit.json(200, { outcome: "kept" });
}

/** After a stale claim was settled with no move left at Stripe: "kept" only when Stripe shows the subscription on the price moved from with no schedule (one call). */
async function keptIfSo(deps: Deps, kit: Kit, rec: DownRecord): Promise<Response> {
  const s = await readSubscription(deps, rec.sub);
  if (s === null) return kit.noAnswer();
  if (s !== "missing" && s.price === rec.from && s.schedule === null && (s.status === "active" || s.status === "past_due")) return kit.json(200, { outcome: "kept" });
  // A schedule still on the subscription may move the plan: never "nothing is scheduled" then (rework 4 audit).
  if (s !== "missing" && s.schedule !== null) return kit.noAnswer();
  return notScheduled(kit);
}

function notScheduled(kit: Pick<Kit, "json">): Response {
  return kit.json(409, { error: "plan_change_not_scheduled", detail: "no move to Mythicshot Personal is scheduled for this workspace" });
}

