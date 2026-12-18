// The audit record: what was done, when, and by which account. No platform API and no
// web framework. This file is the only writer of the `audit` table, and src/audit-trim.ts
// (the audit trim, from the admin command and the Worker's scheduled handler only) is the only
// code that deletes its rows.
//
// A row holds the time, the event, the acting account's id, the workspace id, a subject
// id (a session, an account or a workspace) and, for some events, a few numbers. Outside the
// names below it never holds an email, a network address, a sign-in code, a cookie, a token or a
// digest of one. The writer below takes only what a row is meant to hold (ids of the one form every
// row id has, whole numbers, nulls and short lowercase words) and refuses everything
// else, so a mistake in a caller fails loudly in its tests instead of putting a secret
// in the database.
//
// Two narrow exceptions take text (NAME_EVENTS): a workspace's name before and after an admin's
// rename, and an account's username before and after an admin's change, each value held to its own
// rule and length. A workspace's name is stored as it was typed (rework round 5, K8): a person may
// have typed an email address or any other personal detail into it, and the record then holds it,
// for the audit's retention; the site's privacy text must say so (docs/design/admin-edits-design.md,
// decision 13); and the admin's actions name the admin by username (`actor`, ACTOR_EVENTS), so
// the record says who acted also after that account is gone, and the admin's actions on an account
// name that account by username (`username`, SUBJECT_NAME_EVENTS), so a delete does not leave an id
// that resolves to nobody. A name is stored as a JSON string, so
// no quote or backslash in it can end the value; it never holds a control, line break or direction
// character (the name rules refuse them). Wherever a row is shown it is still text, never markup or
// a formula: the Admin page sets it as text, a CSV export and the server command make it inert
// (src/audit-view.ts). The rows of an account outlive its delete: only the audit trim deletes rows.
import type { Deps, Stmt, Value } from "./ports.ts";
import { usernameShapeOk } from "./usernames.ts";
import { oldNameShapeOk, parseWorkspaceName } from "./workspace-name.ts";

