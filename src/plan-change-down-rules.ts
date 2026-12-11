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
  /** A schedule found reshaped at or after the move's moment (activation rework 1 item 3): never released by the site. */
  reshaped?: 1;
  /** The day's amount was checked against the Personal price shown (sandbox fixes rework 1 M1): only then scheduled. */
  dayChecked?: 1;
  /** Why the record waits for a person (rework 3): an undo Stripe could not do, a claim with no answer for a day, a schedule made in Stripe, the day reached while an undo was open, a release that keeps failing. */
  stuckFrom?: "undo" | "unsure" | "foreign" | "late" | "release" | "unchecked";
  /** When the move was written done (rework 3 M1: a release still failing two days later is marked stuck). */
  doneAt?: number;
  /** The started row of the day's release was written once (rework 3 item 3: no new rows while it keeps failing). */
  relStarted?: 1;
  /** Since when a release on a scheduled record keeps failing (rework 3 item 10). */
  failSince?: number;
};

/** Every outcome a move down's plan_change_outcome row can carry (rework 3 item 21: the docs list exactly these). */
export const DOWN_OUTCOMES = ["unchecked_released", "changed_unchecked", "schedule_restored", "scheduled", "refused", "stripe_refused", "changed", "changed_while_stuck", "undo_late", "undo_unavailable", "schedule_gone", "released", "failed", "released_for_deletion", "released_after_change", "schedule_gone_after_change"] as const;
export type DownOutcome = (typeof DOWN_OUTCOMES)[number];

/** The flags a later write carries forward unless it ends them by name (rework 3 item 0). */
const CARRIED = ["stuck", "attached", "dropped", "reshaped", "dayChecked"] as const;
/** Why a writer ends a flag: the only ways each one ends. */
export type DownEnds = { stuck?: "settled" | "reverted"; attached?: "released" | "schedule_gone"; dropped?: never; reshaped?: "reverted"; dayChecked?: never };

/**
 * The one way a down record's next text is made (rework 3 item 0): `patch` over `cur`, with stuck, attached and dropped
 * carried forward unless `ends` names why that flag ends (stuck with `stuckFrom` together), and `settling` kept only on a
 * settler's own claim. A flag may be added by the patch, never lost by it.
 */
export function downNext(cur: DownRecord, patch: Partial<DownRecord>, ends: DownEnds = {}, settlerClaim = false): DownRecord {
  const next: DownRecord = { ...cur, ...patch };
  for (const f of CARRIED) {
    if (ends[f] !== undefined) delete next[f];
    else if (cur[f] === 1) next[f] = 1;
  }
  if (ends.stuck !== undefined) delete next.stuckFrom;
  else if (cur.stuck === 1 && cur.stuckFrom !== undefined && patch.stuckFrom === undefined) next.stuckFrom = cur.stuckFrom;
  if (!settlerClaim) delete next.settling;
  for (const k of Object.keys(next) as (keyof DownRecord)[]) if (next[k] === undefined) delete next[k];
  return next;
}

/**
 * "Needs a person or a retry" (rework 3 item 0), the one predicate over a plan change record of either step: a person
 * (stuck, money taken without the change, a credit still owed, an overcharge over the cap) or a retry (our schedule still
 * attached after the move). The weekly clearing and the preview's overwrite take both; the monitor's mail takes the
 * person part (a retry that keeps failing for two days becomes stuck).
 */
export function needsSql(col: string, o: { retry: boolean }): string {
  const j = (k: string) => `json_extract(${col}, '$.${k}')`;
  // IS, never =, so a key that is not there is false, never NULL (the clearing takes NOT of this).
  return `(${j("stuck")} IS 1 OR ${j("state")} IS 'paid_unapplied' OR ${j("creditDue")} IS NOT NULL OR ${j("overDue")} IS NOT NULL${o.retry ? ` OR ${j("attached")} IS 1` : ""})`;
}
export function needsPersonOrRetry(text: string | null): boolean {
  if (text === null) return false;
  let v: unknown;
  try {
    v = JSON.parse(text);
  } catch {
    return false;
  }
  if (!isObj(v)) return false;
  return v.stuck === 1 || v.state === "paid_unapplied" || (v.creditDue !== undefined && v.creditDue !== null) || (v.overDue !== undefined && v.overDue !== null) || v.attached === 1;
}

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
  for (const k of ["stuck", "settling", "foreign", "dropped", "attached", "relStarted", "reshaped", "dayChecked"] as const) if (v[k] !== undefined && v[k] !== 1) return null;
  for (const k of ["doneAt", "failSince"] as const) if (v[k] !== undefined && !whole(v[k])) return null;
  if (v.stuckFrom !== undefined && !["undo", "unsure", "foreign", "late", "release", "unchecked"].includes(v.stuckFrom as string)) return null;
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

