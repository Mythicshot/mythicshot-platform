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
  /** The first press of "Keep my current plan" (ms): a lost undo is timed from it, not from the confirmation (rework 11). */
  ufirst?: number;
  /** The claim is the settling's (rework M4): a resent confirmation never acts under it. */
  settling?: 1;
  /** The subscription names a schedule this change did not make (rework M2, 16): Personal is not offered while it stands. */
  foreign?: 1;
  /** The move was shown on the card and ended without the customer's undo (rework 17): the card says so for 30 days. */
  dropped?: 1;
  /** Done, but our schedule is still attached at Stripe (its release did not land): no move up while it is (rework 2 S2). */
  attached?: 1;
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
  for (const k of ["stuck", "settling", "foreign", "dropped", "attached"] as const) if (v[k] !== undefined && v[k] !== 1) return null;
  if (v.ufirst !== undefined && !whole(v.ufirst)) return null;
  return v as unknown as DownRecord;
}

/** True for a down record that still stands (open): step 2 never replaces one, and the box offers only its undo. */
export function downStands(text: string | null): boolean {
  const d = downOf(text);
  return d !== null && DOWN_OPEN_STATES.includes(d.state);
}

/** A claim the settling cannot finish for this long is marked stuck, for the operator. */
export const DOWN_STUCK_MS = 24 * 60 * 60 * 1000;

/**
 * One boundary between who may act on a claim (rework M4): for DOWN_CLAIM_STALE_MS after its last claim, only the request
 * that took it, or the same confirmation or undo sent again (from DOWN_RESEND_MS on), acts; from then on only the
 * settling does, under a claim of its own taken by compare-and-set, and a resend is refused.
 */
export const DOWN_CLAIM_STALE_MS = 5 * 60 * 1000;
/** A lost answer is busy this long before the same confirmation or undo may be sent again. */
export const DOWN_RESEND_MS = 30 * 1000;
export function downBusy(rec: DownRecord, now: number): boolean {
  return (rec.state === "down_scheduling" || rec.state === "down_releasing") && (rec.claimed ?? 0) > now - DOWN_CLAIM_STALE_MS;
}
/** Whether the same confirmation or undo may be sent again now: its last claim at least DOWN_RESEND_MS old, not yet stale, and not the settling's. */
export function downResendable(rec: DownRecord, now: number): "now" | "busy" | "stale" {
  if (rec.settling === 1 || (rec.claimed ?? 0) <= now - DOWN_CLAIM_STALE_MS) return "stale";
  return (rec.claimed ?? 0) > now - DOWN_RESEND_MS ? "busy" : "now";
}

/** A fresh claim's nonce (32 hex characters). */
export function downNonce(): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  return [...b].map((x) => x.toString(16).padStart(2, "0")).join("");
}

/** The release's idempotency key: the workspace, the change's token and the attempt's claim (rework M3: Stripe saves a 500 for its key for a day). */
export function releaseKey(workspaceId: string, rec: Pick<DownRecord, "token" | "claim">): string {
  return `plan_change_release_${workspaceId}_${rec.token}_${rec.claim ?? downNonce()}`;
}

/** How long a dropped move is said on the card (rework 17). */
export const DROPPED_KEEP_MS = 30 * 24 * 60 * 60 * 1000;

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
export type ScheduleFacts = { status: string; isTheMove: boolean; phase0Start: number | null; created: number | null; phases: number; firstPrice: string | null; current: string | null } | "gone" | null;