export const AUDIT_EVENTS = [
  "first_admin",
  "signin_link_sent",
  "signin_link_printed",
  "signin",
  "signout",
  "signout_everywhere",
  "session_revoked",
  "allowance_set",
  "email_change_requested",
  "email_changed",
  "email_changed_on_server",
  "connection_confirmed",
  "connection_refused",
  "connection_collected",
  "connection_mail_not_sent",
  "token_renamed",
  "token_revoked",
  // A token revoked by itself (DELETE /api/v1/token), as the desktop app drops its connection.
  "token_ended_itself",
  "invite_sent",
  "invite_resent",
  "invite_cancelled",
  "invite_accepted",
  "account_disabled",
  "account_enabled",
  "account_deleted",
  // 0.1.62: undoing a delete that removed nothing yet, and the billing sweep's warnings and removals.
  "account_removal_undone",
  "billing_warning_sent",
  "billing_removal_started",
  "billing_removal_step",
  "billing_removal_finished",
  "billing_content_removed",
  "billing_removal_stopped",
  "billing_warning_claim_cleared",
  "billing_checkout_paid_unlinked",
  "billing_price_mismatch",
  "tour_access_changed",
  "media_access_changed",
  "viewer_link_sent",
  "viewer_signin",
  "terms_agreed",
  "billing_checkout_started",
  "billing_changed",
  "billing_checkout_mismatch",
  "billing_checkout_unmatched",
  "billing_second_subscription",
  "billing_unlinked_subscription",
  "billing_payment_failed",
  "billing_risk",
  "billing_cancelled_for_deletion",
  // A delete's other steps at Stripe (rework round 6, N4): the open invoices it voided (`count`), and an open
  // checkout it expired; each with who did it (`actor`, or `by` billing_sweep).
  "billing_invoices_voided",
  "billing_checkout_expired",
  "billing_stale_confirmed",
  "billing_answer_refused",
  "data_exported",
  // 0.1.66: a low storage mail was taken by the mail server (src/storage-alert.ts).
  "storage_mail_sent",
  // The admin cleared a workspace's unconfirmed storage mail claims (storage-sweep --clear-claim).
  "storage_mail_claim_cleared",
  // 0.1.78: the audit trim deleted old rows, and an operator put a workspace's rows on hold or took them off (src/audit-trim.ts).
  "audit_trimmed",
  "audit_hold_on",
  "audit_hold_off",
  // A mail the person was told was on its way (a sign-in link, an email change's link or notice,
  // a viewer link) that the mail server did not take: which mail, and the client's reason word.
  "mail_not_sent",
  // A workspace's credit line switched off or on again (src/credit.ts): ids only.
  "credit_line_changed",
  // A workspace's brand on its shared pages (src/workspace-brand.ts): its link or colour changed,
  // its logo sent or replaced, its logo removed. Ids only.
  "brand_changed",
  "brand_logo_set",
  "brand_logo_removed",
  // A workspace's own stamp (src/workspace-brand.ts): its choice or its corner changed. Ids only.
  "brand_stamp_changed",
  // An upload address row whose stored key does not match its own fields (only hand-written SQL can
  // make one, src/direct-record.ts) was deleted without touching storage: the row's id as the subject,
  // its workspace, and the stored key, so an operator can find the object. Never a name.
  "direct_put_unreadable",
  // Plan 7c: an admin changed a scheduled job on the Admin page (src/jobs.ts): how often or when it
  // runs, turned it off or on, or asked for Run now or a trial run. The admin's id, and the job's name
  // and its numbers as the detail; never a workspace.
  "job_schedule_changed",
  "job_paused",
  "job_resumed",
  "job_run_queued",
  "job_trial_queued",
  // Plan 7c: an admin started the scheduled jobs, after which the tick runs them and the hosting's
  // separate commands no longer do. The admin's id; no detail.
  "jobs_started",
  // Plan 7c: the operator stopped the scheduled jobs (`jobs-stop`), the way back from Start: the
  // separate commands run their jobs again. Recorded under the operator's fixed id; no detail.
  "jobs_stopped",
  // Open sign-up (src/signup.ts): an account made by following a sign-up link. The new account's
  // and workspace's ids; no detail.
  "signup_completed",
  // The notice to a workspace's owner after many deletions (src/deletion-notice.ts) was not sent: the
  // owner's id and the workspace's; the detail says why (a mail client's word, `failed`, `no_address`
  // or `limit_site`) and how many items were counted. Never an address.
  "deletion_notice_not_sent",
  // The admin's edits of one workspace on the Admin page (src/admin-edit.ts), each one row in the batch
  // of its change, with the admin's username at that moment (`actor`) and the value before and after:
  // a plan given for free or taken back (`plan`/`plan_was`, `until`/`until_was`), the trial's end
  // (`ends`/`ends_was`, `returning`), the workspace's name and the account's username (`before`/`after`,
  // the one place text that is not a word is recorded, each value held to its own rule: NAME_EVENTS).
  "plan_granted",
  "trial_end_set",
  "workspace_renamed",
  "username_changed",
  // Part 2c of the admin edits: the actions that left no row before. An admin's delete that began
  // removing an account's files (src/account-removal.ts; the account's username, `account_deleted`
  // follows when it ends); a version of the terms published on the server (`terms publish`, the
  // version as the subject); and the server commands that change something outside the database:
  // `monitor --forget-safety-copy`, `files-copy` (its counts, and `remove_extra`), `r2-check`
  // (its verdict) and `mail-check --send-to` (whether the mail server took it, never the address).
  // The server's rows are recorded under the operator's fixed id (OPERATOR_ACTOR) with `by: "cli"`.
  "account_delete_started",
  "terms_published",
  "safety_copy_forgotten",
  "files_copied",
  "buckets_checked",
  "mail_check_sent",
  // The billing sweep forgot a content-removed mark that no longer counts (rework round 4, H3a): the
  // workspace subscribed, was given a plan for free, or has an allowance with no subscription since. The
  // detail has the mark's time, the warnings it cleared with it, and the reason.
  "content_mark_cleared",
  // The billing sweep started a stale cycle of warnings over (staleCycle, rework round 5 K1): the detail says which
  // clock (content or dormant), the newest day the old cycle named, the warnings it deleted, and the reason.
  "warning_cycle_restarted",
  // The "about to do this" row (0.1.119): written before an action that deletes or replaces customer data acts where
  // one write cannot hold the act and its record (at Stripe, in the buckets), so a crash between leaves proof it was
  // started. The detail names the action (`action`: subscription_cancel, checkout_expire, invoices_void, files_copy)
  // and who (`actor`, or `by`); its result row follows when the act's answer came.
  "action_started",
  // Plan 14, changing plan (src/plan-change.ts): a subscriber confirmed a change, written with its taking in hand and
  // before Stripe is asked to change anything (`plan`, `plan_was`, the amount due today and its currency, `again` for
  // a confirmation sent again after a lost answer); and its outcome (`outcome`: changed, bank_approval, processing,
  // card_failed, refused, stripe_refused, no_answer, expired, cleaned_up, paid_unapplied, refunded, stuck, credited; with
  // `plan`, `plan_was`, and `voided`, `void_due`, `bank`, `late`, `differs`, `credited`, `credit_failed` or
  // `credit_over_cap` where they apply), written by the account (its confirmation or its
  // own preview's clean-up), by Stripe's notice under no account, or by the billing sweep (the server's id, `by`
  // billing_sweep). Never a Stripe id. Plan 14 step 3 (a move to Personal scheduled for the end of the paid period):
  // requested with amount 0; outcomes scheduled, refused, stripe_refused, and from the settling changed (the day came),
  // schedule_gone (released, edited or ended outside the site), released, failed, released_for_deletion, undo_late (the
  // day came while an undo was open: done, for a person), changed_while_stuck, undo_unavailable, released_after_change
  // (our schedule released after the day), schedule_gone_after_change, schedule_restored, unchecked_released (a confirmation's
  // schedule released when its amount check never got an answer), changed_unchecked (the day came on an unchecked move:
  // for a person) (DOWN_OUTCOMES, src/plan-change-down-rules.ts);
  // credit_used on paid_unapplied when credit paid the change's invoice. A delete that
  // finds a change's invoice paid writes paid_unapplied with at_deletion, amount and currency; several paid change
  // invoices in the window are summed, with several 1.
  "plan_change_requested",
  "plan_change_outcome",
  // Plan 14 step 3: the account undid its scheduled move to Personal ("Keep my current plan"): `plan`, `plan_was`,
  // `by` account.
  "plan_change_undone",
  // Plan 14, rework round 4 F2: the operator removed a workspace's plan change (`plan-change clear`), under the operator's
  // fixed id with `by` cli and the state it was in; `paid_handled` 1 when cleared with --paid-handled (Plan 14 step 3).
  "plan_change_cleared",
  // The ideas board (Plan 22, src/ideas.ts): an admin's change of an idea, each one row in the batch of its change,
  // with the idea as the subject, no workspace, the admin's username at that moment (`actor`) and the values before
  // and after: approved (`state_before`/`state_after`, `reason_cleared`), declined (the states, `reason_changed`,
  // `reason` 1 when it has one), hidden and shown again (the states), edited (`area_before`/`area_after`,
  // `title_changed`, `body_changed`), its roadmap status and version set (`status_before`/`status_after`,
  // `version_before`/`version_after`, digits and dots or null), and merged (the states, `into` the kept idea's id,
  // `votes_from_merged`, `repointed`). A title, a description or a decline reason is longer than a row may hold:
  // the text before and after is in idea_change rows named by this row's id (migration 0052), never here; the audit
  // trim deletes them with this row.
  "idea_approved",
  "idea_declined",
  "idea_hidden",
  "idea_unhidden",
  "idea_edited",
  "idea_status_set",
  "idea_merged",
] as const;
export type AuditEvent = (typeof AUDIT_EVENTS)[number];

