// The admin's edits of one workspace (docs/admin-edits-design.md, Part 2 and 2b): a plan given for
// free or taken back, the trial's end, the workspace's name and the account's username; and the
// read of one workspace for its page on the Admin page. No platform API.
//
// What holds for every route here, as for every admin route (src/admin-api.ts):
// - The caller is learnt from `requireAuth(..., { admin: true })` alone: only the session of a site
//   admin passes. A member's session, any token, no credential, a change without the anti-forgery
//   header or from another origin, and a malformed or unknown id all get the one 404 `not_found`.
// - Each change is one batch of the write and its one audit row, the row the batch's guard: the
//   write takes effect only while the row still holds the value just read (so the row's "before"
//   is the value replaced), and the row is written only after exactly one row changed, so a row
//   never exists without its change and a failed change writes none. A change that changes nothing
//   writes nothing and answers as a change would.
// - The audit row names the admin by id and by username at that moment (`actor`), the workspace,
//   and the value before and after (src/audit.ts holds each value to its rule).
// - The plan and the trial's end exist only with billing: on a site without it those routes are not
//   registered (the app's own 404), as every billing route. The name and the username exist on every
//   site (self-hosted parity).
// - Nothing here reads or shows what is inside a workspace: its numbers, its plan and its account.
//
// The plan (PUT .../workspaces/:id/plan) writes the three granted_* columns alone (migration 0050):
// never a Stripe column, a price column or the allowance, and nothing of Stripe ever writes them, so
// the billing-prices check and the price mismatch audit can never see a grant. It never cancels or
// changes a subscription: a live subscription wins over the grant (src/billing-rules.ts), and the
// person keeps paying until they cancel it themselves.
import type { Hono } from "hono";
import { ACTOR_EVENTS, auditStatement, auditableName, recordMailNotSent } from "./audit.ts";
import { requireAuth } from "./auth.ts";
import {
  GRANTED_PLANS,
  billingColumnsSql,
  billingConfigured,
  grantActive,
  grantOf,
  isLapsed,
  isLive,
  planInForceOf,
  standingOf,
  trialEndOf,
  trialEndToo,
  trialUsedBefore,
  DAY,
  type BillingRow,
  type GrantedPlan,
} from "./billing-rules.ts";
import { apiError, json, readCapped } from "./http.ts";
import { NO_MAIL, usernameChangedMail, workspaceRenamedMail } from "./mail.ts";
import { deferOf, isNotNullViolation, isUniqueViolation, mailOf, type Deps } from "./ports.ts";
import { ONE_ACCOUNT_SQL, clockOf, deleteExactly, isBeforeContentRemoved, startOfUtcDay, warningCounts } from "./removal-rules.ts";
import { MAIL_REASONS, afterTheAnswer } from "./signin.ts";
import { usageOf } from "./usage.ts";
import { isPlainUsernameTaken, parseUsernameForAdmin } from "./usernames.ts";
import { oldNameForRecord, parseWorkspaceName, withoutHidden } from "./workspace-name.ts";

const WORKSPACE_ID = /^ws_[0-9a-f]{24}$/;
const USER_ID = /^usr_[0-9a-f]{24}$/;
/** A day as the routes take it: YYYY-MM-DD. */
const DAY_TEXT = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/;
/** The longest body a change reads. */
const MAX_BODY_BYTES = 1024;
/** How often a change is tried when another change of the same row lands between its read and its write. */
const SET_TRIES = 3;
/** The longest a grant may run: to the same day 5 years ahead (decision 7). */
export const GRANT_YEARS = 5;
/** A new trial end: from 7 days ahead to 1 year ahead (decision 8). */
export const TRIAL_END_MIN_DAYS = 7;
export const TRIAL_END_MAX_DAYS = 365;

function notFound(): Response {
  return json(404, { error: "not_found" });
}

// ---- The refusals (UNAPPROVED wording where it is not new-wording.md's) ----

/** The approved refusals (new-wording.md), as the API's detail and the page's message. */
export const EDIT_REFUSALS = {
  removal: "Finish or undo the removal first.",
  payment: "A payment is being confirmed for this workspace. Try again in a few minutes.",
} as const;

const removalInProgress = () => apiError(409, "removal_in_progress", EDIT_REFUSALS.removal);
const paymentPending = () => apiError(409, "payment_pending", EDIT_REFUSALS.payment);

// ---- Days ----

/** The start (ms) of the UTC day YYYY-MM-DD, or null for anything that is not a real day. */
export function dayOf(text: unknown): number | null {
  if (typeof text !== "string") return null;
  const m = DAY_TEXT.exec(text);
  if (m === null) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  const at = Date.UTC(y, mo - 1, d);
  const back = new Date(at);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d) return null;
  return at;
}

/** The same calendar day `years` later in UTC (29 February goes to 1 March). */
function yearsAfter(dayStart: number, years: number): number {
  const d = new Date(dayStart);
  return Date.UTC(d.getUTCFullYear() + years, d.getUTCMonth(), d.getUTCDate());
}

