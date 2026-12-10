// The billing sweep (0.1.62, Plan 2l items 7 and 8): the housekeeping that mails the three
// warnings before a workspace's content is removed, and, only with BILLING_REMOVAL=on, removes
// the content of a workspace whose warnings all went out and whose removal day has come. The
// rules of the clock are src/removal-rules.ts; the mails are src/removal-mail.ts; the removal
// itself is an account delete's own steps (src/account-removal.ts), never a second deletion path.
//
// It runs only from outside the web app: the server's admin command `billing-sweep` (Node,
// src/node/admin.ts) and the Worker's scheduled handler (src/cloudflare/entry.ts). No route of
// the app reaches it, so no HTTP request, an admin's included, can start a removal, and no request
// path sends a warning mail. One sweep runs at a time (a lock row in rate_counter); a second one
// started meanwhile does nothing.
//
// A workspace's content is removed only when ALL of these hold, each read at the moment of the
// removal (the numbers are the list in the README):
// 1. billing is on, and the workspace is on the trial's or an ended subscription's clock
//    (clockOf: not exempt, not the admin's, not an existing account, no allowance set by hand,
//    not the workspace the site was set up with, exactly one account), that account active and
//    no admin;
// 2. its removal day has come and the stored end of its 90 days has passed;
// 3. all three warnings for THIS removal day were accepted by the mail server, the first at
//    least 29 days and the last at least 20 hours before now, none left unconfirmed, and no
//    stored time is ahead of the clock;
// 4. the account's address is the one the warnings went to;
// 5. Stripe, asked right then, gives a definite answer: no subscription and no customer on record
//    (a trial), or a subscription of the record's customer that is not live. One Stripe never
//    leaves (`canceled`, `incomplete_expired`) is over; any other (`unpaid`, `paused`,
//    `incomplete`) is cancelled at Stripe first, and the removal goes on only once Stripe said
//    `canceled`. Every checkout this site made for the workspace is expired at Stripe, none is
//    pending on the record, and records more than 7 days past their expiry are cleared first. A
//    404, a timeout, a permission error or any unexpected answer holds it back; a live status is
//    stored as Stripe says it and holds it back;
// 6. no export of the workspace is in progress or was started in the last hour (exportInProgress);
// 7. this run has started or continued fewer than REMOVALS_PER_RUN removals, and the sweeps fewer
//    than REMOVALS_PER_DAY in the last 24 hours (from the audit record); the sweep is no dry run;
// 8. the server's clock and Stripe's (the Date of a Stripe answer of this run, or one request for
//    the configured price) are within an hour of each other.
// The start is one guarded batch that disables the account (sessions ended, codes spent, as an
// admin's disable does) and records the removal, under the same conditions read again in SQL. From
// then on the account cannot sign in, its tokens are refused and nothing of the workspace is
// served. Before EVERY pass of its steps the workspace is read again: a live subscription (stored
// or at Stripe), a checkout made after the start or not expired, a workspace that left the clock,
// or one whose removal day, read again, is not reached (its trial's end moved) STOPS the removal for good, before anything is cancelled or deleted: the account stays
// disabled with its removal record, so the admin can look at it and undo it, the audit record gets
// billing_removal_stopped (a billing problem on the Admin page), and no sweep continues it. Audit
// rows: billing_removal_started (counts), billing_removal_step (files left after each pass), the
// deletion's own account_deleted, and billing_removal_finished, with ids and counts only.
//
// Content removed, account kept (the owner's decision of 2026-12-01, migration 0047): the removal of a
// workspace on the trial's or an ended subscription's clock removes its content only (`work` with
// keepAccount): the account is active again at the end, signs in by link, and finds an empty,
// read-only workspace; the audit row is billing_content_removed in place of account_deleted. From then
// the dormant account's clock runs (dormantClockOf): its four warnings, then, under the same eight
// conditions, the account and the workspace are removed completely with the admin's delete's steps.
// A mark that no longer counts (the workspace subscribed since) is cleared at the start of each sweep.
// On a database before 0047 the sweep sends no warning and removes nothing.
import { CALLS_AT_THE_END, DISABLED_TOURS, aloneIn, filesParams, filesSql, readTarget, work } from "./account-removal.ts";
import { beforeKeptToo, discardKeptStatements } from "./kept.ts";
import { exportInProgress, exportStreaming } from "./export.ts";
import { noteJobEnded, noteJobRan } from "./job-runs.ts";
import { auditStatement } from "./audit.ts";
import { BILLING_COLUMNS_SQL, PAID_COLUMNS_SQL, billingColumnsSql, freePlanEndedAtOf, grantSql, grantedPlanToo, trialEndToo, type WithEnd, trialEndOf, trialUsedBefore, DAY, LAPSED_STATUSES, LIVE_STATUSES, PLANS, REMOVAL_MS, WORKSPACE_IS_ADMIN_SQL, trialEndSql, billingConfigured, isFinal, isLive, offerOf, type BillingRow } from "./billing-rules.ts";
import { isBeforePaid, lookupForm, pricesOf } from "./billing-prices.ts";
import { checkoutBeforeRemoval, prepareDeletion, recheckPrice, repairPaidCheckout, settlePlanChanges, subscriptionBeforeRemoval } from "./billing.ts";
import { SUBREQUEST_BUDGET, metered } from "./budget.ts";
import { linkOrigin } from "./mail.ts";
import { canMailLinks, isNotNullViolation, mailOf, type Config, type Db, type Deps } from "./ports.ts";
import { dormantMail, warningMail } from "./removal-mail.ts";
import { CLOCK_SKEW_MS, CONTENT_REMOVED_SQL, DORMANT_MS, DORMANT_STAGES, ONE_ACCOUNT_SQL, deleteExactly, warningCounts, accountRemovalDayOf, contentRemovalDayOf, REMOVALS_PER_DAY, REMOVALS_PER_RUN, SWEEP_ACTOR, anyClockOf, clockOf, dormantClockOf, isBeforeContentRemoved, notDueReason, planOf, removalSwitchedOn, staleCycle, type Clock, type DormantStage, type WarningStage } from "./removal-rules.ts";
import { DORMANT_WARNINGS_JSON_SQL, WARNINGS_JSON_SQL, emailSha256, warningsOf } from "./removal-store.ts";
import { clearOldClaims, youngClaims } from "./storage-alert.ts";

/**
 * Condition 6: whether a download of the workspace ("Download all my data", src/export.ts) is in
 * progress, on the sweep's own clock: a ticket asked for and not opened yet, or a download not
 * ended (the export's own rule and row). One database call, a read. Asked before the start and
 * before every pass: an export in progress holds the removal (never stops it).
 */
export const exportCheck = (deps: Deps, workspaceId: string): Promise<boolean> => exportInProgress(deps, workspaceId, deps.now());

/** How long downloads may hold one removal day's removal, from the first hold (third review L1). */
export const EXPORT_HOLD_MS = 24 * 3_600_000;

/**
 * Whether a download holds the removal now: one in progress (`busy`, the export's own rule) holds
 * it for at most EXPORT_HOLD_MS from the first time it held this removal day's removal (noted on
 * the last warning's row); after that only a download being sent at that very moment holds it, so
 * asking again and again cannot keep the content forever. A crashed download stops counting after
 * the export's own RUNNING_MS. Up to three calls; a dry run writes nothing.
 */
async function exportHolds(deps: Deps, ws: string, busy: (deps: Deps, ws: string) => Promise<boolean>): Promise<boolean> {
  if (!(await busy(deps, ws))) return false;
  const now = deps.now();
  const last = await deps.db.first<{ removal_at: number; since: number | null }>(
    "SELECT removal_at, export_hold_since AS since FROM billing_warning WHERE workspace_id = ? AND stage = 1 AND sent_at IS NOT NULL ORDER BY removal_at DESC LIMIT 1",
    [ws],
  );
  if (last === null) return true;
  if (last.since === null) {
    await deps.db.run("UPDATE billing_warning SET export_hold_since = ? WHERE workspace_id = ? AND stage = 1 AND removal_at = ? AND export_hold_since IS NULL", [now, ws, last.removal_at]);
    return true;
  }
  if (now - last.since < EXPORT_HOLD_MS) return true;
  return exportStreaming(deps, ws, now);
}

/** The most checkouts of one workspace the last check asks Stripe about; more holds the removal back. */
export const CHECKOUTS_ASKED = 10;
/** The most warning mails one sweep sends (or tries); the rest wait for the next, those due longest first. */
export const MAILS_PER_RUN = 50;
/** How far the server's clock and Stripe's may be apart before nothing is removed. */
export const CLOCK_TOLERANCE_MS = 3_600_000;
/** How long the run lock holds when a sweep stops without letting it go. */
export const LOCK_MS = 2 * 3_600_000;
/** The run lock's row in rate_counter (bucket, key): one at a time, for the whole site. */
const LOCK_BUCKET = "billing_sweep_lock";
const LOCK_KEY = "site";
/** Workspaces read per page of the sweep. */
const PAGE = 50;
/** On Node, how many passes of a removal's steps one sweep makes at most for one workspace. */
const PASSES_AT_MOST = 10_000;
const WORKSPACE_ID = /^ws_[0-9a-f]{24}$/;

