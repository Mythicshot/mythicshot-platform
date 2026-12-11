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
import { downOf, downOutcomeRow, releaseSchedule, scheduleIsTheMove, writeDown, type DownRecord } from "./plan-change-down-rules.ts";
import { isNotNullViolation, type Deps } from "./ports.ts";
import { formatBytes, usageOf } from "./usage.ts";

/**
 * What the sandbox confirmed (Plan 14's sandbox trial of 2026-12-09, test mode, an Essentials monthly subscription):
 * a schedule made from the subscription, a move to Personal scheduled for the period's end with nothing charged and the
 * subscription as it was meanwhile, and releasing the schedule removing it cleanly; the test key could write schedules.
 * Not these exact parameters: those are in DOWN_UNCONFIRMED.
 */
export const DOWN_CONFIRMED = {
  createFrom: "from_subscription",
  release: "release",
} as const;

/** Every entry is UNCONFIRMED in the sandbox; beside each, what happens if it is false, and whether that is safe for money. */
export const DOWN_UNCONFIRMED = {
  // UNCONFIRMED in the sandbox: the update's exact form (phases[0] restated with its start and end, phases[1] with
  // iterations 1 and proration_behavior none, end_behavior release). Refused (400): the schedule just made is released
  // and the page says the payment service did not answer; nothing changes at Stripe. Safe.
  updateForm: "phases[0..1], end_behavior=release",
  // UNCONFIRMED in the sandbox: that each phase keeps Stripe collecting tax as seller of record (automatic_tax in each
  // phase, as the subscription has it). If Stripe refused it, as above (safe). If a phase silently dropped it, the
  // Personal year would be charged without Stripe's tax: a tax question, not a double charge, and NOT proven safe; the
  // next sandbox trial must check the changeover invoice before this is switched on.
  automaticTax: "phases[n][automatic_tax][enabled]=true",
  // UNCONFIRMED in the sandbox ("a scheduled change taking effect" is not tried yet): that on the day Stripe charges
  // the Personal price for a new year, with no proration. Either way the plan follows Stripe's notice and the amount is
  // Stripe's own invoice; the site charges nothing. Safe for the plan.
  changeover: "phase 1 starts at the period's end, no proration",
  // UNCONFIRMED in the sandbox: what Stripe does with an attached schedule when the subscription is cancelled on its
  // page (the fake cancels the schedule). Either way the read-back sees the subscription cancelling or ended, or no
  // schedule, and the card stops showing the move; the site charges nothing. Safe.
  cancelWithSchedule: "the schedule is canceled",
} as const;