/**
 * The admin's and the server operator's actions: the rows the viewer's "Admin actions" shows, the
 * rows `audit --admin` prints, and the rows the trim keeps for AUDIT_ADMIN_KEEP_DAYS
 * (src/audit-trim.ts). Every other event is something an account, a visitor, Stripe or a scheduled
 * job did.
 */
export const ADMIN_EVENTS = [
  "first_admin",
  "signin_link_printed",
  "email_changed_on_server",
  "allowance_set",
  "plan_granted",
  "trial_end_set",
  "workspace_renamed",
  "username_changed",
  "account_disabled",
  "account_enabled",
  "account_delete_started",
  "account_deleted",
  "account_removal_undone",
  "invite_sent",
  "invite_resent",
  "invite_cancelled",
  "job_schedule_changed",
  "job_paused",
  "job_resumed",
  "job_run_queued",
  "job_trial_queued",
  "jobs_started",
  "jobs_stopped",
  "audit_hold_on",
  "audit_hold_off",
  "audit_trimmed",
  "storage_mail_claim_cleared",
  "billing_warning_claim_cleared",
  "terms_published",
  "safety_copy_forgotten",
  "files_copied",
  "buckets_checked",
  "mail_check_sent",
  // An admin's delete cancelling the workspace's subscription (rework round 5, K2); the billing sweep's own
  // (by billing_sweep) is no admin action.
  "billing_cancelled_for_deletion",
  // And its other steps at Stripe (rework round 6, N4), by the same rule.
  "billing_invoices_voided",
  "billing_checkout_expired",
  // The row before such a step (0.1.119), by the same rule: the sweep's own (by billing_sweep) is no admin action.
  "action_started",
  "plan_change_cleared",
  "idea_approved",
  "idea_declined",
  "idea_hidden",
  "idea_unhidden",
  "idea_edited",
  "idea_status_set",
  "idea_merged",
] as const satisfies readonly AuditEvent[];

