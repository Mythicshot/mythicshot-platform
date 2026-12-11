// Changing plan, Plan 14 step 3: Mythicshot Essentials to Mythicshot Personal, scheduled at Stripe for the end of the
// paid period, with undo. The record and its settling, in a module that imports neither the routes (src/plan-change.ts,
// src/plan-change-down.ts) nor billing (src/billing.ts), so the listener's settle hook (src/plan-change-rules.ts) can use it.
//
// The record lives in the same column as step 2's (workspace.plan_change, migration 0051), told apart by `kind: "down"`:
// one pending change per workspace at most, so a move up can never run into a scheduled move down (the box offers only
// "Keep my current plan" while one is scheduled), and step 2's state machine is untouched (its parser reads a down record
// as none, and every step 2 path that would replace the column first asks downOf whether a down record still stands).
//
// States (all prefixed down_, so no step 2 query or state can match one):
// - down_previewed: shown, not confirmed;
// - down_scheduling: confirmed, the schedule being made at Stripe (a claim; a lost answer leaves it here, and the same
//   confirmation sent again replays Stripe's answers with the same keys; a stale one is settled from Stripe's facts);
// - down_scheduled: Stripe holds the schedule; the Billing card shows the date and "Keep my current plan";
// - down_releasing: the subscriber pressed "Keep my current plan" and the release is being asked of Stripe;
// - down_released (undone), down_done (Stripe changed the price on the day), down_gone (the schedule ended or changed
//   outside the site, or the subscription ended), down_failed (the schedule could not be made and was released),
//   down_refused (the subscription changed since the preview): decided, cleared after a week.
import { auditStatement } from "./audit.ts";
import { PERSONAL_PLAN_NAME } from "./billing-rules.ts";
import { isNotNullViolation, type Deps, type Stmt } from "./ports.ts";
import { SWEEP_ACTOR } from "./removal-rules.ts";

export type DownState = "down_previewed" | "down_scheduling" | "down_scheduled" | "down_releasing" | "down_released" | "down_done" | "down_gone" | "down_failed" | "down_refused";
export const DOWN_OPEN_STATES: readonly DownState[] = ["down_scheduling", "down_scheduled", "down_releasing"];
export const DOWN_DECIDED_STATES: readonly DownState[] = ["down_previewed", "down_released", "down_done", "down_gone", "down_failed", "down_refused"];
const DOWN_STATES: readonly DownState[] = [...DOWN_OPEN_STATES, ...DOWN_DECIDED_STATES];

/** A scheduled move down, as workspace.plan_change holds it. Stripe's ids and the dates; never an address or a card detail. */
export type DownRecord = {
  v: 1;
  kind: "down";
  token: string;
  state: DownState;
  /** The plan moved from (the Essentials plan stored), the subscription, its customer, the price now and the Personal price. */
  plan_was: "monthly" | "yearly";
  sub: string;
  customer: string;
  from: string;
  to: string;
  /** The end of the paid period (ms): the day of the move, as Stripe gave it at the preview. */
  ends: number;
  /** The Personal price's amount and currency, as Stripe gives it (what is charged at the changeover). */
  amount: number;
  cur: string;
  at: number;
  /** The schedule Stripe made, the claim (first and last time, nonce), when it was last looked at, and the operator told it is stuck. */
  schedule?: string;
  first?: number;
  claimed?: number;
  claim?: string;
  checked?: number;
  tries?: number;
  stuck?: 1;
};

const isObj = (v: unknown): v is Record<string, unknown> => v !== null && typeof v === "object" && !Array.isArray(v);
const whole = (x: unknown): x is number => typeof x === "number" && Number.isSafeInteger(x) && x >= 0;