export type SweepOptions = {
  /** Lists what would be sent and removed; sends, writes and removes nothing (every write is suppressed). */
  dryRun?: boolean;
  /** BILLING_REMOVAL is on (removalSwitchedOn). Without it nothing is ever removed. */
  removal: boolean;
  /**
   * The calls made so far on these deps, when they are metered for one invocation within
   * SUBREQUEST_BUDGET (the Worker's scheduled handler). Absent: no budget (the Node command),
   * and each pass of a removal's steps is metered on its own.
   */
  calls?: () => number;
  perRun?: number;
  perDay?: number;
  mailsPerRun?: number;
  /** Replaces the export check (exportCheck), for tests. */
  exportInProgress?: (deps: Deps, workspaceId: string) => Promise<boolean>;
};

/** What a sweep did, in counts (and the ids of the workspaces a dry run would remove, or with an unconfirmed claim). */
export type SweepSummary = {
  billing: boolean;
  removal: boolean;
  dryRun: boolean;
  alreadyRunning: boolean;
  checked: number;
  mailsSent: number;
  mailsFailed: number;
  mailsWouldSend: number;
  mailsWaiting: number;
  mailOff: boolean;
  unconfirmed: number;
  unconfirmedIds: string[];
  removalsStarted: number;
  removalsFinished: number;
  removalsInProgress: number;
  removalsStopped: number;
  removalOff: number;
  held: number;
  capped: number;
  clock: "unchecked" | "ok" | "off" | "unread";
  publicBucket: boolean;
  /** The workspaces whose content a dry run would remove (the account kept). */
  wouldRemove: string[];
  /** The dormant accounts a dry run would remove completely, by workspace id. */
  wouldRemoveAccounts: string[];
  /** The warnings a dry run would send: the workspace id, which clock, and how many days before. */
  wouldWarn: string[];
  /** Removals finished this run that removed a dormant account completely (the rest removed content). */
  accountsRemoved: number;
  /** The database is before migration 0047, or before 0050 (`migrationNeeded`): nothing was sent or removed. */
  beforeMigration: boolean;
  /** The migration the database is before, when beforeMigration: "0047" or "0050" (rework round 7, P1). */
  migrationNeeded: string | null;
  /** Workspaces whose content was removed that the sweep will never remove (KEPT_OFF_CLOCK_SQL), and in a dry run their ids. */
  keptOffClock: number;
  keptOffClockIds: string[];
  /** Cycles of warnings that went out too long ago (staleCycle) and start over. */
  cyclesRestarted: number;
  stoppedEarly: boolean;
  /** Live subscriptions whose stored price was compared with Stripe's read-back this run (migration 0045). */
  pricesChecked: number;
};

type Candidate = BillingRow & { content_removed_at: number | null; site: number; removing: number; alone: number; user_id: string | null; email: string | null; user_status: string | null; user_admin: number | null; warnings: string; dormant_warnings: string };

const quoted = (list: readonly string[]) => list.map((s) => `'${s}'`).join(", ");

/**
 * The stored end of the row's 90 days, for ordering: its subscription's end, or its creation. With
 * migration 0050 (`withEnd` true), a plan given for free that ended counts as clockOf counts it: the
 * later of its end and the trial's, then the 90 days (endedAtOf, src/billing-rules.ts).
 */
const endSql = (withEnd: WithEnd) => {
  const subEnd = "coalesce(workspace.subscription_ended_at, workspace.subscription_cancel_at, workspace.subscription_period_end)";
  if (withEnd !== true) return `(CASE WHEN workspace.subscription_status IN (${quoted([...LAPSED_STATUSES])})` + ` THEN ${subEnd} + ${REMOVAL_MS}` + ` ELSE ${trialEndSql("workspace", withEnd)} END)`;
  const g = grantSql("workspace", 0);
  const grantEnd = `CASE WHEN ${g.given} THEN workspace.granted_until END`;
  return (
    `(CASE WHEN workspace.subscription_status IN (${quoted([...LAPSED_STATUSES])})` +
    ` THEN CASE WHEN ${grantEnd} IS NULL THEN ${subEnd} WHEN ${subEnd} IS NULL THEN ${grantEnd} ELSE max(${subEnd}, ${grantEnd}) END + ${REMOVAL_MS}` +
    ` WHEN ${g.given} THEN max(workspace.granted_until, ${g.trialEnd}) + ${REMOVAL_MS}` +
    ` ELSE ${trialEndSql("workspace", withEnd)} END)`
  );
};

/** The stored end of a subscription the workspace had, for the mark's test (contentRemovedOf). */
const ENDED_SQL = "coalesce(workspace.subscription_ended_at, workspace.subscription_cancel_at, workspace.subscription_period_end)";
/** The condition that the workspace's mark of migration 0047 counts (contentRemovedOf); with 0050, a plan given since too. */
const markedSql = (withEnd: WithEnd) => CONTENT_REMOVED_SQL("workspace", withEnd);

/**
 * The workspaces whose content was removed and that the sweep will never remove (8th review point): the
 * mark counts, no removal is recorded, and the workspace is on no clock or its one account is not one
 * the sweep may remove (an allowance set by hand, exempt, the admin's, the site's own, shared, or no
 * active account that is not an admin: disabled by an admin). Counted for the summary and the digest;
 * their ids only in a dry run.
 */
const keptOffClockSql = (withEnd: WithEnd) =>
  `FROM workspace WHERE ${markedSql(withEnd)} AND NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id)` +
  ` AND (workspace.storage_allowance_bytes IS NOT NULL OR workspace.billing_trial = 0 OR ${WORKSPACE_IS_ADMIN_SQL}` +
  " OR EXISTS (SELECT 1 FROM setup s WHERE s.workspace_id = workspace.id)" +
  ` OR NOT (${ONE_ACCOUNT_SQL("workspace.id")})` +
  " OR NOT EXISTS (SELECT 1 FROM membership km JOIN user ku ON ku.id = km.user_id WHERE km.workspace_id = workspace.id AND ku.status = 'active' AND ku.is_admin = 0))";
/** The most ids of those a dry run lists. */
const KEPT_IDS_LISTED = 50;
/** The end of the clock the row is on: the dormant account's 730 days from its mark, or the content's 90 days. */
const clockEndSql = (withEnd: WithEnd) => `(CASE WHEN ${markedSql(withEnd)} THEN workspace.content_removed_at + ${DORMANT_MS} ELSE ${endSql(withEnd)} END)`;

/**
 * The workspaces whose clock may have a warning or a removal due: the content's by `?` (now and 31
 * days), a dormant account's by `?` (now and 366 days), after (`?` end, `?` id), those whose clock ends
 * first first, so the mail cap sends to the longest due. Only on a database at 0047 or later. Exported
 * for test/granted-plan.test.ts, which holds it and its ends to clockOf and dormantClockOf.
 */
export const candidatesSql = (withEnd: WithEnd, now: number) =>
  `SELECT workspace.id AS id, ${clockEndSql(withEnd)} AS ends FROM workspace WHERE workspace.billing_trial = 1 AND workspace.storage_allowance_bytes IS NULL` +
  ` AND (workspace.subscription_status IS NULL OR workspace.subscription_status NOT IN (${quoted([...LIVE_STATUSES])}))` +
  // With migration 0050: never a workspace whose plan given for free lasts (it is on no clock).
  (withEnd === true ? ` AND NOT coalesce(${grantSql("workspace", Math.floor(now)).active}, 0)` : "") +
  ` AND NOT ${WORKSPACE_IS_ADMIN_SQL}` +
  " AND NOT EXISTS (SELECT 1 FROM setup s WHERE s.workspace_id = workspace.id)" +
  " AND NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id)" +
  ` AND ${ONE_ACCOUNT_SQL("workspace.id")}` +
  ` AND ${clockEndSql(withEnd)} <= (CASE WHEN ${markedSql(withEnd)} THEN ? ELSE ? END) AND (${clockEndSql(withEnd)} > ? OR (${clockEndSql(withEnd)} = ? AND workspace.id > ?)) ORDER BY ends, workspace.id LIMIT ${PAGE}`;

/**
 * A mark under an allowance set by hand with no subscription on record (rework round 3, E3d): the
 * workspace has everything, so the mark of before it counts for nothing; one left from before the
 * allowance edit cleared marks itself is cleared here, with its warnings.
 */
// Any allowance set by hand, whatever the subscription's state (rework round 6, M6): the workspace is usable with it.
const ALLOWANCE_MARK_SQL = "(workspace.storage_allowance_bytes IS NOT NULL)";
const SUBSCRIBED_MARK_SQL = `(coalesce(workspace.subscription_status IN (${quoted([...LIVE_STATUSES])}), 0) OR (coalesce(workspace.subscription_status IN (${quoted([...LAPSED_STATUSES])}), 0) AND coalesce(${ENDED_SQL} > workspace.content_removed_at, 0)))`;
const GRANT_MARK_SQL = `coalesce(${grantSql("workspace", 0).given} AND (workspace.granted_until IS NULL OR workspace.granted_until > workspace.content_removed_at), 0)`;
/**
 * The marks that no longer count: the workspace subscribed since (its subscription is live, or ended after
 * the mark), has an allowance with no subscription, or (with migration 0050) was given a plan for free since
 * (one with no end, or an end after the mark), as contentRemovedOf reads it. Subscribing stops the dormant
 * clock at once (contentRemovedOf), and the sweep clears what it left.
 */