/** The SQL list of ADMIN_EVENTS, for `event IN (...)`. Fixed text: every entry is a word. */
export const ADMIN_EVENTS_SQL = ADMIN_EVENTS.map((e) => `'${e}'`).join(", ");

/** The id the server's own rows are written under: the billing sweep's and the operator's commands'. */
const SERVER_ACTOR_ID = "usr_000000000000000000000000";

/**
 * The one SQL rule of an admin action (rework round 6, N2), for the page's filter and the trim's keep period alike:
 * an event of ADMIN_EVENTS, but not the billing sweep's own row (by billing_sweep, under no account or the server's
 * id). `p` is the table's alias with its dot ("a.") or "" for none. Fixed text: no parameter.
 */
export function adminActionSql(p: string): string {
  return (
    `(${p}event IN (${ADMIN_EVENTS_SQL}) AND NOT (coalesce(json_extract(${p}detail, '$.by'), '') = 'billing_sweep' AND coalesce(${p}user_id, '${SERVER_ACTOR_ID}') = '${SERVER_ACTOR_ID}')` +
    // Rows an earlier build wrote for the sweep under the all-zero id with no `by` (rework round 7, Q5): the command
    // line never writes these events, so under that id they are the sweep's, never an operator's.
    ` AND NOT (${p}event IN (${SWEEP_ONLY_EVENTS_SQL}) AND coalesce(${p}user_id, '') = '${SERVER_ACTOR_ID}'))`
  );
}

/**
 * The admin events the command line never writes (checked against src/node/admin.ts, src/terms.ts and src/jobs.ts):
 * under the all-zero id they can only be the billing sweep's (rework round 7, Q5).
 */
export const SWEEP_ONLY_EVENTS: readonly AuditEvent[] = ["account_deleted", "billing_cancelled_for_deletion", "account_disabled", "account_enabled"];
const SWEEP_ONLY_EVENTS_SQL = SWEEP_ONLY_EVENTS.map((e) => `'${e}'`).join(", ");