/**
 * A grant's end from its last free day: the start of the UTC day after it, when that last day is
 * from tomorrow up to the same day GRANT_YEARS ahead; else null.
 */
export function grantEndOf(lastDay: string, now: number): number | null {
  const day = dayOf(lastDay);
  if (day === null) return null;
  const today = startOfUtcDay(now);
  if (day < today + DAY || day > yearsAfter(today, GRANT_YEARS)) return null;
  return day + DAY;
}

/**
 * A trial's end from its new last day: the last moment of that UTC day (so the trial runs through
 * it, and the dashboard's "Trial ends" shows that day), when it is from TRIAL_END_MIN_DAYS to
 * TRIAL_END_MAX_DAYS days ahead; else null.
 */
export function trialEndFrom(lastDay: string, now: number): number | null {
  const day = dayOf(lastDay);
  if (day === null) return null;
  const today = startOfUtcDay(now);
  if (day < today + TRIAL_END_MIN_DAYS * DAY || day > today + TRIAL_END_MAX_DAYS * DAY) return null;
  return day + DAY - 1;
}

/** True for an end trialEndFrom can give at `now`: the last millisecond of a day from TRIAL_END_MIN_DAYS to TRIAL_END_MAX_DAYS days ahead. */
export function trialEndInBound(ends: number, now: number): boolean {
  if (!Number.isSafeInteger(ends) || (ends + 1) % DAY !== 0) return false;
  const today = startOfUtcDay(now);
  return ends >= today + (TRIAL_END_MIN_DAYS + 1) * DAY - 1 && ends <= today + (TRIAL_END_MAX_DAYS + 1) * DAY - 1;
}

// ---- Who acted ----

/** Who an edit is recorded under: the admin's account id and username at that moment, or the operator on the server. */
export type Actor = { id: string; username: string | null; cli?: boolean };

/** The admin's username now, for the audit row's `actor`: null for an account without one (or one the audit could not hold). */
export async function actorOf(deps: Deps, adminId: string): Promise<Actor> {
  const row = await deps.db.first<{ username: string | null }>("SELECT username FROM user WHERE id = ?", [adminId]);
  const username = row?.username ?? null;
  return { id: adminId, username: auditableName("username", username) ? username : null };
}

/** The detail an actor adds to an edit's audit row. */
export function actorDetail(actor: Actor, event: string): Record<string, string | null> {
  if (!ACTOR_EVENTS.has(event)) return {};
  return actor.cli === true ? { actor: null, by: "cli" } : { actor: actor.username };
}

// ---- One workspace's plan, as the Admin page shows it ----

/** Why a workspace has everything: the admin's, made before billing was switched on, or an allowance set by hand. */
export type ExemptWhy = "admin" | "before_billing" | "allowance";

/** A workspace's plan line (the Accounts table's Plan column and the Edit card's Plan row). */
export type PlanLine = {
  state: "exempt" | "trial" | "trial_over" | "subscribed" | "granted" | "ended";
  why: ExemptWhy | null;
  name: "essentials" | "personal" | null;
  pays: "monthly" | "yearly" | null;
  trial_ends_at: number | null;
  /** The trial's end whatever the standing (for what taking a plan back leads to), and whether the address had a trial before. */
  trial_end: number;
  returning: boolean;
  ended_at: number | null;
  granted: { plan: GrantedPlan; until: number | null; at: number | null; active: boolean } | null;
};

/** The plan line of a billing row read with the grant, at `now`. */
export function planLineOf(row: BillingRow, now: number): PlanLine {
  const s = standingOf(row, now);
  const g = grantOf(row);
  const granted = g === null ? null : { plan: g.plan, until: g.until, at: typeof row.granted_at === "number" ? row.granted_at : null, active: grantActive(row, now) };
  const plan = planInForceOf(row, s);
  const name = plan === null ? null : plan === "personal" ? "personal" : "essentials";
  const why: ExemptWhy | null = s.kind !== "exempt" ? null : row.admin === 1 ? "admin" : row.trial === 0 ? "before_billing" : "allowance";
  return {
    state: s.kind === "subscribed" ? "subscribed" : s.kind,
    why,
    name: s.kind === "exempt" || s.kind === "trial" || s.kind === "trial_over" ? null : name,
    pays: s.kind === "subscribed" ? (row.plan === "yearly" || row.plan === "personal" ? "yearly" : "monthly") : null,
    trial_ends_at: s.kind === "trial" || s.kind === "trial_over" ? trialEndOf(row) : null,
    trial_end: trialEndOf(row),
    returning: trialUsedBefore(row),
    ended_at: s.kind === "ended" ? s.endedAt : null,
    granted,
  };
}