const staleMarkSql = (grant: boolean) => `workspace.content_removed_at IS NOT NULL AND (${SUBSCRIBED_MARK_SQL} OR ${ALLOWANCE_MARK_SQL}${grant ? ` OR ${GRANT_MARK_SQL}` : ""})`;
/** The most marks one sweep clears; the next goes on. */
const STALE_MARKS_PER_RUN = 50;

/**
 * Clears the marks that no longer count, at the start of each sweep (not in a dry run), one workspace
 * at a time and each in one write with its own audit row, `content_mark_cleared` (rework round 4, H3a):
 * the mark, its dormant warnings and, for an allowance, the content's warnings; the row records the
 * mark's time, the counts deleted (exactly: deleteExactly) and why. One that changed meanwhile is left
 * for the next sweep. Answers how many it cleared.
 */
async function clearStaleMarks(deps: Deps, grant: boolean, room: (cost: number) => boolean): Promise<number> {
  const rows = await deps.db.all<{ id: string; mark: number; reason: "subscribed" | "allowance" | "plan" }>(
    `SELECT workspace.id AS id, workspace.content_removed_at AS mark, CASE WHEN ${SUBSCRIBED_MARK_SQL} THEN 'subscribed' WHEN ${ALLOWANCE_MARK_SQL} THEN 'allowance' ELSE 'plan' END AS reason` +
      ` FROM workspace WHERE ${staleMarkSql(grant)} ORDER BY workspace.id LIMIT ${STALE_MARKS_PER_RUN}`,
  );
  let cleared = 0;
  for (const r of rows) {
    if (!room(3)) break;
    const counts = await warningCounts(deps.db, r.id);
    const warnings = r.reason === "allowance" ? counts.warnings : 0;
    try {
      await deps.db.batch([
        { sql: `UPDATE workspace SET content_removed_at = NULL WHERE id = ? AND content_removed_at IS ? AND ${staleMarkSql(grant)}`, params: [r.id, r.mark] },
        auditStatement(deps, { event: "content_mark_cleared", workspaceId: r.id, subject: r.id, detail: { mark: r.mark, dormant_cleared: counts.dormant, warnings_cleared: warnings, reason: r.reason } }, { onlyAfterOneChange: true }),
        ...deleteExactly("dormant_warning", r.id, counts.dormant, counts.dormantTable),
        ...deleteExactly("billing_warning", r.id, warnings),
      ]);
      cleared += 1;
    } catch (err) {
      if (!isNotNullViolation(err)) throw err;
    }
  }
  return cleared;
}

/** Everything the sweep reads of one workspace, in one call: its billing row, its oldest account, and its warnings. */
const candidateSql = (config: Config, withEnd: WithEnd) =>
  `SELECT ${billingColumnsSql(config, withEnd)}, EXISTS (SELECT 1 FROM setup s WHERE s.workspace_id = workspace.id) AS site,` +
  " EXISTS (SELECT 1 FROM account_removal r WHERE r.workspace_id = workspace.id) AS removing," +
  ` CASE WHEN ou.id IS NOT NULL AND ${aloneIn("workspace.id", "ou.id")} THEN 1 ELSE 0 END AS alone,` +
  ` ou.id AS user_id, ou.email AS email, ou.status AS user_status, ou.is_admin AS user_admin, ${WARNINGS_JSON_SQL} AS warnings,` +
  ` workspace.content_removed_at AS content_removed_at, ${DORMANT_WARNINGS_JSON_SQL} AS dormant_warnings` +
  " FROM workspace LEFT JOIN membership om ON om.workspace_id = workspace.id LEFT JOIN user ou ON ou.id = om.user_id" +
  " WHERE workspace.id = ? ORDER BY om.created_at, ou.id LIMIT 1";

/** The most workspaces the monitor's count of removals past their day reads one by one (overdueRemovalCounts). */
export const OVERDUE_CHECKED = 5;

/**
 * For the monitor's kept-past-time check (src/monitor-checks.ts), with BILLING_REMOVAL on: the
 * workspaces on a clock whose content, or whose account as a whole, is more than `marginMs` past its
 * removal day, as the policy's two functions say it (contentRemovalDayOf, accountRemovalDayOf). The
 * sweep's own candidates only (one account, no admin, no allowance set by hand, not the site's), never
 * one with a removal recorded: a removal in progress, the sweep's content removal among them, is not
 * late. One query, then one read for each of at most OVERDUE_CHECKED of them, those whose clock ended
 * first; `more` when the page held more than were read. Only on a database at 0047 or later.
 */
export async function overdueRemovalCounts(deps: Deps, marginMs: number): Promise<{ content: number; account: number; more: boolean }> {
  const now = deps.now();
  const cut = now - marginMs;
  const page = await trialEndToo((withEnd) => deps.db.all<{ id: string; ends: number }>(candidatesSql(withEnd, now), [cut, cut, Number.MIN_SAFE_INTEGER, Number.MIN_SAFE_INTEGER, ""]));
  let content = 0;
  let account = 0;
  for (const { id } of page.slice(0, OVERDUE_CHECKED)) {
    const c = await trialEndToo((withEnd) => deps.db.first<Candidate>(candidateSql(deps.config, withEnd), [id]));
    if (c === null || c.removing === 1) continue;
    const shared = c.alone !== 1;
    const contentDay = contentRemovalDayOf(c, c.site === 1, now, shared);
    if (contentDay !== null) {
      if (contentDay < cut) content += 1;
      continue;
    }
    const accountDay = accountRemovalDayOf(c, c.site === 1, now, shared);
    if (accountDay !== null && accountDay < cut) account += 1;
  }
  return { content, account, more: page.length > OVERDUE_CHECKED };
}

function emptySummary(billing: boolean, opts: SweepOptions, publicBucket: boolean): SweepSummary {
  return {
    billing,
    removal: opts.removal === true,
    dryRun: opts.dryRun === true,
    alreadyRunning: false,
    checked: 0,
    mailsSent: 0,
    mailsFailed: 0,
    mailsWouldSend: 0,
    mailsWaiting: 0,
    mailOff: false,
    unconfirmed: 0,
    unconfirmedIds: [],
    removalsStarted: 0,
    removalsFinished: 0,
    removalsInProgress: 0,
    removalsStopped: 0,
    removalOff: 0,
    held: 0,
    capped: 0,
    clock: "unchecked",
    publicBucket,
    wouldRemove: [],
    wouldRemoveAccounts: [],
    wouldWarn: [],
    accountsRemoved: 0,
    beforeMigration: false,
    migrationNeeded: null,
    keptOffClock: 0,
    keptOffClockIds: [],
    cyclesRestarted: 0,
    stoppedEarly: false,
    pricesChecked: 0,
  };
}

/** The database of a dry run: reads pass, every write is suppressed (an audit row of a refused Stripe answer included). */
function readOnly(db: Db): Db {
  return {
    all: (sql, params) => db.all(sql, params),
    first: (sql, params) => db.first(sql, params),
    run: async () => ({ changes: 0 }),
    batch: async () => {},
  };
}

/**
 * One sweep. Without billing it reads nothing and does nothing. A second sweep while one runs does
 * nothing (alreadyRunning). Each workspace gets at most one thing done per sweep: one warning mail,
 * or its removal started or continued. The removals the sweep started, not finished and not
 * stopped, are continued first (only with removal on, and not in a dry run), within the cap.
 */
export async function billingSweep(input: Deps, opts: SweepOptions): Promise<SweepSummary> {
  const s = emptySummary(billingConfigured(input.config), opts, input.config.publicImageBase !== "");
  if (!s.billing) return s;
  // Every Stripe answer's Date is noted, for the clock check before a removal.
  let lastDate: string | null = null;
  const stripe = input.stripe;
  const deps: Deps = {
    ...input,
    ...(s.dryRun ? { db: readOnly(input.db) } : {}),
    ...(stripe === undefined
      ? {}
      : {
          stripe: {
            async call(method, path, form, key) {
              const a = await stripe.call(method, path, form, key);
              if (typeof a.date === "string") lastDate = a.date;
              return a;
            },
          },
        }),
  };
  const calls = opts.calls;
  const room = (cost: number) => calls === undefined || calls() + cost + CALLS_AT_THE_END <= SUBREQUEST_BUDGET;
  // When it last ran, for the monitor's timer-jobs check (src/monitor-checks.ts): one call, within the
  // budget like every other, and never a reason to stop.
  if (!room(4)) return stop(s);
  if (!s.dryRun) await noteJobRan(deps, "billing-sweep");
  const lock = s.dryRun ? 0 : await takeLock(deps);
  if (lock === null) {
    s.alreadyRunning = true;
    return s;
  }
  // The lock as it stands now; renewed before each workspace once half its time has gone (second review N4).
  let held = lock;
  const keepLock = async (): Promise<boolean> => {
    if (held === 0 || held - deps.now() > LOCK_MS / 2) return true;
    const until = deps.now() + LOCK_MS;
    const renewed = await deps.db.run("UPDATE rate_counter SET window_start = ? WHERE bucket = ? AND key = ? AND window_start = ?", [until, LOCK_BUCKET, LOCK_KEY, held]);
    if (renewed.changes !== 1) return false;
    held = until;
    return true;
  };
  try {
    // The removals and the mails leave PRICE_STEP_RESERVE calls; the price comparison runs after them whatever they did.
    await sweepUnderLock(deps, opts, s, (cost) => room(cost + PRICE_STEP_RESERVE), calls, () => lastDate, keepLock);
    // Plan 14 (S2): the open plan changes, each settled from Stripe's facts, before the price comparison; not in a dry run.
    // Its own share: it never takes what the price comparison is left (M6).
    if (!s.dryRun && (await settlePlanChanges(deps, (cost) => room(cost + PRICE_STEP_RESERVE))) === "stopped") stop(s);
    await comparePrices(deps, s, room);
  } finally {
    if (held !== 0) await deps.db.run("DELETE FROM rate_counter WHERE bucket = ? AND key = ? AND window_start = ?", [LOCK_BUCKET, LOCK_KEY, held]);
  }
  // It ended without an error: one call, for the monitor's timer-jobs check, only while the budget
  // has it (a sweep cut off by the budget ends at the next invocation). A sweep that throws never gets here.
  if (!s.dryRun && (calls === undefined || calls() + 1 <= SUBREQUEST_BUDGET)) await noteJobEnded(deps, "billing-sweep");
  return s;
}