/** The down record a column's text holds, or null (none, step 2's record, or anything not of its shape). */
export function downOf(text: string | null): DownRecord | null {
  if (text === null) return null;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isObj(v) || v.v !== 1 || v.kind !== "down" || typeof v.token !== "string" || !/^[0-9a-f]{32}$/.test(v.token) || !DOWN_STATES.includes(v.state as DownState)) return null;
  if (v.plan_was !== "monthly" && v.plan_was !== "yearly") return null;
  if (typeof v.sub !== "string" || !/^sub_[A-Za-z0-9_]{1,250}$/.test(v.sub) || typeof v.customer !== "string" || !/^cus_[A-Za-z0-9_]{1,250}$/.test(v.customer)) return null;
  for (const k of ["from", "to"] as const) if (typeof v[k] !== "string" || !/^price_[A-Za-z0-9_]{1,250}$/.test(v[k] as string)) return null;
  if (!whole(v.ends) || !whole(v.amount) || typeof v.cur !== "string" || !/^[a-z]{3}$/.test(v.cur) || !whole(v.at)) return null;
  if (v.schedule !== undefined && (typeof v.schedule !== "string" || !/^sub_sched_[A-Za-z0-9_]{1,250}$/.test(v.schedule))) return null;
  for (const k of ["first", "claimed", "checked", "tries"] as const) if (v[k] !== undefined && !whole(v[k])) return null;
  if (v.claim !== undefined && (typeof v.claim !== "string" || !/^[0-9a-f]{32}$/.test(v.claim))) return null;
  if (v.stuck !== undefined && v.stuck !== 1) return null;
  return v as unknown as DownRecord;
}

/** True for a down record that still stands (open): step 2 never replaces one, and the box offers only its undo. */
export function downStands(text: string | null): boolean {
  const d = downOf(text);
  return d !== null && DOWN_OPEN_STATES.includes(d.state);
}

/** A claim the settling cannot finish for this long is marked stuck, for the operator. */
export const DOWN_STUCK_MS = 24 * 60 * 60 * 1000;

/** A claim on a down record is busy while a confirmation or an undo is asking Stripe (5 minutes), or a lost answer is 30 seconds old. */
export const DOWN_CLAIM_STALE_MS = 5 * 60 * 1000;
export function downBusy(rec: DownRecord, now: number): boolean {
  return (rec.state === "down_scheduling" || rec.state === "down_releasing") && (rec.claimed ?? 0) > now - DOWN_CLAIM_STALE_MS;
}

/** The statement that sets the column to `next` only while it holds exactly `was`. */
export function downCas(workspaceId: string, was: string | null, next: DownRecord): Stmt {
  return { sql: "UPDATE workspace SET plan_change = ? WHERE id = ? AND plan_change IS ?", params: [JSON.stringify(next), workspaceId, was] };
}

/** Writes `next` over `was`, with `rows` written only when it took. "ok" or "lost". */
export async function writeDown(deps: Deps, workspaceId: string, was: string | null, next: DownRecord, rows: Stmt[] = []): Promise<"ok" | "lost"> {
  const cas = downCas(workspaceId, was, next);
  if (rows.length === 0) return (await deps.db.run(cas.sql, cas.params)).changes === 1 ? "ok" : "lost";
  try {
    await deps.db.batch([cas, ...rows]);
    return "ok";
  } catch (err) {
    if (isNotNullViolation(err)) return "lost";
    throw err;
  }
}

/** Who acts: an account's id, null for Stripe's notice, or the billing sweep. */
export type DownActor = string | null | "sweep";

/** The outcome row of a move down (plan_change_outcome), with the plans and short words only. */
export function downOutcomeRow(deps: Deps, workspaceId: string, by: DownActor, rec: DownRecord, outcome: string): Stmt {
  const sweep = by === "sweep";
  return auditStatement(deps, { event: "plan_change_outcome", userId: sweep ? SWEEP_ACTOR : by, workspaceId, detail: { outcome, plan: "personal", plan_was: rec.plan_was, ...(sweep ? { by: "billing_sweep" } : {}) } }, { onlyAfterOneChange: true });
}

/** A schedule as a move down needs it: its status, and whether its next phase is the move (the Personal price from `ends`). */
export type ScheduleFacts = { status: string; isTheMove: boolean; phase0Start: number | null; created: number | null } | "gone" | null;

