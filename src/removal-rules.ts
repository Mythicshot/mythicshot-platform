// The clock of removal (0.1.62, Plan 2l items 7 and 8): when a workspace's links come down, when
// each of the three warning mails is due, and when its content may be removed. Pure: it reads the
// stored billing row and the stored warnings, never a request and never the network, so the
// dashboard (src/billing.ts), the public routes (linksUpSql) and the sweep (src/billing-sweep.ts)
// all decide from one set of rules, and every date the dashboard shows is the one the sweep acts on.
//
// Who is on the clock (clockOf), with billing on only:
// - a trial: a workspace made while billing was on (`billing_trial` 1) that never had a live
//   subscription. Its clock ends 90 days after its creation (the trial's end).
// - an ended subscription: Stripe said `canceled`, `unpaid` or `incomplete_expired`. Its clock ends
//   90 days after the stored end of the subscription.
// Never on the clock: billing off, a live subscription, an exempt workspace (made while billing
// was off: every existing account), the admin's, one with an allowance the admin set by hand
// (also after it had a subscription), the workspace the site was set up with, and one with more
// than one account. A subscription that never went live (`incomplete`, `incomplete_expired`) is
// the trial's clock, from the workspace's creation.
//
// What the clock gives, all from stored times:
// - links down: a trial's from the moment it ends; an ended subscription's 30 days after it ended.
//   From then on its published tours, shared images and clips answer visitors exactly as
//   unpublished ones (linksUpSql), with nothing changed or deleted: a live subscription again
//   makes them answer at once, since the condition is read on every request.
// - the removal day: the first full UTC day after the 90 days (removalDayOf), so the date a mail
//   names is a whole day the content is still there before, and removal never comes before the
//   stored end of the 90 days.
// - the warnings, 30, 7 and 1 days before that day (planOf), each one mail, in that order. A mail
//   sent later than its day pushes the day it names (and so the removal) to its own number of days
//   after the day it is sent: the removal never comes sooner than a mail said.
// - removal (removalDue): all three warnings recorded as accepted for THIS removal day and THIS
//   address, the first at least 29 days and the last at least 20 hours before now, the day the
//   last one named reached, and the stored end of the 90 days passed.
//
// What the removal removes (the owner's decision of 2026-12-01, migration 0047): the CONTENT, never
// the account. The workspace is then marked with the time (content_removed_at) and is on no clock of
// the above any more. From the mark a second clock runs, the dormant account's (dormantClockOf):
// unless it subscribes, its four warnings go 365, 183, 30 and 7 days before its removal day, the first
// full UTC day after 730 days (24 months) from the mark, with the same lateness guarantee, and then the
// account and the workspace are removed completely. A subscription that is live, or one that ended
// after the mark (it subscribed and lapsed again), makes the mark count for nothing: the content clock
// of that subscription runs again, and its removal sets a new mark.
// A stored time ahead of the clock by more than CLOCK_SKEW_MS (the clock went back) stops both the
// mails and the removal until the clock has caught up.
//
// A plan the admin gave for free (migration 0050): never on either clock while it lasts. A grant that
// ended is the trial's clock while the trial still has days, else the ended one, counted from the later
// of the grant's end and the trial's (endedAtOf, src/billing-rules.ts), exactly as a lapsed
// subscription: links up LINKS_GRACE_MS, then the three warnings and the removal day after REMOVAL_MS.
// Warnings already sent name another removal day and no longer count. A grant whose end is after the
// mark of a content removal makes the mark count for nothing, as a subscription ended after it does.
import { DAY, LAPSED_STATUSES, LINKS_GRACE_MS, LIVE_STATUSES, REMOVAL_MS, billingConfigured, endedAtOf, grantOf, grantSql, isLapsed, isLive, standingOf, trialEndOf, trialEndSql, type BillingRow, type BillingSettings, type WithEnd } from "./billing-rules.ts";

const quoted = (list: readonly string[]) => list.map((s) => `'${s}'`).join(", ");

/** The three warnings, by how many days before the removal day each is due, in the order they are sent. */
export const WARNING_STAGES = [30, 7, 1] as const;
export type WarningStage = (typeof WARNING_STAGES)[number];

/** The four warnings before a dormant account is removed: 365, 183, 30 and 7 days before its removal day (12, 18 and 23 months after the content's removal, and a week before the end). */
export const DORMANT_STAGES = [365, 183, 30, 7] as const;
export type DormantStage = (typeof DORMANT_STAGES)[number];