/** The billing rows (with the grant) of these workspaces, by id; on a database before 0050 or 0044, what it has. */
export async function billingRowsOf(deps: Deps, ids: readonly string[]): Promise<Map<string, BillingRow>> {
  const out = new Map<string, BillingRow>();
  for (let i = 0; i < ids.length; i += 100) {
    const some = ids.slice(i, i + 100);
    const marks = some.map(() => "?").join(", ");
    const rows = await trialEndToo((withEnd) => deps.db.all<BillingRow>(`SELECT ${billingColumnsSql(deps.config, withEnd)} FROM workspace WHERE workspace.id IN (${marks})`, some));
    for (const r of rows) out.set(r.id, r);
  }
  return out;
}

// ---- Bodies ----

/** The request's JSON object, or null for anything else (too large, not UTF-8, not an object). */
async function bodyOf(req: Request): Promise<Record<string, unknown> | null> {
  const raw = await readCapped(req, MAX_BODY_BYTES);
  if (raw === "too_large") return null;
  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: false }).decode(raw));
  } catch {
    return null;
  }
  if (body === null || typeof body !== "object" || Array.isArray(body)) return null;
  return body as Record<string, unknown>;
}

/** True when the object has exactly these keys. */
function exactly(body: Record<string, unknown>, keys: readonly string[]): boolean {
  const have = Object.keys(body);
  return have.length === keys.length && keys.every((k) => Object.hasOwn(body, k));
}

// ---- The plan ----

/** What a plan change asks for: a plan (null: take it back) and its end (null: none). */
export type PlanAsk = { plan: GrantedPlan | null; until: number | null };

/** Why a plan change is refused, or "no_billing" on a site without it. */
export type PlanRefusal = "not_found" | "has_everything" | "removal_in_progress" | "payment_pending" | "no_billing";

/** The workspace's billing row with what a plan change checks, read in one call. */
type PlanRow = BillingRow & { removing: number; open_checkout: number };

async function planRowOf(deps: Deps, id: string): Promise<PlanRow | null> {
  return trialEndToo((withEnd) =>
    deps.db.first<PlanRow>(
      `SELECT ${billingColumnsSql(deps.config, withEnd)}, EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id) AS removing,` +
        " EXISTS (SELECT 1 FROM stripe_checkout k WHERE k.id = workspace.checkout_session_id AND k.workspace_id = workspace.id AND k.expires_at > ?) AS open_checkout" +
        " FROM workspace WHERE workspace.id = ?",
      [deps.now(), id],
    ),
  );
}

/**
 * Gives a workspace a plan for free, changes its end, or takes it back (the Admin page and the
 * server command): the three granted_* columns and the one `plan_granted` row, one batch. Refused
 * for an unknown workspace, one that has everything already (the admin's, or made before billing),
 * while its delete or content removal is under way, and while a first payment is being confirmed.
 * Taking back sets the end to now. Answers the plan line after it (unchanged when nothing changes).
 */
export async function setGrant(deps: Deps, id: string, ask: PlanAsk, actor: Actor): Promise<{ ok: true; line: PlanLine; changed: boolean } | { ok: false; refusal: PlanRefusal }> {
  if (!billingConfigured(deps.config)) return { ok: false, refusal: "no_billing" };
  if (!WORKSPACE_ID.test(id)) return { ok: false, refusal: "not_found" };
  for (let attempt = 1; ; attempt++) {
    const row = await planRowOf(deps, id);
    if (row === null) return { ok: false, refusal: "not_found" };
    if (row.admin === 1 || row.trial === 0) return { ok: false, refusal: "has_everything" };
    if (row.removing === 1) return { ok: false, refusal: "removal_in_progress" };
    if (row.status === "incomplete" || row.open_checkout === 1) return { ok: false, refusal: "payment_pending" };
    const now = deps.now();
    const g = grantOf(row);
    const active = g !== null && grantActive(row, now) ? g : null;
    // What it becomes: the asked plan and end; taking back a grant that lasts sets its end to now.
    let next: { plan: string | null; until: number | null; at: number | null };
    if (ask.plan === null) {
      if (active === null) return { ok: true, line: planLineOf(row, now), changed: false };
      next = { plan: active.plan, until: now, at: row.granted_at ?? null };
    } else {
      if (active !== null && active.plan === ask.plan && active.until === ask.until) return { ok: true, line: planLineOf(row, now), changed: false };
      next = { plan: ask.plan, until: ask.until, at: active !== null ? (row.granted_at ?? now) : now };
    }
    // Giving a plan clears the content's warnings explicitly (rework round 3, E4): warnings sent before it
    // never count for content made during it, whatever removal day a later clock names. The count recorded is
    // the count deleted (round 4, H4: deleteExactly fails the write otherwise, and it is read again).
    // Taking a plan back clears nothing: its deletes are left out (`present` false).
    const given = ask.plan === null ? { warnings: 0, dormant: 0, dormantTable: false } : await warningCounts(deps.db, id);
    const warnings = given.warnings;
    const detail = {
      plan: ask.plan ?? "none",
      plan_was: active?.plan ?? "none",
      until: ask.plan === null ? now : ask.until,
      until_was: active?.until ?? null,
      ...(warnings > 0 ? { warnings_cleared: warnings } : {}),
      ...(given.dormant > 0 ? { dormant_cleared: given.dormant } : {}),
      ...actorDetail(actor, "plan_granted"),
    };
    try {
      await deps.db.batch([
        {
          // Only while the row still holds the grant just read, and no removal or first payment began since.
          sql:
            "UPDATE workspace SET granted_plan = ?, granted_until = ?, granted_at = ? WHERE id = ? AND granted_plan IS ? AND granted_until IS ? AND granted_at IS ?" +
            " AND billing_trial = 1 AND coalesce(subscription_status, '') <> 'incomplete' AND checkout_session_id IS ?" +
            " AND NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id)",
          params: [next.plan, next.until, next.at, id, row.granted_plan ?? null, row.granted_until ?? null, row.granted_at ?? null, row.checkout_session],
        },
        auditStatement(deps, { event: "plan_granted", userId: actor.id, workspaceId: id, subject: id, detail }, { onlyAfterOneChange: true }),
        ...deleteExactly("billing_warning", id, warnings, ask.plan !== null),
        // A plan given takes the workspace off whichever clock it was on: the dormant account's warnings too (rework round 5, J1).
        ...deleteExactly("dormant_warning", id, given.dormant, given.dormantTable),
      ]);
    } catch (err) {
      if (!isNotNullViolation(err) || attempt >= SET_TRIES) throw err;
      continue;
    }
    const after = await planRowOf(deps, id);
    return { ok: true, line: planLineOf(after ?? row, deps.now()), changed: true };
  }
}