/** Takes the run lock: its expiry, or null when another sweep holds it. Two calls. */
async function takeLock(deps: Deps): Promise<number | null> {
  const now = deps.now();
  await deps.db.run("DELETE FROM rate_counter WHERE bucket = ? AND key = ? AND window_start <= ?", [LOCK_BUCKET, LOCK_KEY, now]);
  const until = now + LOCK_MS;
  const took = await deps.db.run(
    "INSERT INTO rate_counter (bucket, key, window_start, count) SELECT ?, ?, ?, 1 WHERE NOT EXISTS (SELECT 1 FROM rate_counter WHERE bucket = ? AND key = ?)",
    [LOCK_BUCKET, LOCK_KEY, until, LOCK_BUCKET, LOCK_KEY],
  );
  return took.changes === 1 ? until : null;
}

async function sweepUnderLock(
  deps: Deps,
  opts: SweepOptions,
  s: SweepSummary,
  room: (cost: number) => boolean,
  calls: (() => number) | undefined,
  lastDate: () => string | null,
  keepLock: () => Promise<boolean>,
): Promise<void> {
  const perRun = opts.perRun ?? REMOVALS_PER_RUN;
  const perDay = opts.perDay ?? REMOVALS_PER_DAY;
  const mailCap = opts.mailsPerRun ?? MAILS_PER_RUN;
  const busy = opts.exportInProgress ?? exportCheck;
  let touched = 0;
  let mailsTried = 0;
  let startedToday: number | null = null;

  // Condition 8, once per run, before the first removal: the server's clock against Stripe's.
  const clockOk = async (): Promise<boolean> => {
    if (s.clock === "unchecked") {
      let date = lastDate();
      if (date === null && deps.stripe !== undefined && deps.config.billing) {
        try {
          // Any answer of Stripe carries its Date: the monthly price a setting names, else the lookup of the prices.
          const named = deps.config.billing.priceId;
          date = (named !== undefined ? await deps.stripe.call("GET", `/v1/prices/${named}`) : await deps.stripe.call("GET", "/v1/prices", lookupForm(PLANS))).date ?? null;
        } catch {
          date = null;
        }
      }
      const at = date === null ? Number.NaN : Date.parse(date);
      s.clock = Number.isNaN(at) ? "unread" : Math.abs(deps.now() - at) > CLOCK_TOLERANCE_MS ? "off" : "ok";
    }
    return s.clock === "ok";
  };

  // Migration 0047 first: on a database before it nothing is sent or removed (the warnings now say the
  // account is kept, and a removal must keep it). One read. Then the marks that no longer count are
  // cleared (one batch, not in a dry run).
  if (!room(3)) return void stop(s);
  try {
    await deps.db.first("SELECT content_removed_at FROM workspace LIMIT 0");
  } catch (err) {
    if (!isBeforeContentRemoved(err)) throw err;
    s.beforeMigration = true;
    s.migrationNeeded = "0047";
    return;
  }
  // And migration 0050 (rework round 7, P1): a removal records the day its warnings were for, and each pass checks
  // them again; on a database before it the sweep would throw at its first removal, so nothing is sent or removed.
  try {
    await deps.db.first("SELECT removal_day FROM account_removal LIMIT 0");
  } catch (err) {
    if (!isBeforeRemovalDay(err)) throw err;
    s.beforeMigration = true;
    s.migrationNeeded = "0050";
    return;
  }
  // With migration 0050 a plan given for free since a mark clears it too; on a database before it, as before (grantedPlanToo).
  if (!s.dryRun) await grantedPlanToo((grant) => clearStaleMarks(deps, grant, room));
  // The accounts kept that the sweep will never remove: counted (one read), and listed in a dry run (one more).
  if (!room(3)) return void stop(s);
  s.keptOffClock = await grantedPlanToo(async (grant) => (await deps.db.first<{ n: number }>(`SELECT count(*) AS n ${keptOffClockSql(grant)}`))?.n ?? 0);
  if (s.dryRun && s.keptOffClock > 0) s.keptOffClockIds = await grantedPlanToo(async (grant) => (await deps.db.all<{ id: string }>(`SELECT workspace.id AS id ${keptOffClockSql(grant)} ORDER BY workspace.id LIMIT ${KEPT_IDS_LISTED}`)).map((r) => r.id));

  // The sweep's own removals that are not finished nor stopped: continued before anything else.
  const open = await deps.db.all<{ user_id: string; workspace_id: string }>(
    "SELECT user_id, workspace_id FROM account_removal WHERE started_by = ? AND stopped_at IS NULL ORDER BY created_at, user_id LIMIT ?",
    [SWEEP_ACTOR, perRun + 1],
  );
  for (const r of open) {
    if (s.dryRun || !s.removal) {
      s.removalsInProgress += 1;
      continue;
    }
    if (touched >= perRun) {
      s.capped += 1;
      continue;
    }
    if (!room(4)) return void stop(s);
    // The lock lost (another sweep took it after it ran out): this one stops at once.
    if (!(await keepLock())) return void stop(s);
    if (!(await clockOk())) {
      s.held += 1;
      continue;
    }
    touched += 1;
    const outcome = await continueRemoval(deps, r.user_id, r.workspace_id, room, calls, busy, keepLock);
    count(s, outcome);
    if (outcome === "out_of_budget") return void stop(s);
  }

  let afterEnd = Number.MIN_SAFE_INTEGER;
  let afterId = "";
  for (;;) {
    if (!room(1)) return void stop(s);
    // A database before 0044 has no trial end of its own: the query of before (trialEndToo).
    const page = await trialEndToo((withEnd) => deps.db.all<{ id: string; ends: number }>(candidatesSql(withEnd, deps.now()), [deps.now() + 366 * DAY, deps.now() + 31 * DAY, afterEnd, afterEnd, afterId]));
    for (const { id, ends } of page) {
      afterEnd = ends;
      afterId = id;
      if (!room(5)) return void stop(s);
      if (!(await keepLock())) return void stop(s);
      const c = await trialEndToo((withEnd) => deps.db.first<Candidate>(candidateSql(deps.config, withEnd), [id]));
      if (c === null) continue;
      s.checked += 1;
      const now = deps.now();
      // The content's clock, or after its removal the dormant account's (migration 0047).
      const clock = anyClockOf(c, c.site === 1, now, c.alone !== 1);
      // Condition 1: on the clock, one account of the workspace, active, no admin, no removal recorded.
      if (clock === null || c.removing === 1 || c.alone !== 1 || c.user_id === null || c.email === null || c.user_status !== "active" || c.user_admin !== 0) continue;
      const email = await emailSha256(c.email);
      let plan = planOf(clock, warningsOf(clock.kind === "dormant" ? c.dormant_warnings : c.warnings), email, now);
      // A cycle whose newest warning named a day more than 14 days ago (sent while removal was off, or
      // held back that long) is not removed on: it starts over, the first warning naming its own days
      // after today. Its rows are forgotten (not in a dry run).
      if (staleCycle(clock, plan, now)) {
        s.cyclesRestarted += 1;
        // In one write with its own row, warning_cycle_restarted (rework round 5, K1): which clock, the day the old
        // cycle named, and how many warnings went, exactly (the write fails otherwise, and the next sweep tries again).
        if (!s.dryRun && !(await restartCycle(deps, c.id, clock, plan))) continue;
        plan = planOf(clock, [], email, now);
      }
      if (plan.unconfirmed) {
        s.unconfirmed += 1;
        s.unconfirmedIds.push(c.id);
        continue;
      }
      if (plan.due !== null) {
        if (mailsTried >= mailCap) {
          s.mailsWaiting += 1;
          continue;
        }
        if (await sendWarning(deps, s, c, clock, email, plan.due)) mailsTried += 1;
        continue;
      }
      if (notDueReason(clock, plan, now) !== null) continue;
      // Due for removal. Condition 7 first: the setting, then the caps.
      if (!s.removal && !s.dryRun) {
        s.removalOff += 1;
        continue;
      }
      if (touched >= perRun) {
        s.capped += 1;
        continue;
      }
      // The count, the checkouts and the questions to Stripe, the clock, the start, and a pass's start.
      if (!room(20)) return void stop(s);
      if (startedToday === null) {
        const n = await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM audit WHERE event = 'billing_removal_started' AND at > ?", [now - DAY]);
        startedToday = n?.n ?? 0;
      }
      if (startedToday >= perDay) {
        s.capped += 1;
        continue;
      }
      // Conditions 5 and 6, asked last, right before the start; then the clock (8).
      if (await heldBack(deps, c, busy, room, !s.dryRun)) {
        s.held += 1;
        continue;
      }
      if (!(await clockOk())) {
        s.held += 1;
        continue;
      }
      touched += 1;
      startedToday += 1;
      if (s.dryRun) {
        (clock.kind === "dormant" ? s.wouldRemoveAccounts : s.wouldRemove).push(c.id);
        continue;
      }
      if (!(await startRemoval(deps, c, clock, email))) {
        s.held += 1;
        continue;
      }
      s.removalsStarted += 1;
      const outcome = await continueRemoval(deps, c.user_id, c.id, room, calls, busy, keepLock);
      count(s, outcome);
      if (outcome === "out_of_budget") return void stop(s);
    }
    if (page.length < PAGE) break;
  }
}