/** GET /v1/subscription_schedules/<id> (one call): what the schedule says, "gone" for none (404), or null for no definite answer. */
export async function readSchedule(deps: Deps, id: string, rec: Pick<DownRecord, "to" | "ends" | "sub">): Promise<ScheduleFacts> {
  if (deps.stripe === undefined || !/^sub_sched_[A-Za-z0-9_]{1,250}$/.test(id)) return null;
  try {
    const a = await deps.stripe.call("GET", `/v1/subscription_schedules/${id}`);
    if (a.status === 404) return "gone";
    if (a.status !== 200 || !isObj(a.body) || a.body.id !== id || typeof a.body.status !== "string") return null;
    const phases = Array.isArray(a.body.phases) ? a.body.phases : [];
    const items = isObj(phases[0]) && Array.isArray(phases[0].items) ? phases[0].items : [];
    const firstPrice = isObj(items[0]) ? (isObj(items[0].price) ? items[0].price.id : items[0].price) : null;
    const cp = isObj(a.body.current_phase) && whole(a.body.current_phase.start_date) ? a.body.current_phase.start_date : null;
    // Which phase runs now: the Personal one once Stripe's current phase starts at the period's end.
    const current = cp === null ? null : cp >= Math.floor(rec.ends / 1000) ? "personal" : "first";
    return { status: a.body.status, isTheMove: scheduleIsTheMove(a.body, rec), phase0Start: phaseStart(a.body), created: whole(a.body.created) ? a.body.created : null, phases: phases.length, firstPrice: typeof firstPrice === "string" ? firstPrice : null, current };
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
export type DownFacts = { price: string | null; status: string | null; schedule: string | null; cancelling?: boolean; periodEnd?: number | null } | null;

/**
 * Settles a move down from Stripe's facts (a notice's read-back, a preview, an undo, the daily sweep), never throws (the
 * caller's catch). Before any release or state write it takes a claim of its own by compare-and-set (a new nonce,
 * claimed now, `settling`), and every later write is compare-and-set on that claim (rework M4). With `deep`, the
 * schedule itself is read too (one call), so a schedule edited in Stripe is found: the sweep's.
 * - down_scheduled: the Personal price arrived: down_done (changed). The subscription cancelling or unpaid with the
 *   schedule still attached: the schedule released, down_gone. Ended, or naming no schedule or another: down_gone
 *   (`foreign` when another). (deep) The schedule no longer the move or no longer active: down_gone. Else `checked` only.
 * - down_scheduling or down_releasing whose claim is stale: the schedule read. The move and active, of this record:
 *   down_scheduled. Else released when it is this change's (the record names it, or Stripe made it within the claim's
 *   own time as one phase on the price moved from, as from_subscription makes it: rework M2), then down_failed or
 *   down_released; one that is not this change's is never released: down_failed, `foreign`, `stuck`, for a person.
 * A move the card showed that ends gone or failed by Stripe's facts (not by the account) is marked `dropped` (rework 17).
 */
export async function settleDown(deps: Deps, workspaceId: string, text: string, rec: DownRecord, facts: DownFacts, by: DownActor, deep: boolean): Promise<"settled" | "none" | "unknown"> {
  const now = deps.now();
  let held = text;
  let cur = rec;
  const shownBefore = rec.state === "down_scheduled" || (rec.state === "down_scheduling" && rec.schedule !== undefined);
  const byStripe = by === null || by === "sweep";
  const claim = async (): Promise<boolean> => {
    const next: DownRecord = { ...cur, claim: downNonce(), claimed: now, settling: 1 };
    if ((await writeDown(deps, workspaceId, held, next).catch(() => "lost" as const)) !== "ok") return false;
    held = JSON.stringify(next);
    cur = next;
    return true;
  };
  const decide = async (state: DownState, outcome: string, more: Partial<DownRecord> = {}) => {
    const { stuck: _s, settling: _c, ...rest } = cur;
    const dropped = byStripe && shownBefore && (state === "down_gone" || state === "down_failed") ? { dropped: 1 as const } : {};
    return (await writeDown(deps, workspaceId, held, { ...rest, ...dropped, ...more, state, checked: now }, [downOutcomeRow(deps, workspaceId, by, rec, outcome)]).catch(() => "lost" as const)) === "ok" ? "settled" : "unknown";
  };
  // No definite answer for a claim gone stale for a day (an undo's timed from its own first press): marked stuck once,
  // so the operator is mailed (the monitor reads $.stuck).
  const unsure = async (): Promise<"unknown"> => {
    const since = rec.state === "down_releasing" ? (rec.ufirst ?? rec.claimed ?? now) : rec.state === "down_scheduling" ? (rec.first ?? rec.claimed ?? now) : null;
    if (since !== null && rec.stuck !== 1 && since <= now - DOWN_STUCK_MS) await writeDown(deps, workspaceId, held, { ...cur, stuck: 1, checked: now }).catch(() => "lost");
    return "unknown";
  };
  // The Personal price on the subscription (or the schedule's Personal phase running): the move is done, never
  // "released" (rework 2 S1); an undo still open then is for a person (stuck, undo_late). Our schedule, still attached,
  // is released under the claim's key after its started row, so a move back up is not refused for a year (S2): the
  // subscription stays on Personal and nothing is charged. A release that does not land leaves `attached`.
  const done = async (): Promise<"settled" | "unknown"> => {
    const late = rec.state === "down_releasing";
    const again = rec.state === "down_done";
    const keepStuck = late || (again && rec.stuck === 1);
    let attached = rec.schedule !== undefined && facts !== null && facts.schedule === rec.schedule;
    if (attached && (await startedRelease(deps, workspaceId, by))) {
      const r = await releaseSchedule(deps, rec.schedule!, releaseKey(workspaceId, cur));
      if (r !== null) attached = false;
    }
    const { attached: _a, ...rest } = cur;
    cur = rest;
    return decide("down_done", again ? "released_after_change" : late ? "undo_late" : "changed", { ...(keepStuck ? { stuck: 1 as const } : {}), ...(attached ? { attached: 1 as const } : {}) });
  };
  if (facts === null) return unsure();
  if (rec.state === "down_done" && rec.attached === 1) {
    if (!(await claim())) return "none";
    return done();
  }
  if (facts.price === rec.to && (rec.state === "down_scheduled" || ((rec.state === "down_scheduling" || rec.state === "down_releasing") && !downBusy(rec, now)))) return (await claim()) ? done() : "none";
  if (rec.state === "down_scheduled") {
    // Cancelled on Stripe's page, or unpaid, with the schedule still attached: released, so the cancellation (or Stripe's
    // own handling of the unpaid subscription) governs and no Personal year is charged on the day (UNCONFIRMED in the sandbox).
    if ((facts.cancelling === true || facts.status === "unpaid") && rec.schedule !== undefined && facts.schedule === rec.schedule) {
      if (!(await claim())) return "none";
      const r = await releaseSchedule(deps, rec.schedule, releaseKey(workspaceId, cur));
      if (r === null) return unsure();
      return decide("down_gone", "schedule_gone");
    }
    const ended = facts.status === "canceled" || facts.status === "incomplete_expired" || facts.status === "unpaid";
    if (ended || facts.schedule !== (rec.schedule ?? null)) {
      if (!(await claim())) return "none";
      return decide("down_gone", "schedule_gone", facts.schedule !== null && facts.schedule !== rec.schedule ? { foreign: 1 } : {});
    }
    if (deep && rec.schedule !== undefined) {
      const sch = await readSchedule(deps, rec.schedule, rec);
      if (sch === null) return unsure();
      if (sch === "gone" || sch.status !== "active" || !sch.isTheMove) {
        if (!(await claim())) return "none";
        // Edited in Stripe and still attached: left as the operator made it, and Personal is not offered while it stands.
        return decide("down_gone", "schedule_gone", sch !== "gone" && sch.status === "active" ? { foreign: 1 } : {});
      }
    }
    await writeDown(deps, workspaceId, held, { ...cur, checked: now }).catch(() => "lost");
    return "none";
  }
  if ((rec.state === "down_scheduling" || rec.state === "down_releasing") && !downBusy(rec, now)) {
    if (!(await claim())) return "none";
    const id = rec.schedule ?? facts.schedule ?? undefined;
    if (id === undefined) return decide(rec.state === "down_releasing" ? "down_released" : "down_failed", rec.state === "down_releasing" ? "released" : "failed");
    const sch = await readSchedule(deps, id, rec);
    if (sch === null) return unsure();
    // The Personal phase running at Stripe: done, never released mid-phase (rework 2 S1).
    if (sch !== "gone" && sch.current === "personal" && rec.schedule !== undefined) return done();
    if (rec.state === "down_scheduling" && sch !== "gone" && sch.status === "active" && sch.isTheMove && rec.schedule !== undefined) return decide("down_scheduled", "scheduled");
    // A schedule the record does not name (its creation's answer was lost) is this change's only if Stripe made it within
    // the claim's own time (from a minute before its first claim to the claim's going stale) as one phase on the price
    // moved from, which is what from_subscription makes (rework M2); any other was made in Stripe and is never released here.
    const lastClaim = rec.claimed ?? rec.first ?? rec.at;
    const madeByUs = sch !== "gone" && sch.created !== null && sch.created * 1000 >= (rec.first ?? rec.at) - 60_000 && sch.created * 1000 <= lastClaim + DOWN_CLAIM_STALE_MS && sch.phases === 1 && sch.firstPrice === rec.from;
    if (rec.schedule === undefined && sch !== "gone" && (sch.status === "active" || sch.status === "not_started") && !madeByUs) {
      return decide("down_failed", "failed", { stuck: 1, foreign: 1 });
    }
    if (sch !== "gone" && (sch.status === "active" || sch.status === "not_started")) {
      const r = await releaseSchedule(deps, id, releaseKey(workspaceId, cur));
      if (r === null) return unsure();
    }
    return decide(rec.state === "down_releasing" ? "down_released" : "down_failed", rec.state === "down_releasing" ? "released" : "failed");
  }
  return "none";
}

/**
 * For the state answer: the move the column holds as scheduled, as the Billing card shows it ("Changes to Mythicshot
 * Personal on <date>"), with `undo` when "Keep my current plan" may be pressed now, or null. Shown from the moment Stripe
 * holds the schedule until the day (never at or after it: rework M1), an undo, or the settling finds it gone; the undo
 * is not offered while a confirmation or an undo is still in hand (rework 6).
 */
export function scheduledOf(text: string | null, now: number): { plan: string; at: number; undo: boolean } | null {
  const rec = downOf(text);
  if (rec === null || now >= rec.ends) return null;
  const shown = rec.state === "down_scheduled" || rec.state === "down_releasing" || (rec.state === "down_scheduling" && rec.schedule !== undefined);
  // No undo while a claim is in hand, nor once the record waits for a person (rework 2 P1).
  return shown ? { plan: PERSONAL_PLAN_NAME, at: rec.ends, undo: rec.stuck !== 1 && (rec.state === "down_scheduled" || !downBusy(rec, now)) } : null;
}

/** For the state answer: whether a move the card showed was dropped without the customer's undo, within DROPPED_KEEP_MS (rework 17). */
export function droppedOf(text: string | null, now: number): boolean {
  const rec = downOf(text);
  return rec !== null && rec.dropped === 1 && (rec.state === "down_gone" || rec.state === "down_failed") && (rec.checked ?? rec.at) > now - DROPPED_KEEP_MS;
}

/** For the state answer: whether our schedule is still attached after the move was done (no move up while it is: rework 2 S2). */
export function attachedOf(text: string | null): boolean {
  const rec = downOf(text);
  return rec !== null && rec.state === "down_done" && rec.attached === 1;
}

/**
 * The "about to do this" row before a release on the day (rework 2 S2), as a delete writes it (action_started,
 * schedule_release): by the billing sweep, Stripe's notice, or the account. One write; false when it was not written,
 * and then nothing is released.
 */
async function startedRelease(deps: Deps, workspaceId: string, by: DownActor): Promise<boolean> {
  const who = by === "sweep" ? { userId: SWEEP_ACTOR, by: "billing_sweep" } : by === null ? { userId: null, by: "stripe_notice" } : { userId: by, by: "account" };
  try {
    await deps.db.batch([auditStatement(deps, { event: "action_started", userId: who.userId, workspaceId, detail: { action: "schedule_release", by: who.by } })]);
    return true;
  } catch {
    return false;
  }
}