/** How long a dormant account is kept after its content was removed: 730 days (24 months). Its removal day is the first full UTC day after. */
export const DORMANT_MS = 730 * DAY;

/** A billing row with the mark of migration 0047 when the statement read it (absent or null: never removed). */
export type ClockRow = BillingRow & { content_removed_at?: number | null };

/** How long before now the first warning must have been accepted for a removal: a day less than it gave, 29 days for the content's (364 for a dormant account's). */
export const FIRST_WARNING_AT_LEAST_MS = 29 * DAY;
/** How long before now the last warning must have been accepted for a removal: its days less 4 hours, 20 hours for the content's (6 days and 20 hours for a dormant account's). */
export const LAST_WARNING_AT_LEAST_MS = 20 * 3_600_000;
const firstAtLeast = (stage: number) => (stage - 1) * DAY;
const lastAtLeast = (stage: number) => stage * DAY - 4 * 3_600_000;
/** How far a stored time may be ahead of the clock before the clock is taken to have gone back. */
export const CLOCK_SKEW_MS = 5 * 60_000;

/** The most workspaces one sweep starts or goes on removing. */
export const REMOVALS_PER_RUN = 5;
/** The most removals the sweeps start in any 24 hours, counted from the audit record. */
export const REMOVALS_PER_DAY = 20;
/** An export started this recently holds a removal back (the hook in src/billing-sweep.ts). */
export const EXPORT_QUIET_MS = 3_600_000;

/**
 * Whether this build has "Download all my data" (Plan 2l item 9, 0.1.60, src/export.ts): it has,
 * so the trial-ending and ended notices say where everything can be downloaded.
 */
export const DOWNLOAD_ALL_BUILT = true;

/**
 * The account id the sweep's removals are recorded under (account_removal.started_by and the
 * deletion's own audit row), where an admin's delete records the admin. No account has it: ids
 * are random, and this one is all zeros.
 */
export const SWEEP_ACTOR = "usr_000000000000000000000000";

/**
 * True for the error of a database migration 0047 (content removed, account kept) has not reached:
 * the workspace's mark, the removal's kind, or the dormant warnings' table is missing, in the words of
 * both targets (with D1's own prefix and suffix on Workers).
 */
export function isBeforeContentRemoved(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/(?:^|: )no such (?:column: (?:[a-z_]+\.)?(?:content_removed_at|keeps_account)|table: (?:main\.)?dormant_warning)(?:$|:| at offset )/.test(e.message)) return true;
  }
  return false;
}

/** The setting that lets the sweep remove anything: BILLING_REMOVAL=on (any case, spaces around it). Anything else, unset included, is off. */
export function removalSwitchedOn(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "on";
}

/** The start of the UTC day `ms` is in. */
export function startOfUtcDay(ms: number): number {
  return Math.floor(ms / DAY) * DAY;
}

/** The removal day of a clock that ends at `end`: the first full UTC day after it. */
export function removalDayOf(end: number): number {
  return startOfUtcDay(end) + DAY;
}

/** A workspace on the clock: which clock, when it ends (`end`), when its links come down, and its removal day. */
export type Clock = {
  /** "dormant": the account's own clock after its content was removed (dormantClockOf). */
  kind: "trial" | "ended" | "dormant";
  /** The stored time the clock counts from: the workspace's creation, the subscription's end, or the content's removal. */
  from: number;
  /** When the trial ends, or when the subscription ended. */
  started: number;
  /** The end of the 90 days. */
  end: number;
  linksDownAt: number;
  removalDay: number;
};

/**
 * The clock of a workspace with billing on, or null when it is not on one (see the top of this
 * file). `site` is true for the workspace the site was set up with, `shared` for one with more than
 * one account (ONE_ACCOUNT_SQL false).
 */