/** The plan body: exactly {"plan": "essentials" | "personal" | null, "until": "YYYY-MM-DD" | null}, with no end for taking back. */
function planAskOf(body: Record<string, unknown> | null, now: number): PlanAsk | "bad_request" | "bad_until" {
  if (body === null || !exactly(body, ["plan", "until"])) return "bad_request";
  const plan = body.plan;
  if (plan !== null && !(GRANTED_PLANS as readonly unknown[]).includes(plan)) return "bad_request";
  if (body.until === null) return { plan: plan as GrantedPlan | null, until: null };
  // Anything but a day's text or null is the body's shape (bad_request), as the API's description says.
  if (plan === null || typeof body.until !== "string") return "bad_request";
  const until = grantEndOf(body.until, now);
  return until === null ? "bad_until" : { plan: plan as GrantedPlan, until };
}

const PLAN_BODY = 'the body must be JSON such as {"plan": "essentials", "until": "2027-05-31"}: plan is "essentials", "personal" or null to take it back, until a day (YYYY-MM-DD) or null for no end, and nothing else';
const BAD_UNTIL = "until must be a day from tomorrow up to 5 years ahead, written YYYY-MM-DD";

// ---- The trial's end ----

export type TrialRefusal = "not_found" | "not_on_trial" | "removal_in_progress" | "no_billing" | "bad_ends";

/**
 * Sets the trial's end of a workspace on its trial clock (a trial, running or over, with no
 * subscription that went live and no free plan that lasts): the workspace's own trial_ends_at
 * (migration 0044), and the one `trial_end_set` row. Warnings already sent named the old removal day,
 * so they no longer count, and three new ones go before anything is removed (src/removal-rules.ts).
 * An address that had a trial before gets a second one, said in the answer and the row (`returning`).
 */
