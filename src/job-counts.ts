// What each scheduled job's run did, as the counts its record keeps (src/jobs.ts, SUMMARY_KEYS):
// the jobs' own summaries turned into whole numbers, on both runtimes. Never an id, a name, an
// address or a file key: a summary's lists of workspace ids (a dry run's "would remove", unconfirmed
// claims) are counted, never copied. No platform API.
import type { SweepSummary } from "./billing-sweep.ts";
import type { DirectSweep } from "./direct-record.ts";
import type { Counts } from "./jobs.ts";
import type { MonitorSummary } from "./monitor.ts";
import type { StorageSweepSummary } from "./storage-alert.ts";

const flag = (b: boolean): number => (b ? 1 : 0);

/** The Monitor: its checks, how many failed or need a look, the mails it sent; `busy` when another run held its lock. */
export function monitorCounts(s: MonitorSummary): Counts {
  if (s.alreadyRunning) return { busy: 1 };
  return {
    checks: s.results.length,
    failed: s.results.filter((r) => r.result === "failed").length,
    warnings: s.results.filter((r) => r.result === "warning").length,
    mails: s.mailsSent,
    not_sent: s.mailsFailed,
  };
}

/** The billing sweep, a dry run's would-be counts included. */
export function billingCounts(s: SweepSummary): Counts {
  if (!s.billing) return { billing_off: 1 };
  if (s.alreadyRunning) return { busy: 1 };
  return {
    looked: s.checked,
    warned: s.mailsSent,
    not_sent: s.mailsFailed,
    waiting: s.mailsWaiting,
    would_warn: s.mailsWouldSend,
    started: s.removalsStarted,
    removed: s.removalsFinished,
    in_progress: s.removalsInProgress,
    stopped: s.removalsStopped,
    would_remove: s.wouldRemove.length,
    // Migration 0047: dormant accounts removed or a dry run would remove, and accounts kept that are on no clock.
    accounts_removed: s.accountsRemoved,
    would_remove_accounts: s.wouldRemoveAccounts.length,
    kept_off_clock: s.keptOffClock,
    restarted: s.cyclesRestarted,
    removal_off: s.removal ? 0 : s.dryRun ? s.wouldRemove.length + s.wouldRemoveAccounts.length : s.removalOff,
    unconfirmed: s.unconfirmed,
    held: s.held,
    capped: s.capped,
    mail_off: flag(s.mailOff),
    more: flag(s.stoppedEarly),
  };
}

/** The storage sweep. */
export function storageCounts(s: StorageSweepSummary): Counts {
  return { looked: s.checked, sent: s.sentLow + s.sentFull, not_sent: s.failed, waiting: s.waiting, unconfirmed: s.staleClaims, would_send: s.wouldSend, mail_off: flag(s.mailOff), more: flag(s.stoppedEarly) };
}

/**
 * What the audit trim's summary says that its counts need (AuditTrimSummary, src/audit-trim.ts, which
 * only the admin command and the Worker's scheduled handler import, so no route reaches the trim).
 */
type TrimSummary = { mode: "deleted" | "counted" | "refused"; why: "off" | "dry_run" | "refused" | null; deleted: number; wouldDelete: number; stoppedEarly: boolean; keepDays?: number | null; adminKeepDays?: number | null };

/**
 * The audit trim. Null when it read nothing: off (AUDIT_TRIM is not on), or, when `on`, too little of
 * the budget left (`no_room`, and it goes on at the next tick). A safety limit is `refused`; an
 * AUDIT_KEEP_DAYS it cannot use is `bad_setting`, and an AUDIT_ADMIN_KEEP_DAYS it cannot use (with a
 * usable AUDIT_KEEP_DAYS, so the summary still holds its days) is `bad_admin_setting`. A run that could
 * delete (AUDIT_TRIM on: it deleted, or a safety limit refused it) also counts the days it keeps a row and an
 * admin row (`keep_days`, `admin_keep_days`): the Admin page's audit record says so (src/audit-view.ts).
 */
export function auditTrimCounts(s: TrimSummary | null, on = false): Counts {
  if (s === null) return on ? { no_room: 1, more: 1 } : { off: 1 };
  if (s.mode === "refused") return typeof s.keepDays === "number" ? { bad_admin_setting: 1 } : { bad_setting: 1 };
  const deletes = (s.mode === "deleted" || s.why === "refused") && typeof s.keepDays === "number" && typeof s.adminKeepDays === "number";
  return {
    removed: s.deleted,
    would_remove: s.mode === "counted" ? s.wouldDelete : 0,
    ...(deletes ? { keep_days: s.keepDays as number, admin_keep_days: s.adminKeepDays as number } : {}),
    off: flag(s.why === "off"),
    refused: flag(s.why === "refused"),
    more: flag(s.stoppedEarly),
  };
}

/** The upload clean-up: parts removed (the first and the second removal), or in a dry run those due. */
export function directCounts(s: (DirectSweep & { stoppedEarly?: boolean; due?: { firstPass: number; secondPass: number } | null }) | null): Counts {
  if (s === null) return {};
  if (s.due !== undefined && s.due !== null) return { would_remove: s.due.firstPass + s.due.secondPass };
  return { removed: s.firstPass + s.secondPass, failed: s.failed, more: flag(s.stoppedEarly ?? s.more) };
}