export function clockOf(row: ClockRow, site: boolean, now: number, shared = false): Clock | null {
  if (site || shared || row.own_allowance !== null) return null;
  // Its content is removed already: nothing more of it is on this clock, only the account's (dormantClockOf).
  if (contentRemovedOf(row) !== null) return null;
  const s = standingOf(row, now);
  // A plan given for free that ended, back on its trial meanwhile: already on the ended clock, from the
  // later of the grant's end and the trial's (the trial's), so nothing goes sooner than for a
  // subscription that ended then, and the dates shown during the trial are the ones acted on.
  if (s.kind === "trial" && grantOf(row) !== null) {
    const ended = endedAtOf(row, now);
    if (ended === null) return null;
    const end = ended + REMOVAL_MS;
    return { kind: "ended", from: ended, started: ended, end, linksDownAt: ended + LINKS_GRACE_MS, removalDay: removalDayOf(end) };
  }
  if (s.kind === "trial" || s.kind === "trial_over") {
    const ends = trialEndOf(row);
    return { kind: "trial", from: row.created_at, started: ends, end: ends, linksDownAt: ends, removalDay: removalDayOf(ends) };
  }
  if (s.kind === "ended") {
    const ended = endedAtOf(row, now);
    if (ended === null) return null;
    const end = ended + REMOVAL_MS;
    return { kind: "ended", from: ended, started: ended, end, linksDownAt: ended + LINKS_GRACE_MS, removalDay: removalDayOf(end) };
  }
  return null;
}

/**
 * When the workspace's content was removed, while that mark counts: null for one never removed, and
 * for one whose subscription is live or ended after the mark (it subscribed since: the subscription's
 * own clock runs), and for one given a plan for free since. The next sweep clears a mark that no longer
 * counts (clearStaleMarks, src/billing-sweep.ts). An admin's trial end clears the mark itself (setTrialEnd).
 */
export function contentRemovedOf(row: ClockRow): number | null {
  const at = row.content_removed_at ?? null;
  if (at === null || isLive(row.status)) return null;
  const ended = row.ended_at ?? row.cancel_at ?? row.period_end;
  if (isLapsed(row.status) && ended !== null && ended > at) return null;
  // A plan given for free since: one that lasts (no end, or an end after the mark), or ended after it.
  const g = grantOf(row);
  if (g !== null && (g.until === null || g.until > at)) return null;
  // A trial end is never read as a reset (rework round 3, E1): the admin's setTrialEnd clears the mark
  // itself, in its own write, and says so in its audit row.
  return at;
}

/**
 * The dormant account's clock (migration 0047): a workspace whose content was removed and that has not
 * subscribed since, on the same terms as clockOf (never the site's, a shared one, one with an
 * allowance set by hand, an exempt one). It ends 730 days after the mark; its removal day is the first
 * full UTC day after. Its links are down since the mark (it has none left).
 */
export function dormantClockOf(row: ClockRow, site: boolean, now: number, shared = false): Clock | null {
  if (site || shared || row.own_allowance !== null) return null;
  const at = contentRemovedOf(row);
  if (at === null) return null;
  const s = standingOf(row, now);
  if (s.kind !== "trial" && s.kind !== "trial_over" && s.kind !== "ended") return null;
  const end = at + DORMANT_MS;
  return { kind: "dormant", from: at, started: at, end, linksDownAt: at, removalDay: removalDayOf(end) };
}

/** The clock a workspace is on, either one: the content's (clockOf) or, after it, the dormant account's (dormantClockOf). */
export function anyClockOf(row: ClockRow, site: boolean, now: number, shared = false): Clock | null {
  return clockOf(row, site, now, shared) ?? dormantClockOf(row, site, now, shared);
}

/**
 * The policy's day the workspace's content is removed (the first full UTC day after its 90 days), or
 * null when its content is not on the clock (never on it, or removed already). Warnings sent late and a
 * removal held back (Stripe, an export, the caps, BILLING_REMOVAL off) make the sweep act later, never
 * sooner. One of the two functions other code reads the removal days through.
 */
export function contentRemovalDayOf(row: ClockRow, site: boolean, now: number, shared = false): number | null {
  return clockOf(row, site, now, shared)?.removalDay ?? null;
}

/**
 * The policy's day the account and its workspace are removed completely: for a dormant account its own
 * removal day; for one whose content is still on the clock the earliest it can be (730 days after the
 * content's removal day, and the day after); null for one on no clock. Later, never sooner, for the
 * same reasons as contentRemovalDayOf. The other of the two functions.
 */
export function accountRemovalDayOf(row: ClockRow, site: boolean, now: number, shared = false): number | null {
  const dormant = dormantClockOf(row, site, now, shared);
  if (dormant !== null) return dormant.removalDay;
  const content = clockOf(row, site, now, shared);
  return content === null ? null : removalDayOf(content.removalDay + DORMANT_MS);
}