/**
 * The sweep's own step after the removals and the mails, run even when they stopped on the budget:
 * what each live subscription pays, compared with Stripe once a day (migration 0045), the ones
 * compared longest ago first, at most PRICE_CHECKS_PER_RUN a run, within the share of the budget
 * the earlier steps leave it (PRICE_STEP_RESERVE). A difference of the same plan's price is stored
 * and recorded once (recheckPrice); the next pass finds none. Not in a dry run.
 */
async function comparePrices(deps: Deps, s: SweepSummary, room: (cost: number) => boolean): Promise<void> {
  if (s.dryRun) return;
  if (!room(1)) return void stop(s);
  let due: BillingRow[];
  try {
    due = await deps.db.all<BillingRow>(
      `SELECT ${BILLING_COLUMNS_SQL}, ${PAID_COLUMNS_SQL} FROM workspace WHERE workspace.stripe_subscription_id IS NOT NULL AND workspace.subscription_status IN (${quoted([...LIVE_STATUSES])})` +
        " AND (workspace.subscription_price_checked_at IS NULL OR workspace.subscription_price_checked_at <= ?) ORDER BY coalesce(workspace.subscription_price_checked_at, 0), workspace.id LIMIT ?",
      [deps.now() - PRICE_CHECK_EVERY_MS, PRICE_CHECKS_PER_RUN],
    );
  } catch (err) {
    // A database migration 0045 has not reached keeps no price: nothing to compare.
    if (isBeforePaid(err)) return;
    throw err;
  }
  for (const row of due) {
    if (!room(6)) return void stop(s);
    await recheckPrice(deps, row);
    await deps.db.run("UPDATE workspace SET subscription_price_checked_at = ? WHERE id = ?", [deps.now(), row.id]);
    s.pricesChecked += 1;
  }
}

/** The calls the earlier steps of a sweep leave for the price comparison: one subscription's, at least. */
export const PRICE_STEP_RESERVE = 7;
export { CALLS_AT_THE_END };

/** How many live subscriptions one sweep compares with Stripe at most. */
export const PRICE_CHECKS_PER_RUN = 25;
/** How long after its last comparison a subscription is compared again: a little under a day, so a daily sweep reaches each. */
export const PRICE_CHECK_EVERY_MS = 20 * 3_600_000;

/** "deleted": a content removal finished; "account_deleted": a dormant account's removal finished. */
type Outcome = "deleted" | "account_deleted" | "more" | "held" | "stopped" | "out_of_budget";

function count(s: SweepSummary, outcome: Outcome): void {
  if (outcome === "account_deleted") {
    s.removalsFinished += 1;
    s.accountsRemoved += 1;
  } else if (outcome === "deleted") s.removalsFinished += 1;
  else if (outcome === "held") s.held += 1;
  else if (outcome === "stopped") s.removalsStopped += 1;
  else s.removalsInProgress += 1;
}

function stop(s: SweepSummary): SweepSummary {
  s.stoppedEarly = true;
  return s;
}

/**
 * Sends the warning that is due, to the account's own address: claimed first (so it is never sent
 * twice), then handed to the mail server, then recorded as accepted with its audit row. Mail off,
 * or no address of the site's own for its links: nothing is written and nothing sent. A send the
 * mail server refused before taking the mail takes its claim back, so it is tried again at the next
 * sweep; one that failed after the mail's text was handed over (it may have been delivered) keeps
 * its claim unconfirmed and is never sent again until the admin clears it (clearClaim). True when
 * a send was tried (or, in a dry run, would be): it counts against the mail cap.
 */
async function sendWarning(deps: Deps, s: SweepSummary, c: Candidate, clock: Clock, email: string, due: { stage: number; namedAt: number }): Promise<boolean> {
  const origin = linkOrigin(deps.config);
  if (!canMailLinks(deps) || origin === null || c.email === null) {
    s.mailOff = true;
    return false;
  }
  // The prices the mail names are the ones Stripe gives now (kept a short time); none known, no amount.
  const offer = offerOf(await pricesOf(deps));
  // A dormant account's warnings (migration 0047) are their own mails, recorded in their own table.
  const dormant = clock.kind === "dormant";
  const mail = dormant
    ? dormantMail(c.email, { stage: due.stage as DormantStage, removalAt: due.namedAt, contentRemovedAt: clock.from }, origin, offer)
    : warningMail(c.email, { kind: clock.kind as "trial" | "ended", stage: due.stage as WarningStage, removalAt: due.namedAt, endedAt: clock.kind === "ended" ? clock.started : null, trialUsed: clock.kind === "trial" && trialUsedBefore(c), ...(clock.kind === "trial" ? { trialEnd: trialEndOf(c), at: deps.now() } : {}), ...(clock.kind === "ended" && freePlanEndedAtOf(c, deps.now()) !== null ? { freePlanEndedAt: freePlanEndedAtOf(c, deps.now()) } : {}) }, origin, offer);
  if (s.dryRun) {
    s.mailsWouldSend += 1;
    s.wouldWarn.push(`${c.id} (${dormant ? "account" : "content"}, ${due.stage} days before)`);
    return true;
  }
  const table = dormant ? "dormant_warning" : "billing_warning";
  const key = [c.id, clock.removalDay, due.stage, email];
  // Claimed only while the workspace is still as it was read (rework A2): a plan given for free, a
  // trial's end moved or anything else of its clock changed since, and nothing is claimed or sent. The
  // account it goes to too (rework round 2, C3): still active, with the address read, so an admin's
  // disable in between means no mail and no row.
  const held = asReadSql(c);
  const claimed = await deps.db.run(
    `INSERT INTO ${table} (workspace_id, removal_at, stage, email_sha256, claimed_at, sent_at, named_at) SELECT ?, ?, ?, ?, ?, NULL, ? WHERE EXISTS (SELECT 1 FROM workspace w WHERE ${held.sql})` +
      " AND EXISTS (SELECT 1 FROM user u WHERE u.id = ? AND u.email = ? AND u.status = 'active') ON CONFLICT DO NOTHING",
    [...key, deps.now(), due.namedAt, ...held.params, c.user_id, c.email],
  );
  if (claimed.changes !== 1) return false;
  try {
    await mailOf(deps).send(mail);
  } catch (err) {
    s.mailsFailed += 1;
    // Handed over and then failed: it may have arrived, so it stays claimed and is never sent again.
    if ((err as { bodyWritten?: unknown } | null)?.bodyWritten === true) return true;
    await deps.db.run(`DELETE FROM ${table} WHERE workspace_id = ? AND removal_at = ? AND stage = ? AND email_sha256 = ? AND sent_at IS NULL`, key);
    return true;
  }
  const detail = { stage: due.stage, kind: clock.kind, named: due.namedAt };
  try {
    await deps.db.batch([
      { sql: `UPDATE ${table} SET sent_at = ? WHERE workspace_id = ? AND removal_at = ? AND stage = ? AND email_sha256 = ? AND sent_at IS NULL`, params: [deps.now(), ...key] },
      auditStatement(deps, { event: "billing_warning_sent", workspaceId: c.id, subject: c.user_id, detail }, { onlyAfterOneChange: true }),
    ]);
  } catch (err) {
    if (!isNotNullViolation(err)) throw err;
    // An admin's edit cleared the claim while the mail was out (rework round 6, M1): the mail went and the
    // customer holds it, so the record says so, unguarded, with `cleared_by_edit`; the edit's fresh cycle
    // stands. One workspace's race never stops the run for the others.
    await deps.db.batch([auditStatement(deps, { event: "billing_warning_sent", workspaceId: c.id, subject: c.user_id, detail: { ...detail, cleared_by_edit: 1 } })]);
  }
  s.mailsSent += 1;
  return true;
}