export async function setTrialEnd(deps: Deps, id: string, ends: number, actor: Actor): Promise<{ ok: true; ends: number; returning: boolean; changed: boolean } | { ok: false; refusal: TrialRefusal }> {
  if (!billingConfigured(deps.config)) return { ok: false, refusal: "no_billing" };
  if (!WORKSPACE_ID.test(id)) return { ok: false, refusal: "not_found" };
  // The bound is kept here too, whoever calls (rework round 2, C2): the end of a day from 7 days ahead up
  // to a year ahead, as trialEndFrom gives it. An end in the past or close could revive an old cycle of
  // warnings, or a content-removed mark it would not stop.
  if (!trialEndInBound(ends, deps.now())) return { ok: false, refusal: "bad_ends" };
  for (let attempt = 1; ; attempt++) {
    const row = await planRowOf(deps, id);
    if (row === null) return { ok: false, refusal: "not_found" };
    if (row.removing === 1) return { ok: false, refusal: "removal_in_progress" };
    const now = deps.now();
    const s = standingOf(row, now);
    // No subscription on record that counts (rework round 3 E2, round 4 G4): none, or a first payment that
    // never went through (incomplete_expired), which standingOf treats as the trial.
    if ((s.kind !== "trial" && s.kind !== "trial_over") || !(row.status === null || row.status === "incomplete_expired") || grantActive(row, now)) return { ok: false, refusal: "not_on_trial" };
    const was = trialEndOf(row);
    const returning = trialUsedBefore(row);
    if (was === ends) return { ok: true, ends, returning, changed: false };
    // The mark, on a database that has it (migration 0047; before it, 0044 to 0046, there is none: rework round 4, G3).
    let marked = true;
    let mark: number | null = null;
    try {
      mark = (await deps.db.first<{ at: number | null }>("SELECT content_removed_at AS at FROM workspace WHERE id = ?", [id]))?.at ?? null;
    } catch (err) {
      if (!isBeforeContentRemoved(err)) throw err;
      marked = false;
    }
    const counts = await warningCounts(deps.db, id);
    const granted = "granted_plan" in row;
    try {
      await deps.db.batch([
        {
          sql:
            "UPDATE workspace SET trial_ends_at = ? WHERE id = ? AND trial_ends_at IS ? AND billing_trial = 1 AND storage_allowance_bytes IS NULL" +
            // The grant's columns and the mark only on a database that has them (migrations 0050 and 0047; G3).
            " AND subscription_status IS ?" + (granted ? " AND granted_plan IS ? AND granted_until IS ?" : "") + (marked ? " AND content_removed_at IS ?" : "") +
            " AND NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id)",
          params: [ends, id, row.trial_ends ?? null, row.status, ...(granted ? [row.granted_plan ?? null, row.granted_until ?? null] : []), ...(marked ? [mark] : [])],
        },
        auditStatement(deps, { event: "trial_end_set", userId: actor.id, workspaceId: id, subject: id, detail: { ends, ends_was: was, returning: returning ? 1 : 0, ...(mark !== null ? { mark_cleared: mark } : {}), ...(counts.warnings > 0 ? { warnings_cleared: counts.warnings } : {}), ...(counts.dormant > 0 ? { dormant_cleared: counts.dormant } : {}), ...actorDetail(actor, "trial_end_set") } }, { onlyAfterOneChange: true }),
        // A new trial is a fresh start, explicitly (rework round 3, E1): the content-removed mark, its dormant
        // warnings and the content's warnings go in this write, each count recorded above exactly as deleted
        // (round 4, H3c and H4). Nothing later reads the trial's end as a reset.
        ...deleteExactly("dormant_warning", id, counts.dormant, counts.dormantTable),
        ...deleteExactly("billing_warning", id, counts.warnings),
        ...(mark !== null ? [{ sql: "UPDATE workspace SET content_removed_at = NULL WHERE id = ? AND content_removed_at IS ?", params: [id, mark] }] : []),
      ]);
    } catch (err) {
      if (!isNotNullViolation(err) || attempt >= SET_TRIES) throw err;
      continue;
    }
    return { ok: true, ends, returning, changed: true };
  }
}

// ---- The workspace's name ----

/** The workspace's oldest account that is active, which the rename's mail goes to; null for none. */
async function holderOf(deps: Deps, workspaceId: string): Promise<{ id: string; email: string } | null> {
  return deps.db.first<{ id: string; email: string }>(
    "SELECT u.id, u.email FROM membership m JOIN user u ON u.id = m.user_id WHERE m.workspace_id = ? AND u.status = 'active' ORDER BY m.created_at, u.id LIMIT 1",
    [workspaceId],
  );
}

/** A mail to the holder, after the answer: never with mail off, never to a disabled account, never tried twice. */
function mailSoon(deps: Deps, kind: "workspace_renamed_notice" | "username_changed_notice", ids: { userId: string; workspaceId: string }, make: (to: string) => ReturnType<typeof usernameChangedMail>): void {
  if (mailOf(deps) === NO_MAIL) return;
  deferOf(deps)(
    (async () => {
      await afterTheAnswer();
      // Read at the moment it goes: an account disabled meanwhile gets nothing.
      const to = await deps.db.first<{ email: string }>("SELECT email FROM user WHERE id = ? AND status = 'active'", [ids.userId]);
      if (to === null) return;
      try {
        await mailOf(deps).send(make(to.email));
      } catch (err) {
        const reason = (err as { reason?: unknown } | null)?.reason;
        await recordMailNotSent(deps, kind, typeof reason === "string" && MAIL_REASONS.includes(reason) ? reason : "failed", { userId: ids.userId, workspaceId: ids.workspaceId, subject: ids.userId });
      }
    })(),
  );
}

export type RenameRefusal = "not_found" | "bad_workspace_name" | "removal_in_progress";