/** The mails a `mail_not_sent` row names: each one sent after its answer, which told the person it was on its way. */
export type UnsentMail = "signin_link" | "email_change_link" | "email_change_notice" | "viewer_link" | "signup_link" | "workspace_renamed_notice" | "username_changed_notice";

/** The line when even the row for a mail that was not sent could not be written. Fixed text. */
export const MAIL_NOT_RECORDED = "mail: a mail that was not sent could not be recorded either";

/**
 * Records that a mail sent after its answer was not taken by the mail server: one `mail_not_sent`
 * row with which mail and `reason` (a mail client's fixed word, or `failed`), and the ids the
 * caller gives; never an address. Never throws: a row that cannot be written is the fixed line.
 * On both targets, so a failure leaves a trace where logs do not last.
 */
export async function recordMailNotSent(deps: Deps, mail: UnsentMail, reason: string, ids: { userId?: string | null; workspaceId?: string | null; subject?: string | null } = {}): Promise<void> {
  try {
    await deps.db.batch([auditStatement(deps, { event: "mail_not_sent", userId: ids.userId ?? null, workspaceId: ids.workspaceId ?? null, subject: ids.subject ?? null, detail: { mail, reason } })]);
  } catch {
    console.error(MAIL_NOT_RECORDED);
  }
}

export type AuditEntry = {
  event: AuditEvent;
  /** The id of the account that acted. */
  userId?: string | null;
  /** The id of the workspace it happened in. */
  workspaceId?: string | null;
  /** The id of what was acted on: a session, an account, a workspace, a token, a connect request, an invite, a viewer code, a viewer session or a version of the terms. */
  subject?: string | null;
  /**
   * A flat record of at most 8 entries. A value is a whole number, null (such as an
   * allowance that is the site's default) or a short lowercase word.
   */
  detail?: Record<string, number | string | null> | null;
};

/**
 * The form of every row id in this codebase, as `newId` in src/auth.ts makes them: a
 * prefix of two to four lowercase letters (`ws`, `usr`, `tok`, `tour`, `ch`, `st`, `up`,
 * and `aud` here), an underscore and 24 lowercase hex characters. A token, a sign-in
 * code and a session secret have more hex than that, so none of them is an id.
 */
const ROW_ID = /^[a-z]{2,4}_[0-9a-f]{24}$/;

/** A detail key or text value: a lowercase letter, then at most 39 lowercase letters, digits and underscores. */
const WORD = /^[a-z][a-z0-9_]{0,39}$/;

/**
 * The prefix of a token (`dp_`), a sign-in code (`dpl_`), an email-change code (`dpe_`), a
 * device code (`dpd_`), an invite code (`dpi_`), a viewer code (`dpv_`), a session secret
 * (`dps_`) or a viewer session secret (`dpw_`) with hex after it: a word can be most of one.
 */
const SECRET_PREFIX = /dp[lsedivw]?_[0-9a-f]{8}/;

/** 32 or more hex characters in a row: a digest, or the random part of a secret. */
const LONG_HEX = /[0-9a-f]{32}/;

/** Keys that name a part of every object. Refused, so a reader of the JSON can never be confused by one. */
const OBJECT_PARTS = new Set(["__proto__", "constructor", "prototype"]);

/** The most entries a detail may have. */
const MAX_DETAIL_ENTRIES = 8;

/** The one refusal for anything that must not be recorded. Fixed text: it never repeats the value. */
function refuse(): never {
  throw new Error("audit: a value that must not be recorded");
}

/** An id field: absent or null, or a row id. */
function idField(v: unknown): string | null {
  if (v === undefined || v === null) return null;
  if (typeof v !== "string" || !ROW_ID.test(v)) refuse();
  return v;
}

/** True when `s` is a word the audit record takes as a detail value: its shape, and no part of a secret. */
export function recordableWord(s: unknown): s is string {
  return typeof s === "string" && WORD.test(s) && !SECRET_PREFIX.test(s) && !LONG_HEX.test(s);
}