/**
 * No move down is offered or confirmed this close to the day (sandbox fixes rework 3 item 1, rework 5): 3 hours. A
 * claim whose day check never answers is released from DOWN_RELEASE_BEFORE_MS before the day, 2 hours. The monitor's
 * run settles stale claims hourly (its default; settleDownClaims, src/billing.ts): a claim made at the latest 3 hours
 * before the day is stale 5 minutes later, and between 2 hours before the day and the day at least two hourly runs
 * come, so the release happens before the day. A monitor set to run less often than hourly loses that guarantee: the
 * move then reaches its day unchecked and ends as changed_unchecked, for a person.
 */
export const DOWN_CLOSE_MS = 3 * 60 * 60 * 1000;
export const DOWN_RELEASE_BEFORE_MS = 2 * 60 * 60 * 1000;

/** The monitor's selection of the move down's stale claims (settleDownClaims): only claim states, a stuck one only once its last look is old enough (rework 6), the oldest looked at first. */
export const DOWN_CLAIMS_SQL = `SELECT id FROM workspace WHERE plan_change IS NOT NULL AND json_extract(plan_change, '$.kind') = 'down' AND json_extract(plan_change, '$.state') IN ('down_scheduling', 'down_releasing') AND coalesce(json_extract(plan_change, '$.claimed'), 0) <= ? AND NOT (coalesce(json_extract(plan_change, '$.stuck'), 0) = 1 AND coalesce(json_extract(plan_change, '$.checked'), 0) > ?) ORDER BY coalesce(json_extract(plan_change, '$.checked'), json_extract(plan_change, '$.claimed'), json_extract(plan_change, '$.at')), id LIMIT ?`;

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
export function downOutcomeRow(deps: Deps, workspaceId: string, by: DownActor, rec: DownRecord, outcome: DownOutcome): Stmt {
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
  // The billing date reset at the Personal phase, when the answer says (sandbox fixes rework 1 m8): an edit that drops it is not the move.
  const anchorOk = phases[1].billing_cycle_anchor === undefined || phases[1].billing_cycle_anchor === null || phases[1].billing_cycle_anchor === "phase_start";
  return items.length === 1 && price === rec.to && anchorOk && phases[1].start_date === Math.floor(rec.ends / 1000) && phases[0].end_date === Math.floor(rec.ends / 1000);
}

/**
 * The money check of a move down (sandbox fixes 4, rework 1 M1, m5): Stripe's preview of the subscription's next
 * invoice (POST /v1/invoices/create_preview with the subscription alone, one call), which while the move is scheduled is
 * the day's invoice (sandbox, 2026-12-11). "match" when its lines are exactly the Personal price shown: the sum of its
 * lines on the Personal price that are no proration is that amount, and there is no other line (an invoice item or a
 * proration would be charged that day too: refused, as the screen promised the Personal price alone). "differs"
 * otherwise; null for no definite answer (its lines not all given included). Tax is aside: only lines are read.
 */