/** GET /v1/subscription_schedules/<id> (one call): what the schedule says, "gone" for none (404), or null for no definite answer. */
export async function readSchedule(deps: Deps, id: string, rec: Pick<DownRecord, "to" | "ends" | "sub">): Promise<ScheduleFacts> {
  if (deps.stripe === undefined || !/^sub_sched_[A-Za-z0-9_]{1,250}$/.test(id)) return null;
  try {
    const a = await deps.stripe.call("GET", `/v1/subscription_schedules/${id}`);
    if (a.status === 404) return "gone";
    if (a.status !== 200 || !isObj(a.body) || a.body.id !== id || typeof a.body.status !== "string") return null;
    return { status: a.body.status, isTheMove: scheduleIsTheMove(a.body, rec), phase0Start: phaseStart(a.body), created: whole(a.body.created) ? a.body.created : null };
  } catch {
    return null;
  }
}

function phaseStart(b: Record<string, unknown>): number | null {
  const phases = Array.isArray(b.phases) ? b.phases : [];
  return isObj(phases[0]) && whole(phases[0].start_date) ? phases[0].start_date : null;
}

/** Whether a schedule's answer is exactly the move: of this subscription, two phases, the second on the Personal price from the period's end. */
export function scheduleIsTheMove(b: Record<string, unknown>, rec: Pick<DownRecord, "to" | "ends" | "sub">): boolean {
  const sub = isObj(b.subscription) ? b.subscription.id : b.subscription;
  const phases = Array.isArray(b.phases) ? b.phases : [];
  if (sub !== rec.sub || phases.length !== 2 || !isObj(phases[1]) || !isObj(phases[0])) return false;
  const items = Array.isArray(phases[1].items) ? phases[1].items : [];
  const price = isObj(items[0]) ? (isObj(items[0].price) ? items[0].price.id : items[0].price) : null;
  return items.length === 1 && price === rec.to && phases[1].start_date === Math.floor(rec.ends / 1000) && phases[0].end_date === Math.floor(rec.ends / 1000);
}

/** POST /v1/subscription_schedules/<id>/release (one call, with an idempotency key): "released" (now or before), "ended" (completed or canceled), or null. */
export async function releaseSchedule(deps: Deps, id: string, key: string): Promise<"released" | "ended" | null> {
  if (deps.stripe === undefined || !/^sub_sched_[A-Za-z0-9_]{1,250}$/.test(id)) return null;
  try {
    const a = await deps.stripe.call("POST", `/v1/subscription_schedules/${id}/release`, [], key);
    if (a.status === 200 && isObj(a.body) && a.body.status === "released") return "released";
    if (a.status === 404) return "ended";
    const g = await deps.stripe.call("GET", `/v1/subscription_schedules/${id}`);
    if (g.status !== 200 || !isObj(g.body)) return g.status === 404 ? "ended" : null;
    return g.body.status === "released" ? "released" : g.body.status === "completed" || g.body.status === "canceled" ? "ended" : null;
  } catch {
    return null;
  }
}

/** What a move down's settling needs of the subscription now: its price, status and the schedule it names. */
export type DownFacts = { price: string | null; status: string | null; schedule: string | null; cancelling?: boolean } | null;

/**
 * Settles a move down from Stripe's facts (a notice's read-back, a preview, the daily sweep). One write at most, compare-and-
 * set on `text`; never throws (the caller's catch). With `deep`, the schedule itself is read too (one call), so a schedule
 * an admin edited in Stripe is found: the sweep's.
 * - down_scheduled: the Personal price arrived: down_done (changed); the subscription cancelling with the schedule
 *   still attached: the schedule released, down_gone; the subscription ended, or names no schedule or another: down_gone; (deep) the schedule is no longer the move or no longer active: down_gone. Else only `checked`.
 * - down_scheduling or down_releasing whose claim went stale: the schedule read: the move and active: down_scheduled;
 *   released or gone: down_released (releasing) or down_failed (scheduling); active but not the move: released, then
 *   down_failed. A schedule the record does not know, named by the subscription after a lost answer: released.
 */