/** Throws unless `s` is a word that is no part of a secret. */
function checkWord(s: unknown): asserts s is string {
  if (typeof s !== "string" || !WORD.test(s) || SECRET_PREFIX.test(s) || LONG_HEX.test(s)) refuse();
}

/**
 * A storage key in the private store as an upload address row may hold one (migration 0034): `u/` or
 * `m/`, then lowercase letters, digits, dots, underscores, slashes and hyphens, at most 200 in all.
 * Taken only as the `storage_key` of a direct_put_unreadable row, and only without a run of 32 hex
 * characters or a secret's prefix, as every other value.
 */
const STORAGE_KEY = /^[um]\/[a-z0-9._\/-]{1,198}$/;

/**
 * The admin's actions whose detail names the admin by username as it was at that moment (`actor`),
 * so the record says who acted also once that account is gone. A username of its shape, or null for
 * an account without one.
 */
export const ACTOR_EVENTS: ReadonlySet<string> = new Set([
  "plan_granted",
  "trial_end_set",
  "workspace_renamed",
  "username_changed",
  "allowance_set",
  "account_disabled",
  "account_enabled",
  "account_delete_started",
  "account_deleted",
  "account_removal_undone",
  // Every other admin action an admin's account does records the admin's username too (rework round 5, K6).
  "invite_sent",
  "invite_resent",
  "invite_cancelled",
  "job_schedule_changed",
  "job_paused",
  "job_resumed",
  "job_run_queued",
  "job_trial_queued",
  "jobs_started",
  "billing_cancelled_for_deletion",
  "billing_invoices_voided",
  "billing_checkout_expired",
  "action_started",
  // The ideas board's admin changes (src/ideas.ts).
  "idea_approved",
  "idea_declined",
  "idea_hidden",
  "idea_unhidden",
  "idea_edited",
  "idea_status_set",
  "idea_merged",
]);

/**
 * The username of the account `userId` as an admin action records it (`actor`): its username when it has
 * one the record can hold, else null (rework round 5, K6).
 */
export async function actorNameOf(db: { first<T>(sql: string, params?: Value[]): Promise<T | null> }, userId: string): Promise<string | null> {
  const row = await db.first<{ username: string | null }>("SELECT username FROM user WHERE id = ?", [userId]);
  return actorNameFrom(row?.username ?? null);
}

/** The same from a username already read with another statement (the jobs' routes read it with their own row, so no call more). */
export function actorNameFrom(name: string | null | undefined): string | null {
  return typeof name === "string" && auditableName("username", name) ? name : null;
}

/**
 * The two events that record text that is not a word, and the rule each value is held to: a
 * workspace's name before and after a rename (src/workspace-name.ts: 1 to 80 characters, trimmed,
 * nothing hidden), and an account's username before and after a change (the shape rule of
 * src/usernames.ts; `before` may be null, an account without one). Nothing else of any event is text.
 */
const NAME_EVENTS: Readonly<Record<string, Readonly<Record<string, "workspace" | "workspace_or_null" | "old_workspace" | "username" | "username_or_null">>>> = {
  // The old name whole (oldNameForRecord, rework round 4 H6), or null for one with nothing left.
  workspace_renamed: { before: "old_workspace", after: "workspace" },
  username_changed: { before: "username_or_null", after: "username" },
};

/**
 * True when `value` may be recorded as a name of this kind: held to its rule, at most its length,
 * with no part of a secret (as every recorded value), so it can never be more than the name it is.
 * The rename and the username change refuse a name this refuses before anything changes.
 */
export function auditableName(kind: "workspace" | "workspace_or_null" | "old_workspace" | "username" | "username_or_null", value: unknown): boolean {
  if (value === null) return kind === "username_or_null" || kind === "workspace_or_null" || kind === "old_workspace";
  if (kind === "old_workspace") return typeof value === "string" && !SECRET_PREFIX.test(value) && !LONG_HEX.test(value) && oldNameShapeOk(value);
  if (typeof value !== "string" || SECRET_PREFIX.test(value) || LONG_HEX.test(value)) return false;
  return kind === "workspace" || kind === "workspace_or_null" ? parseWorkspaceName(value) === value : usernameShapeOk(value);
}