export async function checkDay(deps: Deps, rec: Pick<DownRecord, "sub" | "to" | "amount">): Promise<"match" | "differs" | { refused: number } | null> {
  if (deps.stripe === undefined) return null;
  try {
    const a = await deps.stripe.call("POST", "/v1/invoices/create_preview", [["subscription", rec.sub]]);
    // A definite refusal (a key without the Invoices permission, a request refused): never "no answer" (rework 2 m-B 1).
    if (a.status >= 400 && a.status < 500 && a.status !== 409 && a.status !== 429) return { refused: a.status };
    if (a.status !== 200 || !isObj(a.body)) return null;
    const lines = isObj(a.body.lines) && Array.isArray(a.body.lines.data) && a.body.lines.has_more === false ? a.body.lines.data : null;
    if (lines === null || lines.length === 0) return null;
    let sum = 0;
    for (const l of lines) {
      if (!isObj(l) || typeof l.amount !== "number" || !Number.isSafeInteger(l.amount)) return null;
      const pricing = isObj(l.pricing) && isObj(l.pricing.price_details) ? l.pricing.price_details.price : undefined;
      const price = isObj(pricing) ? pricing.id : typeof pricing === "string" ? pricing : isObj(l.price) ? l.price.id : l.price;
      const proration = isObj(l.parent) && isObj(l.parent.subscription_item_details) && l.parent.subscription_item_details.proration === true;
      if (price !== rec.to || proration) return "differs";
      sum += l.amount;
    }
    return sum === rec.amount ? "match" : "differs";
  } catch {
    return null;
  }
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
 * caller's catch). Every write goes through downNext (rework 3 item 0). Before any release or state write it takes a
 * claim of its own by compare-and-set (a new nonce, claimed now, `settling`), and every later write is compare-and-set on
 * that claim (rework M4); another settler's fresh claim is left alone (rework 3 item 8). With `deep`, the schedule itself
 * is read too, so a schedule edited in Stripe is found (the sweep's). `owner`: the caller holds the claim (an undo).
 * - The Personal PRICE on the subscription: the move is done (rework 3 item 12: the schedule's phase alone never
 *   decides, it only says to look again); an open undo then is undo_late, a record already stuck stays stuck
 *   (changed_while_stuck: rework 3 M2); our schedule, still attached, is released after its started row (once), and
 *   while that keeps failing the record keeps `attached`, retried by the sweep with no new rows, and stuck after two days.
 * - down_scheduled: the subscription cancelling or unpaid with the schedule attached: released, down_gone (a release that
 *   keeps failing is stuck after a day: item 10). Ended, or naming no schedule or another: down_gone (`foreign`). (deep)
 *   The schedule no longer the move or no longer active: down_gone.
 * - down_scheduling or down_releasing whose claim is stale: the schedule read. The move and active, of this record:
 *   down_scheduled. Else released when it is this change's (rework M2), then down_failed or down_released; one that is
 *   not this change's is never released: down_failed, `foreign`, `stuck`, for a person.
 * A move the card showed that ends gone or failed by Stripe's facts is marked `dropped`. A stuck mark from a claim with
 * no answer ends when that claim gets a definite answer other than done; every other stuck mark ends only by clear.
 */
export async function settleDown(deps: Deps, workspaceId: string, text: string, rec: DownRecord, facts: DownFacts, by: DownActor, deep: boolean, owner = false): Promise<"settled" | "none" | "unknown"> {
  const now = deps.now();
  let held = text;
  let cur = rec;
  // Shown on the card: scheduled (or its undo in hand); a claim never was (sandbox fixes rework 2 m-A).
  const shownBefore = rec.state === "down_scheduled" || rec.state === "down_releasing";
  const byStripe = by === null || by === "sweep";
  const busy = (r: DownRecord) => !owner && (downBusy(r, now) || (r.settling === 1 && (r.claimed ?? 0) > now - DOWN_CLAIM_STALE_MS));
  const put = async (next: DownRecord, rows: Stmt[] = []): Promise<boolean> => {
    if ((await writeDown(deps, workspaceId, held, next, rows).catch(() => "lost" as const)) !== "ok") return false;
    held = JSON.stringify(next);
    cur = next;
    return true;
  };
  const claim = async (): Promise<boolean> => !busy(cur) && put(downNext(cur, { claim: downNonce(), claimed: now, settling: 1 }, {}, true));
  // The stuck mark of a claim with no answer ends with a definite answer; every other one stays.
  const settledEnds: DownEnds = rec.stuckFrom === "unsure" ? { stuck: "settled" } : {};
  const decide = async (state: DownState, outcome: DownOutcome, more: Partial<DownRecord> = {}, ends: DownEnds = settledEnds, rows: Stmt[] = []) => {
    // Never said dropped for a schedule made or edited in Stripe: it is being checked (activation rework 1 M1).
    // Nor while Stripe still names another schedule on the subscription (activation rework 2 m4).
    const another = facts !== null && facts.schedule !== null && facts.schedule !== rec.schedule;
    const dropped = byStripe && shownBefore && rec.stuckFrom !== "foreign" && !another && (state === "down_gone" || state === "down_failed") ? { dropped: 1 as const } : {};
    // A definite answer: failSince removed (rework 4 M1).
    return (await put(downNext(cur, { ...dropped, ...more, state, checked: now, failSince: undefined }, ends), [downOutcomeRow(deps, workspaceId, by, rec, outcome), ...rows])) ? "settled" : "unknown";
  };
  // No definite answer: `checked` always written (so the record does not stay first in the sweep's order: item 10), and
  // stuck once after a day (a claim from its first claim, an undo from its first press, a scheduled record's failing
  // release from its first failure), so the operator is mailed.
  // A scheduled record's failSince starts and advances only when a release this settling tried did not land (rework 4
  // M1); a read with no answer never touches it. A done record still attached is stuck two days after the move (item 5).
  const unsure = async (releaseFailed = false): Promise<"unknown"> => {
    let failSince: number | undefined;
    let since: number | null = null;
    let wait = DOWN_STUCK_MS;
    let from: DownRecord["stuckFrom"] = "unsure";
    if (rec.state === "down_releasing") since = rec.ufirst ?? rec.claimed ?? now;
    else if (rec.state === "down_scheduling") since = rec.first ?? rec.claimed ?? now;
    else if (rec.state === "down_scheduled" && releaseFailed) {
      failSince = rec.failSince ?? now;
      since = failSince;
      from = "release";
    } else if (rec.state === "down_done" && rec.attached === 1) {
      since = rec.doneAt ?? now;
      wait = 2 * DOWN_STUCK_MS;
      from = "release";
    } else if (rec.state === "down_scheduled") {
      // Still scheduled a day past its moment (round 5 R1): for a person. Before the moment a read failure never marks it.
      since = rec.ends;
    }
    const stuckNow = since !== null && rec.stuck !== 1 && since <= now - wait;
    await put(downNext(cur, { checked: now, ...(failSince === undefined ? {} : { failSince }), ...(stuckNow ? { stuck: 1 as const, stuckFrom: from } : {}) }));
    return "unknown";
  };
  // The move done: only with the Personal price on the subscription (the caller checked it).
  const done = async (): Promise<"settled" | "unknown" | "none"> => {
    const late = rec.state === "down_releasing";
    const again = rec.state === "down_done";
    let attached = rec.schedule !== undefined && facts !== null && facts.schedule === rec.schedule;
    let released = false;
    let started = rec.relStarted === 1;
    // A schedule edited in Stripe is never released by the site (round 5 R5): written done, still attached, for a person.
    const theirs = rec.stuckFrom === "foreign" || rec.reshaped === 1;
    if (again && theirs) {
      await put(downNext(cur, { checked: now }));
      return "none";
    }
    if (attached && !theirs) {
      if (!started) started = await startedRelease(deps, workspaceId, by);
      if (started) {
        const r = await releaseSchedule(deps, rec.schedule!, releaseKey(workspaceId, cur));
        if (r !== null) {
          attached = false;
          released = true;
        }
      }
    }
    if (again) {
      if (released) return decide("down_done", "released_after_change", {}, { attached: "released" });
      if (!attached) return decide("down_done", "schedule_gone_after_change", {}, { attached: "schedule_gone" });
      // Still failing: no new rows (item 3); stuck two days after the move was done (M1), which the monitor mails.
      const escalate = rec.stuck !== 1 && (rec.doneAt ?? now) <= now - 2 * DOWN_STUCK_MS;
      await put(downNext(cur, { checked: now, ...(started ? { relStarted: 1 as const } : {}), ...(escalate ? { stuck: 1 as const, stuckFrom: "release" as const } : {}) }));
      return "unknown";
    }
    // The day came on a claim whose amount was never checked: a person hears money moved without it (rework 2 m-B 3).
    const unchecked = rec.state === "down_scheduling" && rec.dayChecked !== 1;
    const outcome: DownOutcome = late ? "undo_late" : unchecked ? "changed_unchecked" : rec.stuck === 1 ? "changed_while_stuck" : "changed";
    return decide("down_done", outcome, { doneAt: now, ...(late && rec.stuck !== 1 ? { stuck: 1 as const, stuckFrom: "late" as const } : {}), ...(unchecked && !late ? { stuck: 1 as const, stuckFrom: "unchecked" as const } : {}), ...(attached ? { attached: 1 as const, ...(started ? { relStarted: 1 as const } : {}) } : {}) }, {});
  };
  // No answer while a confirmation's or an undo's claim is fresh: nothing written over it (round 5, money 6).
  if (facts === null && busy(rec)) return "none";
  if (facts === null) return unsure();
  if (rec.state === "down_done" && rec.attached === 1) {
    if (!(await claim())) return "none";
    return done();
  }
  if (facts.price === rec.to && (rec.state === "down_scheduled" || rec.state === "down_scheduling" || rec.state === "down_releasing")) {
    if (rec.state !== "down_scheduled" && busy(rec)) return "none";
    return (await claim()) ? done() : "none";
  }
  if (rec.state === "down_scheduled") {
    // Cancelled on Stripe's page, or unpaid, with the schedule still attached: released, so the cancellation (or Stripe's
    // own handling of the unpaid subscription) governs and no Personal year is charged on the day (UNCONFIRMED in the sandbox).
    if ((facts.cancelling === true || facts.status === "unpaid") && rec.schedule !== undefined && facts.schedule === rec.schedule) {
      if (!(await claim())) return "none";
      // A schedule edited in Stripe, or reshaped around the move's moment, is never released here (round 5 R5, sandbox
      // fixes 5 ii): gone, still attached, for a person.
      if (rec.stuckFrom === "foreign" || rec.reshaped === 1) return decide("down_gone", "schedule_gone", { attached: 1 }, {});
      const r = await releaseSchedule(deps, rec.schedule, releaseKey(workspaceId, cur));
      if (r === null) return unsure(true);
      return decide("down_gone", "schedule_gone", {}, {});
    }
    const ended = facts.status === "canceled" || facts.status === "incomplete_expired" || facts.status === "unpaid";
    // Stripe names another schedule on a move the card showed (sandbox fixes 5 i): held from foreign, said being
    // checked, never a silent gone; once held, only looked at.
    if (!ended && facts.schedule !== null && facts.schedule !== (rec.schedule ?? null)) {
      if (rec.stuck === 1) {
        await put(downNext(cur, { checked: now, failSince: undefined }));
        return "none";
      }
      if (!(await claim())) return "none";
      await put(downNext(cur, { stuck: 1, stuckFrom: "foreign", foreign: 1, checked: now, failSince: undefined }));
      return "settled";
    }
    if (ended || facts.schedule !== (rec.schedule ?? null)) {
      if (!(await claim())) return "none";
      return decide("down_gone", "schedule_gone", facts.schedule !== null && facts.schedule !== rec.schedule ? { foreign: 1 } : {}, {});
    }
    if (deep && rec.schedule !== undefined) {
      const sch = await readSchedule(deps, rec.schedule, rec);
      if (sch === null) return unsure();
      // Edited in Stripe but still active and attached: never said dropped (it may still move them); held for a person,
      // stuck from foreign, which the monitor mails and the card says (rework 4 item 2).
      // At or after the move's moment (or with the Personal phase running), a reshaped schedule is Stripe's changeover:
      // looked at again, never foreign (round 5 R3).
      // Marked reshaped, so the changeover never releases it (activation rework 1 item 3).
      if (sch !== "gone" && sch.status === "active" && !sch.isTheMove && (now >= rec.ends || sch.current === "personal")) {
        // At once stuck from foreign too, so it is mailed and said being checked before and after the changeover
        // (activation rework 2 M-A); never while another settler's claim is fresh (m3).
        if (rec.reshaped !== 1 && !busy(cur)) await put(downNext(cur, { reshaped: 1, ...(rec.stuck === 1 ? {} : { stuck: 1 as const, stuckFrom: "foreign" as const }), checked: now }));
        return rec.reshaped === 1 ? unsure() : "none";
      }
      // The edit reverted in Stripe: the stuck mark ends (named), and the undo is back (round 5, money 4).
      if (sch !== "gone" && sch.status === "active" && sch.isTheMove && rec.stuckFrom === "foreign") {
        if (!(await claim())) return "none";
        // reshaped ends with it here: a schedule that is exactly the move again while the record is still scheduled (the
        // Personal price not yet on the subscription), also past the move's moment (sandbox fixes 5 iii).
        await put(downNext(cur, { checked: now, foreign: undefined }, { stuck: "reverted", ...(rec.reshaped === 1 ? { reshaped: "reverted" as const } : {}) }), [downOutcomeRow(deps, workspaceId, by, rec, "schedule_restored")]);
        return "settled";
      }
      if (sch !== "gone" && sch.status === "active" && !sch.isTheMove) {
        if (rec.stuck === 1) {
          await put(downNext(cur, { checked: now, failSince: undefined }));
          return "none";
        }
        if (!(await claim())) return "none";
        await put(downNext(cur, { stuck: 1, stuckFrom: "foreign", foreign: 1, checked: now, failSince: undefined }));
        return "settled";
      }
      if (sch === "gone" || sch.status !== "active") {
        if (!(await claim())) return "none";
        return decide("down_gone", "schedule_gone", {}, {});
      }
    }
    // A definite healthy answer: failSince removed (rework 4 M1); still scheduled a day past its moment, for a person (round 5 R1).
    const late = rec.stuck !== 1 && now >= rec.ends + DOWN_STUCK_MS;
    await put(downNext(cur, { checked: now, failSince: undefined, ...(late ? { stuck: 1 as const, stuckFrom: "unsure" as const } : {}) }));
    return "none";
  }
  if ((rec.state === "down_scheduling" || rec.state === "down_releasing") && !busy(rec)) {
    if (!(await claim())) return "none";
    const id = rec.schedule ?? facts.schedule ?? undefined;
    if (id === undefined) return decide(rec.state === "down_releasing" ? "down_released" : "down_failed", rec.state === "down_releasing" ? "released" : "failed");
    const sch = await readSchedule(deps, id, rec);
    if (sch === null) return unsure();
    // The schedule's Personal phase running while the subscription's price is not Personal yet: look again, never release (item 12).
    if (sch !== "gone" && sch.current === "personal" && rec.schedule !== undefined) return unsure();
    // The move at Stripe: scheduled only once the day's amount was checked (sandbox fixes rework 1 M1): checked here when
    // the confirmation could not; another amount releases it and refuses the move; no answer looks again.
    if (rec.state === "down_scheduling" && sch !== "gone" && sch.status === "active" && sch.isTheMove && rec.schedule !== undefined) {
      if (rec.dayChecked === 1) return decide("down_scheduled", "scheduled");
      const day = await checkDay(deps, rec);
      if (day === "match") return decide("down_scheduled", "scheduled", { dayChecked: 1 });
      // Still no answer an hour after the claim went stale: released, never left to act on the day (rework 2 m-B 2).
      // Or from 2 hours before the day (DOWN_RELEASE_BEFORE_MS), whichever comes first (sandbox fixes rework 3 item 1, rework 5).
      const tooLong = day === null && (now >= (rec.first ?? rec.claimed ?? now) + DOWN_CLAIM_STALE_MS + 60 * 60 * 1000 || now >= rec.ends - DOWN_RELEASE_BEFORE_MS);
      // Never at or after the day: the day ends it as changed_unchecked, for a person (rework 4 item 3).
      if (day === null && (!tooLong || now >= rec.ends)) return unsure();
      const r = await releaseSchedule(deps, rec.schedule, releaseKey(workspaceId, cur));
      if (r === null) return unsure();
      if (day === null) return decide("down_failed", "unchecked_released");
      if (day === "differs") return decide("down_refused", "refused");
      return decide("down_failed", "stripe_refused", {}, settledEnds, [auditStatement(deps, { event: "billing_answer_refused", workspaceId, detail: { call: "plan_change_day", field: `status_${day.refused}` } })]);
    }
    // A schedule the record does not name (its creation's answer was lost) is this change's only if Stripe made it within
    // the claim's own time (from a minute before its first claim to the claim's going stale) as one phase on the price
    // moved from, which is what from_subscription makes (rework M2); any other was made in Stripe and is never released here.
    const lastClaim = rec.claimed ?? rec.first ?? rec.at;
    const madeByUs = sch !== "gone" && sch.created !== null && sch.created * 1000 >= (rec.first ?? rec.at) - 60_000 && sch.created * 1000 <= lastClaim + DOWN_CLAIM_STALE_MS && sch.phases === 1 && sch.firstPrice === rec.from;
    if (rec.schedule === undefined && sch !== "gone" && (sch.status === "active" || sch.status === "not_started") && !madeByUs) {
      return decide("down_failed", "failed", { stuck: 1, stuckFrom: "foreign", foreign: 1 }, {});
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
export function scheduledOf(text: string | null, now: number): { plan: string; at: number; undo: boolean; held?: true } | null {
  const rec = downOf(text);
  // A schedule edited in Stripe: no date line, only its own held line (round 5 R5: checkingOf).
  if (rec === null || now >= rec.ends || rec.stuckFrom === "foreign") return null;
  // A confirmation still in hand shows no date (sandbox fixes rework 1 M1): the move is shown once scheduled, which is
  // only after the day's amount was checked.
  const shown = rec.state === "down_scheduled" || rec.state === "down_releasing";
  if (!shown) return null;
  // The undo when the route takes it (one boundary, rework 3 item 19): never while the record waits for a person or a
  // settler acts; a scheduled move; an undo whose answer was lost from 30 seconds on (or stale: settled first); a
  // confirmation's claim only once stale.
  const settler = rec.settling === 1 && (rec.claimed ?? 0) > now - DOWN_CLAIM_STALE_MS;
  const undo = rec.stuck !== 1 && !settler && (rec.state === "down_scheduled" || (rec.state === "down_releasing" ? downResendable(rec, now) !== "busy" : !downBusy(rec, now)));
  // Held: the undo could not be done (or came too late) and a person was told (rework 3 item 15).
  const held = rec.stuck === 1 && (rec.stuckFrom === "undo" || rec.stuckFrom === "late");
  return { plan: PERSONAL_PLAN_NAME, at: rec.ends, undo, ...(held ? { held: true as const } : {}) };
}

/** For the state answer: a move-down record waiting for a person for another reason than an undo (rework 3 item 15). */
export function heldOf(text: string | null, now: number): boolean {
  const rec = downOf(text);
  if (rec === null || rec.stuck !== 1 || checkingOf(text)) return false;
  // Said on the scheduled line instead while that line is shown (before the move's moment: round 5 R2).
  const onLine = now < rec.ends && (rec.state === "down_scheduled" || rec.state === "down_releasing") && (rec.stuckFrom === "undo" || rec.stuckFrom === "late");
  return !onLine;
}

/** For the state answer: a record held because its schedule was edited in Stripe ("being checked": round 5 R5). */
export function checkingOf(text: string | null): boolean {
  const rec = downOf(text);
  // Only for a move that was scheduled (activation rework 1 M1); the lost creation's failed record shows the general line.
  return rec !== null && rec.stuck === 1 && rec.stuckFrom === "foreign" && (rec.state === "down_scheduled" || rec.state === "down_done" || rec.state === "down_gone");
}

/** For the sweep and the notice: a done record whose attached schedule the site will retry releasing (activation rework 1 item 2). */
export function retriesRelease(rec: DownRecord): boolean {
  return rec.state === "down_done" && rec.attached === 1 && rec.stuckFrom !== "foreign" && rec.reshaped !== 1;
}

/** The SQL form of retriesRelease, for the sweep's selection. */
export const RETRIES_RELEASE_SQL = `(json_extract(plan_change, '$.state') = 'down_done' AND json_extract(plan_change, '$.attached') IS 1 AND json_extract(plan_change, '$.stuckFrom') IS NOT 'foreign' AND json_extract(plan_change, '$.reshaped') IS NULL)`;

/** For the state answer: no move is offered while a move down is open, or done before the row is on Personal (rework 3 item 14). */
export function blocksMoves(text: string | null, rowPlan: string | null, now: number): boolean {
  const rec = downOf(text);
  if (rec === null) return false;
  // A stale claim with no schedule known (its answer lost, the box closed): the moves again; the preview settles it (rework 4 item 13).
  if (rec.state === "down_scheduling" && rec.schedule === undefined && !downBusy(rec, now)) return false;
  return DOWN_OPEN_STATES.includes(rec.state) || (rec.state === "down_done" && rowPlan !== "personal");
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