/** The approved mockup's words for the move down (render.mjs: the confirmation step, the warning, the Billing card's scheduled line and its undo). */
export const DOWN_WORDS = {
  title: "Move to Mythicshot Personal",
  keepUntil: "You keep Mythicshot Essentials until",
  thenPersonal: "Then Mythicshot Personal, one year",
  chargedToday: "Charged today",
  footBefore: "Nothing is sent back for the time already paid. You can undo this until ",
  stop: ".",
  goBefore: "Change on ",
  warnUsing: "You are using ",
  warnAnd: " and Mythicshot Personal has 1 GB. Nothing is deleted, but new uploads are refused until you make room.",
  changesTo: "Changes to ",
  on: " on ",
  undo: "Keep my current plan",
  kept: "You keep your current plan.",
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
    warn: o.allowance !== null && o.used > o.allowance ? `${w.warnUsing}${formatBytes(o.used)}${w.warnAnd}` : null,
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
function downChangeable(s: Subscription, row: BillingRow, from: string): boolean {
  return s.customer === row.customer && s.id === row.subscription && s.status === "active" && s.price === from && !s.pending && s.schedule === null && s.cancelAt === null && s.cancelAtPeriodEnd === 0 && s.periodEnd !== null;
}

/** How long a preview of a move down may be confirmed (as step 2's), and how long a lost answer is busy before the same confirmation may be sent again. */
const DOWN_PREVIEW_LIFE_MS = 15 * 60 * 1000;
const DOWN_UNKNOWN_BUSY_MS = 30 * 1000;

/**
 * The preview of a move down ({"plan": "personal"}), for an Essentials subscriber the moves allow. Reads the
 * subscription (one call) and the workspace's use, keeps the record (compare-and-set on `text`) and answers the screen.
 * No Stripe preview: nothing is charged now, and the Personal year's amount is the Personal price as Stripe states it.
 */
export async function downPreview(deps: Deps, kit: Kit, ws: string, row: BillingRow, prices: PriceList, text: string | null): Promise<Response> {
  const personal = prices.prices.personal;
  if (row.subscription === null || row.customer === null || (row.plan !== "monthly" && row.plan !== "yearly")) return kit.notOffered();
  if (personal === undefined || personal.amount === null || personal.currency === null) return kit.notOffered();
  const s = await readSubscription(deps, row.subscription);
  if (s === null || s === "missing") return stripeUnavailable();
  if (s.price === null || !downChangeable(s, row, s.price) || s.price === personal.id) return kit.notOffered();
  const used = (await usageOf(deps, ws)).used;
  const token = kit.newToken();
  const rec: DownRecord = { v: 1, kind: "down", token, state: "down_previewed", plan_was: row.plan, sub: row.subscription, customer: row.customer, from: s.price, to: personal.id, ends: s.periodEnd!, amount: personal.amount, cur: personal.currency, at: deps.now() };
  if ((await writeDown(deps, ws, text, rec)) === "lost") return kit.busy();
  // A workspace with an allowance of its own keeps it on Personal: no warning about Personal's.
  const allowance = row.own_allowance !== null ? null : PERSONAL_BYTES;
  return kit.json(200, { token, plan: "personal", ...downScreen({ ends: rec.ends, amount: rec.amount, cur: rec.cur, used, allowance }, kit) });
}

/**
 * The confirmation of a move down (the preview's token). Takes the change in hand (compare-and-set, a fresh nonce, with
 * its plan_change_requested row), reads the subscription again (it must be as previewed, or, on a confirmation sent
 * again, already carry the schedule this change made), makes the schedule, keeps its id at once, sets its phases, and
 * answers {"outcome": "scheduled", "plan": "personal", "at": <ms>}. A lost answer leaves down_scheduling: the same
 * confirmation sent again after 30 seconds replays Stripe's answers (the same keys), never a second schedule; the
 * sweep settles a stale one (released unless it is exactly the move).
 */
export async function downConfirm(deps: Deps, kit: Kit, ws: string, userId: string, row: BillingRow, text: string, rec: DownRecord): Promise<Response> {
  const now = deps.now();
  const scheduledAnswer = () => kit.json(200, { outcome: "scheduled", plan: "personal", at: rec.ends });
  // Decided already: the same answer to a repeat; a move undone, done or gone since is a token of the past.
  if (rec.state === "down_scheduled" || rec.state === "down_releasing") return scheduledAnswer();
  if (rec.state === "down_refused") return kit.changedSince();
  if (rec.state === "down_failed") return stripeUnavailable();
  if (rec.state !== "down_previewed" && rec.state !== "down_scheduling") return kit.staleToken();
  const again = rec.state === "down_scheduling";
  if (again && (rec.claimed ?? 0) > now - DOWN_UNKNOWN_BUSY_MS) return kit.busy();
  if (again && (rec.first ?? 0) <= now - DOWN_PREVIEW_LIFE_MS) return kit.staleToken();
  if (!again && rec.at <= now - DOWN_PREVIEW_LIFE_MS) return kit.staleToken();
  if (row.subscription !== rec.sub || row.plan !== rec.plan_was) return kit.notOffered();
  const claimed: DownRecord = { ...rec, state: "down_scheduling", claim: kit.newToken(), claimed: now, first: rec.first ?? now };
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
  const finish = async (state: DownRecord["state"], outcome: string) => {
    await writeDown(deps, ws, held, { ...cur, state }, [downOutcomeRow(deps, ws, userId, rec, outcome)]).catch(() => "lost");
  };
  // No definite answer: the claim stays (down_scheduling, with the schedule's id if known); sent again later, or settled by the sweep.
  const lost = () => kit.noAnswer();
  const s = await readSubscription(deps, rec.sub);
  if (s === null || s === "missing") return lost();
  // A confirmation sent again whose first sending made the schedule: the subscription names it (or the record does).
  const ours = again && s.schedule !== null && (cur.schedule === undefined || s.schedule === cur.schedule);
  if (!ours) {
    const asPreviewed = downChangeable(s, row, rec.from) && s.periodEnd === rec.ends;
    if (!asPreviewed) {
      // Sent again and the schedule may exist unknown to us (another schedule on it): left to the sweep, never released blind.
      if (again && s.schedule !== null) return lost();
      await finish("down_refused", "refused");
      return kit.changedSince();
    }
  }
  if (await closing(deps, ws, userId)) {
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
    const next: DownRecord = { ...cur, schedule: scheduleId };
    if ((await writeDown(deps, ws, held, next).catch(() => "lost" as const)) !== "ok") return lost();
    held = JSON.stringify(next);
    cur = next;
  }
  // Already the move (a replayed create of a schedule whose phases were set): done.
  if (scheduleIsTheMove(a.body, rec)) {
    await finish("down_scheduled", "scheduled");
    return scheduledAnswer();
  }
  if (start === null) {
    await refused(deps, "plan_change_schedule", "phases", ws);
    return releaseAndFail(scheduleId);
  }
  // 2. Its phases: the current one restated up to the period's end, then the Personal year.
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
        ["phases[1][iterations]", "1"],
        ["phases[1][proration_behavior]", "none"],
        ["phases[1][automatic_tax][enabled]", "true"],
        ["end_behavior", "release"],
      ],
      `plan_change_phases_${ws}_${rec.token}`,
    );
  } catch {
    return lost();
  }
  if (u.status === 200 && isObj(u.body) && scheduleIsTheMove(u.body, rec)) {
    await finish("down_scheduled", "scheduled");
    return scheduledAnswer();
  }
  if (u.status >= 500 || u.status === 409 || u.status === 429 || (u.status === 200 && !isObj(u.body))) return lost();
  // Refused, or an answer that is not the move: the schedule made a moment ago is released, so nothing is left at Stripe.
  await refused(deps, "plan_change_schedule", u.status === 200 ? "phases" : `status_${u.status}`, ws);
  return releaseAndFail(scheduleId);

  async function releaseAndFail(id: string): Promise<Response> {
    const r = await releaseSchedule(deps, id, `plan_change_release_${ws}_${rec.token}`);
    if (r === null) return lost();
    await finish("down_failed", "stripe_refused");
    return stripeUnavailable();
  }
}