/**
 * The admin's actions on an account whose detail names that account by its username (`username`),
 * so the record says who it was also after the account is deleted: a username of its shape, or null
 * for an account without one.
 */
export const SUBJECT_NAME_EVENTS: ReadonlySet<string> = new Set(["account_disabled", "account_enabled", "account_delete_started", "account_deleted", "account_removal_undone"]);

/** The detail as JSON text, or null when there is none. */
function detailText(detail: unknown, event?: string): string | null {
  if (detail === undefined || detail === null) return null;
  if (typeof detail !== "object" || Array.isArray(detail)) refuse();
  const proto: unknown = Object.getPrototypeOf(detail);
  if (proto !== Object.prototype && proto !== null) refuse();
  const entries = Object.entries(detail as Record<string, unknown>);
  if (entries.length > MAX_DETAIL_ENTRIES) refuse();
  // Built on no prototype, so no key can be anything but an entry.
  const out: Record<string, number | string | null> = Object.create(null);
  for (const [key, value] of entries) {
    checkWord(key);
    if (OBJECT_PARTS.has(key)) refuse();
    if (value === null) {
      out[key] = null;
    } else if (typeof value === "number") {
      if (!Number.isSafeInteger(value)) refuse();
      out[key] = value;
    } else if (event === "direct_put_unreadable" && key === "storage_key") {
      if (typeof value !== "string" || !STORAGE_KEY.test(value) || SECRET_PREFIX.test(value) || LONG_HEX.test(value)) refuse();
      out[key] = value;
    } else if (event === "idea_status_set" && (key === "version_before" || key === "version_after")) {
      // A version of the roadmap (src/ideas.ts): digits and dots, at most 20 characters; null is taken above.
      if (typeof value !== "string" || value.length > 20 || !/^[0-9]+(?:\.[0-9]+)*$/.test(value)) refuse();
      out[key] = value;
    } else if (key === "actor" && event !== undefined && ACTOR_EVENTS.has(event)) {
      if (!auditableName("username", value)) refuse();
      out[key] = value as string;
    } else if (key === "username" && event !== undefined && SUBJECT_NAME_EVENTS.has(event)) {
      if (!auditableName("username_or_null", value)) refuse();
      out[key] = value as string | null;
    } else if (event !== undefined && Object.hasOwn(NAME_EVENTS, event) && Object.hasOwn(NAME_EVENTS[event]!, key)) {
      if (!auditableName(NAME_EVENTS[event]![key]!, value)) refuse();
      out[key] = value as string;
    } else {
      checkWord(value);
      out[key] = value;
    }
  }
  return JSON.stringify(out);
}

/** A new audit row id: "aud_" and 24 lowercase hex characters, the form every row id has. */
export function newAuditId(): string {
  let s = "aud_";
  for (const b of crypto.getRandomValues(new Uint8Array(12))) s += b.toString(16).padStart(2, "0");
  return s;
}

/**
 * The statement that records one event, for the caller to run in the same batch as the
 * action itself, so the record and the action are written together or not at all.
 * Nothing is written by calling this. The time is `deps.now()`. With `onlyAfterOneChange`,
 * the row also guards the batch: placed right after another statement, it fails (and so
 * undoes the batch) unless that statement changed exactly one row. With `onlyIf`, the row is
 * written only while that SQL condition holds (and nothing fails when it does not); the row's
 * id is the statement's first value, so a caller can look up whether it was written.
 *
 * Throws `Error("audit: unknown event")` for an event outside `AUDIT_EVENTS`, and
 * `Error("audit: a value that must not be recorded")` when:
 *
 * - `userId`, `workspaceId` or `subject` is neither null nor a row id
 *   (`^[a-z]{2,4}_[0-9a-f]{24}$`);
 * - the detail is not a plain flat record of at most 8 entries;
 * - a detail key, or a detail value that is text, is not a word
 *   (`^[a-z][a-z0-9_]{0,39}$`, so never empty), is `__proto__`, `constructor` or
 *   `prototype` as a key, or holds most of a token, a sign-in code, a session secret or
 *   a digest;
 * - a detail value is anything but such a word, a safe whole number or null.
 *
 * So, outside a workspace's name as it was typed (NAME_EVENTS), no email, network address, cookie,
 * token, code or digest can pass. Neither message
 * repeats the value. The JSON of the largest detail is under 1000 bytes, the most the
 * table takes.
 */