/**
 * The SQL condition that the mark of the workspace `w` (a column alias, never a value from a request)
 * counts, as contentRemovedOf reads it: set, no live subscription, and no subscription ended after it.
 * Only on a database at 0047 or later.
 */
export const CONTENT_REMOVED_SQL = (w: string, withEnd: WithEnd) =>
  `(${w}.content_removed_at IS NOT NULL AND NOT coalesce(${w}.subscription_status IN (${quoted([...LIVE_STATUSES])}), 0)` +
  ` AND NOT (coalesce(${w}.subscription_status IN (${quoted([...LAPSED_STATUSES])}), 0) AND coalesce(coalesce(${w}.subscription_ended_at, ${w}.subscription_cancel_at, ${w}.subscription_period_end) > ${w}.content_removed_at, 0))` +
  // With migration 0050: no plan given for free since (one with no end, or an end after the mark).
  (withEnd === true ? ` AND NOT coalesce(${grantSql(w, 0).given} AND (${w}.granted_until IS NULL OR ${w}.granted_until > ${w}.content_removed_at), 0)` : "") +
  ")";

/**
 * Deletes every row of a warning table for the workspace `ws`, then fails the whole batch (the NOT NULL of
 * workspace.name) unless exactly `n` rows went (rework round 4, H4): the count an audit row of the same
 * batch records is the count deleted. Put after the batch's own guarded statements. Also for `n` 0 (rework
 * round 6, M2): a warning claimed after the edit read none fails the batch, and the edit reads again, as for
 * any other count. `present` false: a database before 0047, which has no dormant_warning, and nothing to do.
 */
export function deleteExactly(table: "billing_warning" | "dormant_warning", ws: string, n: number, present = true): { sql: string; params: (string | number)[] }[] {
  if (!present) return [];
  return [
    { sql: `DELETE FROM ${table} WHERE workspace_id = ?`, params: [ws] },
    { sql: "UPDATE workspace SET name = CASE WHEN changes() = ? THEN name ELSE NULL END WHERE id = ?", params: [n, ws] },
  ];
}

/** The rows of each warning table a workspace has now, for deleteExactly; 0 for a table a database before 0047 lacks. */
export async function warningCounts(db: { first<T>(sql: string, params?: (string | number | null)[]): Promise<T | null> }, ws: string): Promise<{ warnings: number; dormant: number; dormantTable: boolean }> {
  const warnings = (await db.first<{ n: number }>("SELECT count(*) AS n FROM billing_warning WHERE workspace_id = ?", [ws]))?.n ?? 0;
  let dormant = 0;
  let dormantTable = true;
  try {
    dormant = (await db.first<{ n: number }>("SELECT count(*) AS n FROM dormant_warning WHERE workspace_id = ?", [ws]))?.n ?? 0;
  } catch (err) {
    if (!isBeforeContentRemoved(err)) throw err;
    dormantTable = false;
  }
  return { warnings, dormant, dormantTable };
}

/** How long after the day its newest warning named a cycle of warnings still counts: 14 days. */
export const STALE_CYCLE_MS = 14 * DAY;

/**
 * True when the cycle has a warning sent, complete or not, and the newest day any of them named is more
 * than STALE_CYCLE_MS past (rework round 4, G1): the removal they announced did not happen, whatever held
 * it (BILLING_REMOVAL off, an allowance, a disabled account, the workspace off the clock for months).
 * Nothing is removed on them, and the cycle starts over: the sweep forgets them, and the first warning
 * names its own days after today, so three fresh warnings go, the first at least 30 days before. A late
 * warning moves the day it names (planOf), so a sweep a few days late never makes its own cycle stale.
 */
export function staleCycle(clock: Clock, plan: Plan, now: number): boolean {
  const sent = stagesOf(clock).map((stage) => plan.sent[stage]).filter((row): row is WarningRow => row !== undefined);
  if (sent.length === 0) return false;
  const named = Math.max(...sent.map((row) => row.named_at));
  return now > named + STALE_CYCLE_MS;
}

/** The warnings of a clock, by days before its removal day, in the order they are sent. */
export function stagesOf(clock: Clock): readonly number[] {
  return clock.kind === "dormant" ? DORMANT_STAGES : WARNING_STAGES;
}