/**
 * Conditions 5 and 6: true when the removal must wait. An export in progress; a checkout pending
 * on the record, or one of the site's checkout records for the workspace not yet expired by its
 * own clock. Then each record, oldest first and at most CHECKOUTS_ASKED a run (more holds until
 * the next run), is asked at Stripe (second review N1: never cleared on age alone): one Stripe
 * confirms `expired` is cleared; one Stripe says is `complete` (paid, its notice never linked it)
 * holds the removal for good and is repaired (repairPaidCheckout: linked as its notice would,
 * recorded as a billing problem); any other answer holds. A customer on record with no
 * subscription holds; so does a subscription Stripe says is live (stored as Stripe says it with
 * `repair`, never in a dry run), `incomplete` (a first payment in progress, second review N2) or
 * gives no definite answer about. `unpaid` and `paused` let it go on: prepareDeletion cancels
 * them at Stripe first.
 */
async function heldBack(deps: Deps, c: Candidate, busy: (deps: Deps, ws: string) => Promise<boolean>, room: (cost: number) => boolean, repair: boolean): Promise<boolean> {
  if (await exportHolds(deps, c.id, busy)) return true;
  if (c.checkout_session !== null) return true;
  const now = deps.now();
  const checkouts = await deps.db.all<{ id: string; expires_at: number }>(
    "SELECT id, expires_at FROM stripe_checkout WHERE workspace_id = ? ORDER BY created_at, id LIMIT ?",
    [c.id, CHECKOUTS_ASKED + 1],
  );
  if (checkouts.some((k) => k.expires_at > now - CLOCK_SKEW_MS)) return true;
  for (const k of checkouts.slice(0, CHECKOUTS_ASKED)) {
    if (!room(8)) return true;
    const answer = await checkoutBeforeRemoval(deps, k.id);
    // Paid, and its subscription is the one on the workspace's record: its notice linked it, so
    // the record is settled (third review M1): cleared like an expired one, no problem recorded.
    const settled = answer.status === "complete" && answer.subscription !== null && answer.subscription === c.subscription;
    if (answer.status === "complete" && !settled) {
      await repairPaidCheckout(deps, c.id, k.id);
      return true;
    }
    if (answer.status !== "expired" && !settled) return true;
    // Stripe has just confirmed it expired, or paid and linked: its record has nothing left to find.
    await deps.db.run("DELETE FROM stripe_checkout WHERE id = ? AND workspace_id = ? AND expires_at <= ?", [k.id, c.id, now]);
  }
  if (checkouts.length > CHECKOUTS_ASKED) return true;
  if (c.subscription === null) return c.customer !== null;
  if (!room(3)) return true;
  const answer = await subscriptionBeforeRemoval(deps, c, repair);
  return answer !== "ended" && answer !== "cancel";
}

/**
 * The condition that the workspace `w` is still exactly as the candidate was read: on billing's
 * trial, no allowance set by hand, and every column its clock is read from unchanged (its
 * subscription, customer, status, period's end, cancel time, end, creation, pending checkout and
 * content mark; with migration 0044 read its own trial end, and with 0050 read its plan given for
 * free). The start of a removal and the claim of a warning both hold it (rework A1, A2), so an edit
 * of the admin's that lands after the read (a trial's end moved, a plan given) stops either. Only
 * what was read is named, so a database before 0044 or 0050 runs the text of before.
 */
function asReadSql(c: Candidate): { sql: string; params: (string | number | null)[] } {
  const withTrialEnd = "trial_ends" in c;
  const granted = "granted_plan" in c;
  return {
    sql:
      "w.id = ? AND w.billing_trial = 1 AND w.storage_allowance_bytes IS NULL AND w.checkout_session_id IS ?" +
      " AND w.subscription_status IS ? AND w.stripe_subscription_id IS ? AND w.stripe_customer_id IS ? AND w.subscription_ended_at IS ? AND w.created_at = ?" +
      " AND w.subscription_period_end IS ? AND w.subscription_cancel_at IS ? AND w.content_removed_at IS ?" +
      (withTrialEnd ? " AND w.trial_ends_at IS ?" : "") +
      (granted ? " AND w.granted_plan IS ? AND w.granted_until IS ?" : ""),
    params: [
      c.id, c.checkout_session, c.status, c.subscription, c.customer, c.ended_at, c.created_at, c.period_end, c.cancel_at, c.content_removed_at,
      ...(withTrialEnd ? [c.trial_ends ?? null] : []),
      ...(granted ? [c.granted_plan ?? null, c.granted_until ?? null] : []),
    ],
  };
}

/**
 * Starts the removal in one batch, under the conditions read again in SQL: the account still
 * active, no admin, with the address the warnings went to, alone in its workspace; the workspace
 * still on the clock exactly as read (its subscription, customer, status, period's end, cancel
 * time, end and creation unchanged, no allowance by hand, no pending checkout, not the site's own)
 * with no checkout of it unexpired; and no removal recorded. The account is disabled as an admin's
 * disable does it (sessions ended, codes and email change spent) and the removal recorded under
 * SWEEP_ACTOR, with two audit rows that guard the batch. False when anything changed meanwhile:
 * nothing was written.
 */
async function startRemoval(deps: Deps, c: Candidate, clock: Clock, email: string): Promise<boolean> {
  // With the kept versions' files in the count and their removal (src/kept.ts), or on a database before migration 0042 without them.
  return beforeKeptToo(() => startRemovalAt(deps, c, clock, true, email), () => startRemovalAt(deps, c, clock, false, email));
}

/**
 * The SQL condition that every warning of the removal (its clock's stages, all accepted) is still recorded for
 * this removal day and address (rework round 5, J2): an edit pair that clears them and puts back every other
 * column the start holds (an allowance set then taken off, a disable then an enable) leaves no removal to start
 * or go on. Three parameters: the workspace, the removal day, the address's digest.
 */
export function warningsInFullSql(clock: Clock): string {
  const table = clock.kind === "dormant" ? "dormant_warning" : "billing_warning";
  const stages = clock.kind === "dormant" ? DORMANT_STAGES : [30, 7, 1];
  return `(SELECT count(DISTINCT v.stage) FROM ${table} v WHERE v.workspace_id = ? AND v.removal_at = ? AND v.email_sha256 = ? AND v.sent_at IS NOT NULL AND v.stage IN (${stages.join(", ")})) = ${stages.length}`;
}

async function startRemovalAt(deps: Deps, c: Candidate, clock: Clock, k: boolean, email: string): Promise<boolean> {
  const ws = c.id;
  const uid = c.user_id!;
  const now = deps.now();
  const held = asReadSql(c);
  const counts = await deps.db.first<{ files: number; tours: number; items: number }>(
    `SELECT (${filesSql(k)}) AS files, (SELECT count(*) FROM tour WHERE workspace_id = ?) AS tours, (SELECT count(*) FROM media WHERE workspace_id = ?) AS items`,
    [...filesParams(ws, k), ws, ws],
  );
  try {
    await deps.db.batch([
      {
        sql:
          "UPDATE user SET status = 'disabled' WHERE id = ? AND status = 'active' AND is_admin = 0 AND email = ?" +
          ` AND EXISTS (SELECT 1 FROM workspace w WHERE ${held.sql} AND w.checkout_session_id IS NULL)` +
          " AND NOT EXISTS (SELECT 1 FROM setup s WHERE s.workspace_id = ?)" +
          " AND NOT EXISTS (SELECT 1 FROM stripe_checkout k WHERE k.workspace_id = ? AND k.expires_at > ?)" +
          " AND NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.user_id = ? OR r.workspace_id = ?)" +
          ` AND ${aloneIn("?", "user.id")}` +
          ` AND ${warningsInFullSql(clock)}`,
        params: [uid, c.email, ...held.params, ws, ws, now - CLOCK_SKEW_MS, uid, ws, ws, ws, ws, clock.removalDay, email],
      },
      auditStatement(deps, { event: "account_disabled", workspaceId: ws, subject: uid, detail: { by: "billing_sweep" } }, { onlyAfterOneChange: true }),
      { sql: "UPDATE session SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL", params: [now, uid] },
      { sql: "UPDATE signin_code SET used_at = ? WHERE user_id = ? AND used_at IS NULL", params: [now, uid] },
      { sql: "UPDATE email_change SET used_at = ? WHERE user_id = ? AND used_at IS NULL", params: [now, uid] },
      {
        // The content's removal keeps the account (migration 0047); a dormant account's removes it.
        // With the removal day its warnings were checked for (rework round 6, M4): each pass checks that day's again.
        sql: `INSERT INTO account_removal (user_id, workspace_id, started_by, total, created_at, keeps_account, removal_day) SELECT ?, ?, ?, ${filesSql(k)}, ?, ?, ? WHERE NOT EXISTS (SELECT 1 FROM account_removal r WHERE r.user_id = ?)`,
        params: [uid, ws, SWEEP_ACTOR, ...filesParams(ws, k), now, clock.kind === "dormant" ? 0 : 1, clock.removalDay, uid],
      },
      auditStatement(
        deps,
        { event: "billing_removal_started", workspaceId: ws, subject: uid, detail: { kind: clock.kind, files: counts?.files ?? 0, tours: counts?.tours ?? 0, items: counts?.items ?? 0 } },
        { onlyAfterOneChange: true },
      ),
      // The workspace's removal has begun: its kept previous versions go at once (src/kept.ts).
      ...(k ? discardKeptStatements(DISABLED_TOURS, [ws, uid], now) : []),
    ]);
  } catch (err) {
    if (isNotNullViolation(err)) return false;
    throw err;
  }
  return true;
}