/**
 * "Keep my current plan" (POST …/plan-change/undo, an empty body): releases the workspace's scheduled move at Stripe
 * (one call, two when the release is not answered as released), compare-and-set on the record, with a
 * plan_change_undone row. Answers {"outcome": "kept"}; 409 plan_change_not_scheduled when nothing is scheduled. A lost
 * answer leaves down_releasing, which the next press (after 30 seconds) or the sweep finishes.
 */
export async function downUndo(deps: Deps, kit: Kit, ws: string, userId: string, text: string | null): Promise<Response> {
  const rec = downOf(text);
  const now = deps.now();
  const open = rec !== null && rec.schedule !== undefined && (rec.state === "down_scheduled" || rec.state === "down_releasing");
  if (!open) return notScheduled(kit);
  if (rec.state === "down_releasing" && (rec.claimed ?? 0) > now - DOWN_UNKNOWN_BUSY_MS) return kit.busy();
  const claimed: DownRecord = { ...rec, state: "down_releasing", claim: kit.newToken(), claimed: now };
  if ((await writeDown(deps, ws, text, claimed)) === "lost") return kit.busy();
  const r = await releaseSchedule(deps, rec.schedule!, `plan_change_release_${ws}_${rec.token}`);
  if (r === null) return kit.noAnswer();
  const next: DownRecord = { ...claimed, state: r === "released" ? "down_released" : "down_gone" };
  await writeDown(deps, ws, JSON.stringify(claimed), next, [auditStatement(deps, { event: "plan_change_undone", userId, workspaceId: ws, detail: { plan: "personal", plan_was: rec.plan_was, by: "account", ...(r === "ended" ? { ended: 1 } : {}) } }, { onlyAfterOneChange: true })]);
  return kit.json(200, { outcome: "kept" });
}

function notScheduled(kit: Pick<Kit, "json">): Response {
  return kit.json(409, { error: "plan_change_not_scheduled", detail: "no move to Mythicshot Personal is scheduled for this workspace" });
}