export function auditStatement(deps: Deps, e: AuditEntry, opts: { onlyAfterOneChange?: boolean; onlyAfterChanges?: number; onlyIf?: { sql: string; params: Value[] }; userOfToken?: string; id?: string } = {}): Stmt {
  // `id`: the row's id given by the caller (newAuditId), so one row tried twice, or in two forms, is one row at most
  // (rework round 8, R1): the second write finds the id taken.
  if (opts.id !== undefined && !/^aud_[0-9a-f]{24}$/.test(opts.id)) throw new Error("audit: bad id");
  if (typeof e.event !== "string" || !(AUDIT_EVENTS as readonly string[]).includes(e.event)) throw new Error("audit: unknown event");
  // With userOfToken (a connected app's request, rework round 4 H1a): the account the token belongs to
  // (api_token.user_id, migration 0025), read in the same statement, as the row's account.
  if (opts.userOfToken !== undefined) {
    if (!/^tok_[0-9a-f]{24}$/.test(opts.userOfToken) || (e.userId !== null && e.userId !== undefined)) throw new Error("audit: bad token");
    if (opts.onlyIf !== undefined) throw new Error("audit: token owner with onlyIf");
    const plain = auditStatement(deps, { ...e, userId: null }, { ...opts, userOfToken: undefined });
    // The fourth value (user_id) becomes the owner's lookup; its parameter is the token's id.
    const sql = plain.sql.replace(/, \?, \?, \?, \?\)$/, ", (SELECT t.user_id FROM api_token t WHERE t.id = ?), ?, ?, ?)");
    const params = [...(plain.params as Value[])];
    const userAt = params.length - 4;
    params[userAt] = opts.userOfToken;
    return { sql, params };
  }
  const userId = idField(e.userId);
  const workspaceId = idField(e.workspaceId);
  const subject = idField(e.subject);
  const detail = detailText(e.detail, e.event);
  const values = [opts.id ?? newAuditId(), deps.now(), e.event, userId, workspaceId, subject, detail];
  if (opts.onlyIf !== undefined) {
    return { sql: `INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${opts.onlyIf.sql}`, params: [...values, ...opts.onlyIf.params] };
  }
  // With onlyAfterChanges (the audit trim's record of one delete, rework round 2 D3) the same guard for
  // that many rows: the record and the delete it counts are written together or not at all.
  if (opts.onlyAfterChanges !== undefined) {
    if (!Number.isSafeInteger(opts.onlyAfterChanges) || opts.onlyAfterChanges < 1) throw new Error("audit: bad change count");
    return { sql: "INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, CASE WHEN changes() = ? THEN ? END, ?, ?, ?, ?, ?)", params: [values[0]!, opts.onlyAfterChanges, ...values.slice(1)] };
  }
  return {
    // With onlyAfterOneChange the row is the guard of a batch: it must come right after the
    // statement it judges, and unless that statement changed exactly one row its time is
    // NULL, which the column refuses, so the whole batch is undone. changes() is the count
    // of the last statement that finished on the connection, on both targets.
    sql:
      opts.onlyAfterOneChange === true
        ? "INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, CASE WHEN changes() = 1 THEN ? END, ?, ?, ?, ?, ?)"
        : "INSERT INTO audit (id, at, event, user_id, workspace_id, subject, detail) VALUES (?, ?, ?, ?, ?, ?, ?)",
    params: values,
  };
}