/** Renames a workspace: the name and the one `workspace_renamed` row (before and after), then a mail to its holder. */
export async function renameWorkspace(deps: Deps, id: string, wanted: unknown, actor: Actor): Promise<{ ok: true; name: string; changed: boolean } | { ok: false; refusal: RenameRefusal }> {
  if (!WORKSPACE_ID.test(id)) return { ok: false, refusal: "not_found" };
  const name = parseWorkspaceName(wanted);
  if (name === null || !auditableName("workspace", name)) return { ok: false, refusal: "bad_workspace_name" };
  for (let attempt = 1; ; attempt++) {
    const row = await deps.db.first<{ name: string; removing: number }>("SELECT name, EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id) AS removing FROM workspace WHERE id = ?", [id]);
    if (row === null) return { ok: false, refusal: "not_found" };
    if (row.removing === 1) return { ok: false, refusal: "removal_in_progress" };
    if (row.name === name) return { ok: true, name, changed: false };
    // An old name never blocks a rename (rework B9). One the rule refuses now (stored by an older build,
    // or before a character joined the hidden ones) is recorded with its hidden characters taken out,
    // and `before_cleaned` 1 says so; nothing left of it is recorded as null. One the record will not
    // hold because it reads as part of a secret is recorded as null, and `before_withheld` 1 says that
    // (rework round 2, D6): two flags, so the record says truthfully which happened.
    // The old name whole (rework round 4, H6): only hidden characters taken out (`before_cleaned`, rework round 3
    // F7), and only one longer than the record holds cut (`before_shortened`); a name of nothing but spaces or
    // hidden characters is null with `before_blank`, never a bare null; one that reads like part of a secret is
    // withheld (`before_withheld`, round 2 D6).
    const kept = oldNameForRecord(row.name);
    const stripped = withoutHidden(row.name);
    const cleaned = stripped !== row.name;
    const shortened = kept !== null && kept.length < stripped.trim().length;
    const blank = kept === null;
    const withheld = kept !== null && !auditableName("old_workspace", kept);
    const before = withheld ? null : kept;
    try {
      await deps.db.batch([
        { sql: "UPDATE workspace SET name = ? WHERE id = ? AND name = ? AND NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id)", params: [name, id, row.name] },
        auditStatement(deps, { event: "workspace_renamed", userId: actor.id, workspaceId: id, subject: id, detail: { before, ...(cleaned ? { before_cleaned: 1 } : {}), ...(shortened ? { before_shortened: 1 } : {}), ...(blank ? { before_blank: 1 } : {}), ...(withheld ? { before_withheld: 1 } : {}), after: name, ...actorDetail(actor, "workspace_renamed") } }, { onlyAfterOneChange: true }),
      ]);
    } catch (err) {
      if (!isNotNullViolation(err) || attempt >= SET_TRIES) throw err;
      continue;
    }
    const holder = await holderOf(deps, id);
    if (holder !== null) mailSoon(deps, "workspace_renamed_notice", { userId: holder.id, workspaceId: id }, (to) => workspaceRenamedMail(to, row.name, name));
    return { ok: true, name, changed: true };
  }
}

// ---- The username ----

export type UsernameRefusal = "not_found" | "bad_username" | "reserved_username" | "username_taken" | "removal_in_progress";

/**
 * Changes an account's username: the shape rule and the hyphen-blind uniqueness always (the
 * database's guards hold it too); the reserved rule only unless `allowReserved` says so for this
 * one request. The name and the one `username_changed` row (`reserved_allowed` 1 when a held-back
 * name was given), then a mail to the account.
 */
export async function changeUsername(deps: Deps, userId: string, wanted: unknown, allowReserved: boolean, actor: Actor): Promise<{ ok: true; username: string; reserved: boolean; changed: boolean } | { ok: false; refusal: UsernameRefusal }> {
  if (!USER_ID.test(userId)) return { ok: false, refusal: "not_found" };
  const parsed = parseUsernameForAdmin(wanted, allowReserved);
  if (!parsed.ok) return { ok: false, refusal: parsed.problem === "reserved" ? "reserved_username" : "bad_username" };
  const username = parsed.username;
  const reserved = parsed.reserved === true;
  for (let attempt = 1; ; attempt++) {
    const row = await deps.db.first<{ username: string | null; workspace_id: string | null; removing: number; taken: number | null }>(
      `SELECT u.username, (SELECT m.workspace_id FROM membership m WHERE m.user_id = u.id ORDER BY m.created_at LIMIT 1) AS workspace_id,
              EXISTS (SELECT 1 FROM account_removal r WHERE r.user_id = u.id) AS removing,
              (SELECT 1 FROM user t WHERE t.id <> u.id AND t.username IS NOT NULL AND replace(t.username, '-', '') = replace(?, '-', '') LIMIT 1) AS taken
         FROM user u WHERE u.id = ?`,
      [username, userId],
    );
    if (row === null) return { ok: false, refusal: "not_found" };
    if (row.removing === 1) return { ok: false, refusal: "removal_in_progress" };
    if (row.username === username) return { ok: true, username, reserved, changed: false };
    if (row.taken === 1) return { ok: false, refusal: "username_taken" };
    const before = row.username !== null && auditableName("username", row.username) ? row.username : null;
    try {
      await deps.db.batch([
        {
          sql: "UPDATE user SET username = ? WHERE id = ? AND username IS ? AND NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.user_id = user.id)",
          params: [username, userId, row.username],
        },
        auditStatement(deps, { event: "username_changed", userId: actor.id, workspaceId: row.workspace_id, subject: userId, detail: { before, after: username, reserved_allowed: reserved ? 1 : 0, ...actorDetail(actor, "username_changed") } }, { onlyAfterOneChange: true }),
      ]);
    } catch (err) {
      // The database's guards (migration 0044) and the unique index: another account has it now.
      if (isPlainUsernameTaken(err) || isUniqueViolation(err)) return { ok: false, refusal: "username_taken" };
      if (!isNotNullViolation(err) || attempt >= SET_TRIES) throw err;
      continue;
    }
    if (row.workspace_id !== null) mailSoon(deps, "username_changed_notice", { userId, workspaceId: row.workspace_id }, (to) => usernameChangedMail(to, row.username, username));
    return { ok: true, username, reserved, changed: true };
  }
}