/**
 * Forgets a stale cycle's warnings (staleCycle) and records it: the rows of this removal day, deleted in one write
 * with a `warning_cycle_restarted` row that says which clock, the newest day the old cycle named, the count deleted
 * (guarded: a different count undoes the write) and why. False when the write was undone.
 */
async function restartCycle(deps: Deps, ws: string, clock: Clock, plan: { sent: Partial<Record<number, { named_at: number }>> }): Promise<boolean> {
  const table = clock.kind === "dormant" ? "dormant_warning" : "billing_warning";
  const n = (await deps.db.first<{ n: number }>(`SELECT count(*) AS n FROM ${table} WHERE workspace_id = ? AND removal_at = ?`, [ws, clock.removalDay]))?.n ?? 0;
  const named = Math.max(...Object.values(plan.sent).map((r) => r!.named_at));
  try {
    await deps.db.batch([
      auditStatement(deps, { event: "warning_cycle_restarted", workspaceId: ws, subject: ws, detail: { clock: clock.kind === "dormant" ? "dormant" : "content", named, warnings_cleared: n, reason: "stale" } }),
      { sql: `DELETE FROM ${table} WHERE workspace_id = ? AND removal_at = ?`, params: [ws, clock.removalDay] },
      { sql: "UPDATE workspace SET name = CASE WHEN changes() = ? THEN name ELSE NULL END WHERE id = ?", params: [n, ws] },
    ]);
  } catch (err) {
    if (!isNotNullViolation(err)) throw err;
    return false;
  }
  return true;
}

/** What a removal in progress needs re-read before each pass: its billing row and what the start's guard held. */
type Recheck = BillingRow & { content_removed_at: number | null; site: number; shared: number; user_admin: number | null; late_checkouts: number };

/** True for the error of a database before migration 0050: account_removal has no removal_day (rework round 7, P1). */
function isBeforeRemovalDay(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/(?:^|: )no such column: (?:[a-z_]+\.)?removal_day(?:$|:| at offset )/.test(e.message)) return true;
  }
  return false;
}

/**
 * The re-check before a pass (0.1.62): "go", "hold" (Stripe gave no definite answer: try at the
 * next sweep), or the fixed word of why the removal stops for good: "live" (a live subscription,
 * stored or at Stripe, which is then stored), "checkout" (a checkout of the workspace made after
 * the removal started, or not expired, or pending on the record), "left_clock" (the workspace is on
 * no clock any more: an allowance set by hand, billing off for it, an admin's, more accounts), "not_due"
 * (on its trial's clock, but its removal day, read again now, is not reached: its trial's end was moved later).
 */
async function recheck(deps: Deps, ws: string, userId: string, startedAt: number, keepsAccount: boolean, removalDay: number | null): Promise<"go" | "hold" | "live" | "checkout" | "left_clock" | "not_due" | "warnings_gone"> {
  const now = deps.now();
  const row = await trialEndToo((withEnd) => deps.db.first<Recheck>(
    `SELECT ${billingColumnsSql(deps.config, withEnd)}, workspace.content_removed_at AS content_removed_at, EXISTS (SELECT 1 FROM setup s WHERE s.workspace_id = workspace.id) AS site,` +
      ` CASE WHEN ${ONE_ACCOUNT_SQL("workspace.id")} THEN 0 ELSE 1 END AS shared, (SELECT u.is_admin FROM user u WHERE u.id = ?) AS user_admin,` +
      " (SELECT count(*) FROM stripe_checkout k WHERE k.workspace_id = workspace.id AND (k.created_at > ? OR k.expires_at > ?)) AS late_checkouts" +
      " FROM workspace WHERE workspace.id = ?",
    [userId, startedAt, now, ws],
  ));
  if (row === null) return "hold";
  if (isLive(row.status)) return "live";
  if (row.late_checkouts > 0 || row.checkout_session !== null) return "checkout";
  // The clock the removal was started on: the content's, or the dormant account's (migration 0047).
  const onClock = keepsAccount ? clockOf(row, row.site === 1, now, row.shared === 1) : dormantClockOf(row, row.site === 1, now, row.shared === 1);
  if (row.user_admin !== 0 || onClock === null) return "left_clock";
  // Still due by the clock as re-read now (rework A1): on a trial's clock, its removal day reached and
  // its 90 days passed, so a trial end an admin moved later after the start stops it. Only the trial's
  // clock: its end is the one an admin edit moves. An ended subscription's end is Stripe's, and a notice
  // that stores it a little ahead of this clock must not undo a removal under way (test/billing-content-kept.test.ts).
  if (onClock.kind === "trial" && (now < onClock.removalDay || now <= onClock.end)) return "not_due";
  // Every warning of the removal still recorded for the day its start was guarded on, and this address (rework
  // round 5 J2, round 6 M4): cleared since, by an edit that gives a fresh cycle, the removal stops. That day, not
  // the one the clock reads now: an ended subscription's end is Stripe's, and a notice that stores it a little
  // later moves the clock's day without undoing the warnings the removal went on. A removal started before
  // migration 0050 recorded no day: its start had no such check either, and none is made.
  if (removalDay !== null) {
    const to = await deps.db.first<{ email: string }>("SELECT email FROM user WHERE id = ?", [userId]);
    const full = to === null ? null : await deps.db.first<{ ok: number }>(`SELECT ${warningsInFullSql(onClock)} AS ok`, [ws, removalDay, await emailSha256(to.email)]);
    if (full === null || full.ok !== 1) return "warnings_gone";
  }
  // Stripe is asked whatever the record says: what Stripe says is not over is stored, and so cancelled.
  if (row.subscription !== null) {
    const answer = await subscriptionBeforeRemoval(deps, row, "all");
    if (answer === "live") return "live";
    if (answer === "unknown" || answer === "pending") return "hold";
  }
  return "go";
}

/**
 * Continues a removal the sweep started (account_removal under SWEEP_ACTOR, not stopped) with the
 * account delete's own steps. Before every pass the workspace is re-checked (recheck): a reason to
 * stop stops it for good, before anything is cancelled or deleted (stopRemoval). Then
 * prepareDeletion (which cancels at Stripe any subscription not definitely over, and takes no 404
 * as proof), then `work`, then a billing_removal_step audit row with the files left; once the last
 * batch took effect, billing_removal_finished. With `calls` (a metered invocation) one pass within
 * the budget; without, passes until it is done, each metered on its own. "deleted" when finished,
 * "more" when steps are left for the next sweep, "held" when Stripe gave no definite answer, a step
 * failed or an undo took the record away (nothing is lost), "stopped" when it stopped for good,
 * "out_of_budget" when the invocation's budget ran out.
 */
async function continueRemoval(
  deps: Deps,
  userId: string,
  ws: string,
  room: (cost: number) => boolean,
  calls: (() => number) | undefined,
  busy: (deps: Deps, ws: string) => Promise<boolean>,
  keepLock: () => Promise<boolean>,
): Promise<Outcome> {
  // Its reads, the re-check (the export's three, the lock, a read and Stripe), prepareDeletion's own read and a pass's audit row fit.
  if (!room(12)) return "out_of_budget";
  const t = await readTarget(deps, userId);
  if (t === null || t.workspace_id !== ws || t.removing !== 1 || t.status !== "disabled") return "held";
  const record = await deps.db.first<{ total: number; created_at: number; stopped_at: number | null; keeps_account: number; removal_day: number | null }>(
    "SELECT total, created_at, stopped_at, keeps_account, removal_day FROM account_removal WHERE user_id = ? AND workspace_id = ? AND started_by = ?",
    [userId, ws, SWEEP_ACTOR],
  );
  if (record === null || record.stopped_at !== null) return "held";
  for (let pass = 0; pass < PASSES_AT_MOST; pass++) {
    if (calls !== undefined && !room(10)) return "out_of_budget";
    // A download of the workspace in progress holds the pass, within its bound: its files are being read.
    if (await exportHolds(deps, ws, busy)) return "held";
    // The lock renewed between passes too (third review L3): lost, this sweep stops at once.
    if (!(await keepLock())) return "out_of_budget";
    const keeps = record.keeps_account === 1;
    const check = await recheck(deps, ws, userId, record.created_at, keeps, record.removal_day);
    if (check === "hold") return "held";
    if (check !== "go") {
      await stopRemoval(deps, ws, userId, check);
      return "stopped";
    }
    const meter = calls === undefined ? metered(deps) : null;
    const d = meter?.deps ?? deps;
    const used = meter?.calls ?? calls!;
    const fits = (cost: number) => used() + cost + CALLS_AT_THE_END <= SUBREQUEST_BUDGET;
    let outcome: "deleted" | "more" | "waiting" | "undone";
    try {
      const prepared = await prepareDeletion(d, ws, SWEEP_ACTOR, fits, false);
      if (prepared === "failed") return "held";
      outcome = prepared === "more" ? "more" : await work(d, used, t, SWEEP_ACTOR, keeps);
    } catch {
      // Fixed text only: the error could carry anything a back end put in its message.
      console.error("billing sweep: a removal could not go on just now; the next sweep continues it");
      return "held";
    }
    // An undo took the record away while Stripe was asked: nothing was removed.
    if (outcome === "undone") return "held";
    // Only upload addresses whose files may still land are left (src/direct-record.ts): nothing more
    // can happen before their late window ends, so this removal is held for this run, with no further
    // pass, no Stripe check and no audit row of its own; the next run continues it.
    if (outcome === "waiting") return "held";
    if (outcome === "deleted") {
      await deps.db.batch([auditStatement(deps, { event: "billing_removal_finished", workspaceId: ws, subject: userId, detail: { files: record.total, kept: keeps ? "account" : "nothing" } })]);
      return keeps ? "deleted" : "account_deleted";
    }
    // The pass's audit row with the files left (two calls), when the invocation still has them;
    // a pass cut off at the very end of the budget is counted in the next pass's row.
    if (calls === undefined || room(0)) {
      const leftOf = (k: boolean) => deps.db.first<{ left: number }>(`SELECT ${filesSql(k)} AS left`, filesParams(ws, k));
      const left = await beforeKeptToo(() => leftOf(true), () => leftOf(false));
      await deps.db.batch([auditStatement(deps, { event: "billing_removal_step", workspaceId: ws, subject: userId, detail: { left: left?.left ?? 0 } })]);
    }
    if (calls !== undefined) return room(1) ? "more" : "out_of_budget";
  }
  return "more";
}