/** One stored warning (migration 0024). */
export type WarningRow = { stage: number; removal_at: number; email_sha256: string; claimed_at: number; sent_at: number | null; named_at: number };

export type Plan = {
  /** The removal day the dashboard shows and the next mail names: never earlier than any mail said. */
  removalAt: number;
  /** The warning due now, with the day it names, or null. */
  due: { stage: number; namedAt: number } | null;
  /** The accepted warnings of this removal day and address, by stage. */
  sent: Partial<Record<number, WarningRow>>;
  /** A warning was claimed and never recorded as accepted: nothing more is sent, and nothing is removed. */
  unconfirmed: boolean;
  /** A stored time is ahead of the clock: nothing is sent or removed. */
  skewed: boolean;
};

/**
 * Where the warnings of a workspace on `clock` stand for the address whose SHA-256 is `email`.
 * Only rows of this removal day and this address count. The stages go in order: the first one
 * not sent is due once now reaches its day (the removal day so far, less its days), and it names
 * the later of that removal day and its own number of days after today.
 */
export function planOf(clock: Clock, rows: readonly WarningRow[], email: string, now: number): Plan {
  const mine = rows.filter((r) => r.removal_at === clock.removalDay && r.email_sha256 === email);
  const skewed = clock.from > now + CLOCK_SKEW_MS || rows.some((r) => r.claimed_at > now + CLOCK_SKEW_MS || (r.sent_at !== null && r.sent_at > now + CLOCK_SKEW_MS));
  const sent: Plan["sent"] = {};
  let removalAt = clock.removalDay;
  let due: Plan["due"] = null;
  let unconfirmed = false;
  for (const stage of stagesOf(clock)) {
    const row = mine.find((r) => r.stage === stage);
    if (row !== undefined) {
      if (row.sent_at === null) {
        unconfirmed = true;
        break;
      }
      sent[stage] = row;
      removalAt = Math.max(removalAt, row.named_at);
      continue;
    }
    if (now >= removalAt - stage * DAY) {
      const namedAt = Math.max(removalAt, startOfUtcDay(now) + stage * DAY);
      due = { stage, namedAt };
      removalAt = namedAt;
    }
    break;
  }
  return { removalAt, due: unconfirmed || skewed ? null : due, sent, unconfirmed, skewed };
}

/** Why a workspace on the clock is not removed now, or null when it is due. */
export type NotDue = "warnings" | "unconfirmed" | "clock" | "date";

/**
 * Whether the content of a workspace on `clock` may be removed now (conditions 2 to 4 of the
 * removal; the others are the sweep's): every warning recorded as accepted for this removal day
 * and address, none unconfirmed, no stored time ahead of the clock, the stored end of the 90 days
 * passed, the day the last warning named reached, the first warning at least 29 days old and the
 * last at least 20 hours old.
 */
export function notDueReason(clock: Clock, plan: Plan, now: number): NotDue | null {
  if (plan.unconfirmed) return "unconfirmed";
  if (plan.skewed) return "clock";
  const stages = stagesOf(clock);
  const firstStage = stages[0]!;
  const lastStage = stages[stages.length - 1]!;
  const first = plan.sent[firstStage];
  const last = plan.sent[lastStage];
  if (stages.some((stage) => plan.sent[stage] === undefined) || first === undefined || last === undefined || first.sent_at === null || last.sent_at === null) return "warnings";
  if (now <= clock.end || now < plan.removalAt) return "date";
  if (now - first.sent_at < firstAtLeast(firstStage) || now - last.sent_at < lastAtLeast(lastStage)) return "warnings";
  return null;
}

/**
 * The condition that the workspace `ws` (a column) has at most one account: its memberships and
 * the accounts whose own row names it without a membership (an older build's). A workspace with
 * more is on no clock: its links stay up, it gets no mail and nothing of it is removed (0.1.62).
 */
export const ONE_ACCOUNT_SQL = (ws: string) =>
  `(SELECT count(*) FROM membership om1 WHERE om1.workspace_id = ${ws}) + (SELECT count(*) FROM user ou1 WHERE ou1.workspace_id = ${ws} AND NOT EXISTS (SELECT 1 FROM membership om2 WHERE om2.user_id = ou1.id AND om2.workspace_id = ${ws})) <= 1`;