// ---- The routes ----

/** The admin of a request that passed requireAuth with admin: its session's account, or null. */
function adminIdOf(auth: { session?: { userId: string } }): string | null {
  return auth.session?.userId ?? null;
}

/** One workspace for its page on the Admin page: the account, the plan line, the numbers, the connected computers. Never its content. */
async function workspaceView(deps: Deps, id: string) {
  const row = await deps.db.first<{ name: string; created_at: number; user_id: string | null; username: string | null; email: string | null; status: string | null; is_admin: number | null; joined: number | null; own: number | null; connections: number; deleting: number; site: number; shared: number }>(
    `SELECT w.name, w.created_at, u.id AS user_id, u.username, u.email, u.status, u.is_admin, u.created_at AS joined, w.storage_allowance_bytes AS own,
            (SELECT count(*) FROM api_token k WHERE k.workspace_id = w.id AND k.revoked_at IS NULL) AS connections,
            EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = w.id) AS deleting,
            EXISTS (SELECT 1 FROM setup s WHERE s.workspace_id = w.id) AS site,
            CASE WHEN ${ONE_ACCOUNT_SQL("w.id")} THEN 0 ELSE 1 END AS shared
       FROM workspace w
       LEFT JOIN user u ON u.id = (SELECT m.user_id FROM membership m WHERE m.workspace_id = w.id ORDER BY m.created_at, m.user_id LIMIT 1)
      WHERE w.id = ?`,
    [id],
  );
  if (row === null) return null;
  const u = await usageOf(deps, id);
  const billing = billingConfigured(deps.config);
  const plan = billing ? (await billingRowsOf(deps, [id])).get(id) : undefined;
  return {
    workspace_id: id,
    workspace_name: row.name,
    created_at: row.created_at,
    account: row.user_id === null ? null : { id: row.user_id, username: row.username, email: row.email, status: row.status, admin: row.is_admin === 1, created_at: row.joined },
    deleting: row.deleting === 1,
    used_bytes: u.used,
    allowance_bytes: u.allowance,
    storage_allowance_bytes: row.own,
    over: u.over,
    connections: row.connections,
    ...(billing && plan !== undefined ? { plan: planLineOf(plan, deps.now()), take_back: takeBackOf(plan, row.site === 1, row.shared === 1, deps.now()) } : {}),
  };
}

/** What taking a plan given for free back now leads to (the Edit card's confirmation), by the server's own rules. */
export type TakeBack = { state: PlanLine["state"]; links_down_at: number | null; removal_day: number | null };

/**
 * What the workspace would be if its free plan were taken back now, as setGrant takes it back (its end
 * set to now), or null when it has none that lasts: its standing (planLineOf), and the clock it would
 * be on (clockOf, with the site's own workspace and one with more accounts on none), with when its
 * links come down and its removal day. An exempt workspace, or one on no clock, has both null.
 */
export function takeBackOf(row: BillingRow, site: boolean, shared: boolean, now: number): TakeBack | null {
  if (!grantActive(row, now)) return null;
  const after: BillingRow = { ...row, granted_until: now };
  const clock = clockOf(after, site, now, shared);
  return { state: planLineOf(after, now).state, links_down_at: clock?.linksDownAt ?? null, removal_day: clock?.removalDay ?? null };
}

const NAME_BODY = 'the body must be JSON such as {"name": "Acme"}, with nothing else in it';
const BAD_NAME = "name must be 1 to 80 characters, with no hidden characters";
const USERNAME_BODY = 'the body must be JSON such as {"username": "mara", "allow_reserved": false}, with nothing else in it';
const TRIAL_BODY = 'the body must be JSON such as {"ends": "2027-03-31"}, with nothing else in it';