/** Stops a removal for good: marked stopped (no sweep continues it), with the audit row `billing_removal_stopped` and the reason, a billing problem for the admin. */
async function stopRemoval(deps: Deps, ws: string, userId: string, reason: "live" | "checkout" | "left_clock" | "not_due" | "warnings_gone"): Promise<void> {
  try {
    await deps.db.batch([
      { sql: "UPDATE account_removal SET stopped_at = ? WHERE user_id = ? AND workspace_id = ? AND stopped_at IS NULL", params: [deps.now(), userId, ws] },
      auditStatement(deps, { event: "billing_removal_stopped", workspaceId: ws, subject: userId, detail: { reason } }, { onlyAfterOneChange: true }),
    ]);
  } catch (err) {
    // Stopped by another sweep a moment before, or undone meanwhile: nothing more to do.
    if (!isNotNullViolation(err)) throw err;
  }
}

/** What clearing says, from the count clearClaim gave and, when it cleared none, the claims too young to clear: the Node admin command and the Cloudflare one (scripts/claims-cloudflare.ts) alike. */
export function clearClaimLine(n: number, young: number = 0): string {
  if (n > 0) return `Cleared ${n === 1 ? "1 unconfirmed warning mail" : `${n} unconfirmed warning mails`}; the next sweep sends it again.`;
  if (young > 0) return "That workspace's unconfirmed warning mail is less than an hour old and may still be on its way. Nothing was changed; run this again later.";
  return "That workspace has no unconfirmed warning mail. Nothing was changed.";
}

/**
 * Clears one workspace's unconfirmed warning claims (a mail handed over and then failed, never
 * recorded as accepted) older than CLAIM_STALE_MS, so the next sweep sends that mail again: the
 * admin's decision, never the sweep's (`billing-sweep --clear-claim <workspace id>`, and on
 * Cloudflare scripts/claims-cloudflare.ts). A younger claim may belong to a send still on its way,
 * and clearing it could send the warning twice, so it stays (youngWarningClaims counts those). The
 * count cleared; with one or more, the audit row `billing_warning_claim_cleared`. A malformed id
 * clears nothing. See clearOldClaims (src/storage-alert.ts) for how the count is the one deleted.
 */
export function clearClaim(deps: Deps, workspaceId: string): Promise<number> {
  return clearOldClaims(deps, "billing_warning", "billing_warning_claim_cleared", workspaceId);
}

/** The workspace's unconfirmed warning claims too young to clear (clearClaim). */
export function youngWarningClaims(deps: Deps, workspaceId: string): Promise<number> {
  return youngClaims(deps, "billing_warning", workspaceId);
}

/** The dry run's line on a site whose published pictures come straight from a public bucket. Fixed text. */
export const PUBLIC_BUCKET_LINE =
  "PUBLIC_IMAGE_BASE is set: links coming down hides the pages, but the pictures stay reachable at their addresses on the public bucket until removal or unpublish.";

/**
 * What a sweep says, one line each, counts only (and the ids of the workspaces a dry run would
 * remove or that hold an unconfirmed claim, which hold nothing of what is in them). The admin
 * command prints these; the Worker's scheduled handler logs them.
 */
export function sweepLines(s: SweepSummary): string[] {
  if (!s.billing) return ["Billing is off on this site, so there is nothing to sweep. Nothing was changed."];
  if (s.alreadyRunning) return ["A billing sweep is already running. Nothing was done."];
  // UNAPPROVED wording (this line, and the dry run's three groups and the line of accounts removed below)
  if (s.beforeMigration) return [`The database is before migration ${s.migrationNeeded ?? "0047"}, so no warning was sent and nothing was removed. Run the migrations.`];
  const lines = [
    s.dryRun ? "Dry run: nothing was sent, changed or removed." : "Billing sweep done.",
    `Workspaces looked at: ${s.checked}.`,
    s.dryRun ? `Warning mails that would be sent: ${s.mailsWouldSend}.` : `Warning mails sent: ${s.mailsSent}. Not sent, tried again next time: ${s.mailsFailed}.`,
  ];
  if (s.mailsWaiting > 0) lines.push(`Warning mails over this run's cap, sent next time: ${s.mailsWaiting}.`);
  if (s.mailOff) lines.push("Mail is off, or the site has no address for links, so no warning mail was sent and nothing can be removed.");
  if (s.unconfirmed > 0) {
    lines.push(`Warning mails whose sending was never confirmed (these workspaces are not removed for this date until the claim is cleared with --clear-claim): ${s.unconfirmed}.`);
    for (const id of s.unconfirmedIds) lines.push(`  unconfirmed ${id}`);
  }
  if (!s.removal) lines.push(`Removal is off (BILLING_REMOVAL is not on). Workspaces that would be due: ${s.dryRun ? s.wouldRemove.length + s.wouldRemoveAccounts.length : s.removalOff}.`);
  if (s.clock === "off") lines.push("The server's clock and Stripe's differ by more than an hour, so nothing was removed. Check the server's time.");
  if (s.clock === "unread") lines.push("Stripe's time could not be read, so nothing was removed.");
  if (s.dryRun) {
    lines.push(`Content to remove (the account is kept): ${s.wouldRemove.length}.`);
    for (const id of s.wouldRemove) lines.push(`  would remove the content of ${id}`);
    lines.push(`Warnings to send: ${s.wouldWarn.length}.`);
    for (const w of s.wouldWarn) lines.push(`  would warn ${w}`);
    lines.push(`Dormant accounts to remove completely: ${s.wouldRemoveAccounts.length}.`);
    for (const id of s.wouldRemoveAccounts) lines.push(`  would remove the account of ${id}`);
    lines.push(`Kept, not on the clock (content removed; the sweep never removes them): ${s.keptOffClock}.`);
    for (const id of s.keptOffClockIds) lines.push(`  kept, not on the clock: ${id}`);
    if (s.publicBucket) lines.push(PUBLIC_BUCKET_LINE);
  } else {
    lines.push(`Removals started: ${s.removalsStarted}. Finished: ${s.removalsFinished}. Still in progress: ${s.removalsInProgress}.`);
    if (s.accountsRemoved > 0) lines.push(`Of those finished, dormant accounts removed completely: ${s.accountsRemoved}.`);
    if (s.keptOffClock > 0) lines.push(`Kept, not on the clock (content removed; the sweep never removes them): ${s.keptOffClock}.`);
  }
  if (s.cyclesRestarted > 0) lines.push(`Warnings sent too long ago, started over: ${s.cyclesRestarted}.`);
  if (s.removalsStopped > 0) lines.push(`Removals stopped for good, for the admin to look at (billing_removal_stopped): ${s.removalsStopped}.`);
  lines.push(`Held back (Stripe, a checkout, an export or a change meanwhile): ${s.held}. Over the cap of this run or day: ${s.capped}.`);
  // UNAPPROVED wording
  if (s.pricesChecked > 0) lines.push(`Subscriptions whose price was compared with Stripe: ${s.pricesChecked}.`);
  if (s.stoppedEarly) lines.push("The sweep stopped at its call budget; the next sweep goes on.");
  return lines;
}

/**
 * One sweep within the call budget of one invocation (SUBREQUEST_BUDGET), as the Worker's
 * scheduled handler runs it: the deps are metered here, BILLING_REMOVAL's value decides removal
 * (removalSwitchedOn), and each summary line goes to `log`. A removal cut off by the budget goes
 * on at the next invocation. Answers the summary and the calls made.
 */
export async function sweepWithinBudget(deps: Deps, removalSetting: unknown, log: (line: string) => void = (line) => console.log(line)): Promise<{ summary: SweepSummary; calls: number }> {
  const meter = metered(deps);
  const summary = await billingSweep(meter.deps, { removal: removalSwitchedOn(removalSetting), calls: meter.calls });
  for (const line of sweepLines(summary)) log(line);
  return { summary, calls: meter.calls() };
}