/**
 * The SQL condition that the links of the workspace `ws` (a column of the query, such as
 * `t.workspace_id`, never a value from a request) are up at `now`, to fold into a public route's
 * one lookup, beginning with " AND ". Without billing it is "" and the statement is the one of the
 * version before, byte for byte. With billing it is the negation of clockOf's "links down",
 * read on the workspace's own row in the same statement: no call more. `now` is written into the
 * text as a whole number, checked here; nothing else in it varies. A trial ends at the workspace's own
 * stored end where it has one (migration 0044: an address that had a trial before, whose links are
 * down from its first minute); `withEnd` false, on a database before 0044 (trialEndToo), at TRIAL_MS
 * after its creation, the text of before.
 */
export function linksUpSql(config: { billing?: BillingSettings | null }, ws: string, now: number, withEnd: WithEnd = true): string {
  if (!billingConfigured(config)) return "";
  const at = Math.floor(now);
  if (!Number.isSafeInteger(at)) throw new Error("bad time");
  if (withEnd === true) {
    // With migration 0050: a grant that lasts keeps the links up; one that ended is the trial while it
    // runs, else ended from the later of its end and the trial's (endedAtOf), as clockOf says.
    const g = grantSql("bw", at);
    const trialEnd = trialEndSql("bw", true);
    const grantEnd = `CASE WHEN ${g.given} THEN bw.granted_until END`;
    const subEnd = "coalesce(bw.subscription_ended_at, bw.subscription_cancel_at, bw.subscription_period_end)";
    return (
      ` AND NOT EXISTS (SELECT 1 FROM workspace bw WHERE bw.id = ${ws} AND bw.billing_trial = 1 AND bw.storage_allowance_bytes IS NULL` +
      ` AND (bw.subscription_status IS NULL OR bw.subscription_status NOT IN (${quoted([...LIVE_STATUSES])}))` +
      " AND NOT EXISTS (SELECT 1 FROM membership bm JOIN user bu ON bu.id = bm.user_id WHERE bm.workspace_id = bw.id AND bu.is_admin = 1)" +
      " AND NOT EXISTS (SELECT 1 FROM setup bs WHERE bs.workspace_id = bw.id)" +
      ` AND ${ONE_ACCOUNT_SQL("bw.id")}` +
      // The trial's end named first, so a database before 0044 names its column before the grant's.
      ` AND ${trialEnd} IS NOT NULL AND NOT coalesce(${g.active}, 0)` +
      ` AND CASE WHEN bw.subscription_status IN (${quoted([...LAPSED_STATUSES])})` +
      ` THEN CASE WHEN ${grantEnd} IS NULL THEN ${subEnd} WHEN ${subEnd} IS NULL THEN ${grantEnd} ELSE max(${subEnd}, ${grantEnd}) END + ${LINKS_GRACE_MS}` +
      ` WHEN ${g.given} THEN max(bw.granted_until, ${trialEnd}) + ${LINKS_GRACE_MS}` +
      ` ELSE ${trialEnd} END <= ${at})`
    );
  }
  return (
    ` AND NOT EXISTS (SELECT 1 FROM workspace bw WHERE bw.id = ${ws} AND bw.billing_trial = 1 AND bw.storage_allowance_bytes IS NULL` +
    ` AND (bw.subscription_status IS NULL OR bw.subscription_status NOT IN (${quoted([...LIVE_STATUSES])}))` +
    " AND NOT EXISTS (SELECT 1 FROM membership bm JOIN user bu ON bu.id = bm.user_id WHERE bm.workspace_id = bw.id AND bu.is_admin = 1)" +
    " AND NOT EXISTS (SELECT 1 FROM setup bs WHERE bs.workspace_id = bw.id)" +
    ` AND ${ONE_ACCOUNT_SQL("bw.id")}` +
    ` AND CASE WHEN bw.subscription_status IN (${quoted([...LAPSED_STATUSES])})` +
    ` THEN coalesce(bw.subscription_ended_at, bw.subscription_cancel_at, bw.subscription_period_end) + ${LINKS_GRACE_MS}` +
    ` ELSE ${trialEndSql("bw", withEnd)} END <= ${at})`
  );
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** A day as the warning mails and the dashboard write it, in UTC: "21 February 2027". */
export function fullDate(ms: number): string {
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) throw new Error("bad time");
  return `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
}