export function adminEditRoutes(app: Hono, deps: Deps): void {
  /** GET /api/v1/admin/workspaces/:id: one workspace for its page on the Admin page. It only reads. */
  app.get("/api/v1/admin/workspaces/:id", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const id = c.req.param("id");
    if (!WORKSPACE_ID.test(id)) return notFound();
    const view = await workspaceView(deps, id);
    return view === null ? notFound() : json(200, view);
  });

  /** PUT /api/v1/admin/workspaces/:id/name {"name": "..."}: renames the workspace. */
  app.put("/api/v1/admin/workspaces/:id/name", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const adminId = adminIdOf(auth);
    if (adminId === null) return notFound();
    const body = await bodyOf(c.req.raw);
    if (body === null || !exactly(body, ["name"])) return apiError(400, "bad_request", NAME_BODY);
    const id = c.req.param("id");
    if (!WORKSPACE_ID.test(id)) return notFound();
    const done = await renameWorkspace(deps, id, body.name, await actorOf(deps, adminId));
    if (!done.ok) return done.refusal === "not_found" ? notFound() : done.refusal === "bad_workspace_name" ? apiError(400, "bad_workspace_name", BAD_NAME) : removalInProgress();
    return json(200, { workspace_id: id, workspace_name: done.name, changed: done.changed });
  });

  /** PUT /api/v1/admin/accounts/:id/username {"username": "...", "allow_reserved": true|false}: changes the account's username. */
  app.put("/api/v1/admin/accounts/:id/username", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const adminId = adminIdOf(auth);
    if (adminId === null) return notFound();
    const body = await bodyOf(c.req.raw);
    if (body === null || !exactly(body, ["username", "allow_reserved"]) || typeof body.allow_reserved !== "boolean") return apiError(400, "bad_request", USERNAME_BODY);
    const id = c.req.param("id");
    if (!USER_ID.test(id)) return notFound();
    const done = await changeUsername(deps, id, body.username, body.allow_reserved, await actorOf(deps, adminId));
    if (!done.ok) {
      switch (done.refusal) {
        case "not_found":
          return notFound();
        case "bad_username":
          return apiError(400, "bad_username", "username must be 3 to 30 lowercase letters, digits and single hyphens, starting with a letter");
        case "reserved_username":
          return apiError(409, "reserved_username", "the site holds this name back; send allow_reserved true to give it anyway");
        case "username_taken":
          return apiError(409, "username_taken", "another account has this name (hyphens do not count)");
        case "removal_in_progress":
          return removalInProgress();
      }
    }
    return json(200, { account_id: id, username: done.username, reserved: done.reserved, changed: done.changed });
  });

  // The plan and the trial's end exist only with billing.
  if (!billingConfigured(deps.config)) return;

  /** PUT /api/v1/admin/workspaces/:id/plan {"plan": ..., "until": ...}: gives a plan for free, changes its end, or takes it back. */
  app.put("/api/v1/admin/workspaces/:id/plan", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const adminId = adminIdOf(auth);
    if (adminId === null) return notFound();
    const ask = planAskOf(await bodyOf(c.req.raw), deps.now());
    if (ask === "bad_request") return apiError(400, "bad_request", PLAN_BODY);
    if (ask === "bad_until") return apiError(400, "bad_until", BAD_UNTIL);
    const id = c.req.param("id");
    if (!WORKSPACE_ID.test(id)) return notFound();
    const done = await setGrant(deps, id, ask, await actorOf(deps, adminId));
    if (!done.ok) {
      if (done.refusal === "removal_in_progress") return removalInProgress();
      if (done.refusal === "payment_pending") return paymentPending();
      if (done.refusal === "has_everything") return apiError(409, "has_everything", "this workspace has everything already: it is the admin's, or it was made before billing was switched on");
      return notFound();
    }
    return json(200, { workspace_id: id, plan: done.line, changed: done.changed });
  });

  /** PUT /api/v1/admin/workspaces/:id/trial-end {"ends": "YYYY-MM-DD"}: the new last day of the trial. */
  app.put("/api/v1/admin/workspaces/:id/trial-end", async (c) => {
    const auth = await requireAuth(c.req.raw, deps, { admin: true });
    if (auth instanceof Response) return auth;
    const adminId = adminIdOf(auth);
    if (adminId === null) return notFound();
    const body = await bodyOf(c.req.raw);
    if (body === null || !exactly(body, ["ends"])) return apiError(400, "bad_request", TRIAL_BODY);
    const ends = trialEndFrom(body.ends as string, deps.now());
    if (ends === null) return apiError(400, "bad_ends", "ends must be a day from 7 days ahead up to 1 year ahead, written YYYY-MM-DD");
    const id = c.req.param("id");
    if (!WORKSPACE_ID.test(id)) return notFound();
    const done = await setTrialEnd(deps, id, ends, await actorOf(deps, adminId));
    if (!done.ok) {
      if (done.refusal === "removal_in_progress") return removalInProgress();
      if (done.refusal === "bad_ends") return apiError(400, "bad_ends", "ends must be a day from 7 days ahead up to 1 year ahead, written YYYY-MM-DD");
      if (done.refusal === "not_on_trial") return apiError(409, "not_on_trial", "only a workspace on its trial, with no subscription and no free plan, has a trial end to set");
      return notFound();
    }
    return json(200, { workspace_id: id, trial_ends_at: done.ends, returning: done.returning, changed: done.changed });
  });
}