export async function settleDown(deps: Deps, workspaceId: string, text: string, rec: DownRecord, facts: DownFacts, by: DownActor, deep: boolean): Promise<"settled" | "none" | "unknown"> {
  const now = deps.now();
  const decide = async (state: DownState, outcome: string) => {
    const { stuck: _, ...rest } = rec;
    return (await writeDown(deps, workspaceId, text, { ...rest, state, checked: now }, [downOutcomeRow(deps, workspaceId, by, rec, outcome)])) === "ok" ? "settled" : "unknown";
  };
  // No definite answer for a claim gone stale for a day: marked stuck once, so the operator is mailed (the monitor reads $.stuck).
  const unsure = async (): Promise<"unknown"> => {
    const claim = rec.state === "down_scheduling" || rec.state === "down_releasing";
    if (claim && rec.stuck !== 1 && (rec.first ?? rec.claimed ?? now) <= now - DOWN_STUCK_MS) await writeDown(deps, workspaceId, text, { ...rec, stuck: 1, checked: now }).catch(() => "lost");
    return "unknown";
  };
  if (facts === null) return unsure();
  if (rec.state === "down_scheduled") {
    if (facts.price === rec.to) return decide("down_done", "changed");
    // Cancelled on Stripe's page with the schedule still attached: the schedule is released, so the cancellation governs
    // and nothing is charged for a Personal year on the day (what Stripe does itself is UNCONFIRMED in the sandbox).
    if (facts.cancelling === true && rec.schedule !== undefined && facts.schedule === rec.schedule) {
      const r = await releaseSchedule(deps, rec.schedule, `plan_change_release_${workspaceId}_${rec.token}`);
      if (r === null) return unsure();
      return decide("down_gone", "schedule_gone");
    }
    const ended = facts.status === "canceled" || facts.status === "incomplete_expired" || facts.status === "unpaid";
    if (ended || facts.schedule !== (rec.schedule ?? null)) return decide("down_gone", "schedule_gone");
    if (deep && rec.schedule !== undefined) {
      const sch = await readSchedule(deps, rec.schedule, rec);
      if (sch === null) return unsure();
      if (sch === "gone" || sch.status !== "active" || !sch.isTheMove) return decide("down_gone", "schedule_gone");
    }
    await writeDown(deps, workspaceId, text, { ...rec, checked: now });
    return "none";
  }
  if ((rec.state === "down_scheduling" || rec.state === "down_releasing") && !downBusy(rec, now)) {
    const id = rec.schedule ?? facts.schedule ?? undefined;
    if (id === undefined) return decide(rec.state === "down_releasing" ? "down_released" : "down_failed", rec.state === "down_releasing" ? "released" : "failed");
    const sch = await readSchedule(deps, id, rec);
    if (sch === null) return unsure();
    if (rec.state === "down_scheduling" && sch !== "gone" && sch.status === "active" && sch.isTheMove && rec.schedule !== undefined) return decide("down_scheduled", "scheduled");
    // A schedule the record does not name (its creation's answer was lost) is this change's only if Stripe made it after
    // the change's first claim (a minute's leeway); one older than that was made in Stripe and is never released here.
    const ours = rec.schedule !== undefined || (sch !== "gone" && sch.created !== null && sch.created * 1000 >= (rec.first ?? rec.at) - 60_000);
    if (ours && sch !== "gone" && (sch.status === "active" || sch.status === "not_started")) {
      const r = await releaseSchedule(deps, id, `plan_change_release_${workspaceId}_${rec.token}`);
      if (r === null) return unsure();
    }
    return decide(rec.state === "down_releasing" ? "down_released" : "down_failed", rec.state === "down_releasing" ? "released" : "failed");
  }
  return "none";
}

/**
 * For the state answer: the move the column holds as scheduled, as the Billing card shows it ("Changes to Mythicshot
 * Personal on <date>" and "Keep my current plan"), or null. Shown from the moment Stripe holds the schedule until the
 * day, an undo, or the settling finds it gone.
 */
export function scheduledOf(text: string | null): { plan: string; at: number } | null {
  const rec = downOf(text);
  if (rec === null) return null;
  const shown = rec.state === "down_scheduled" || rec.state === "down_releasing" || (rec.state === "down_scheduling" && rec.schedule !== undefined);
  return shown ? { plan: PERSONAL_PLAN_NAME, at: rec.ends } : null;
}
