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
    would_warn: s.mailsWouldSend,
    started: s.removalsStarted,
    removed: s.removalsFinished,
    would_remove: s.wouldRemove.length,
    held: s.held,
    mail_off: flag(s.mailOff),
    more: flag(s.stoppedEarly),
  };
}

/** The storage sweep. */
export function storageCounts(s: StorageSweepSummary): Counts {
  return { looked: s.checked, sent: s.sentLow + s.sentFull, not_sent: s.failed, would_send: s.wouldSend, mail_off: flag(s.mailOff), more: flag(s.stoppedEarly) };
}

/**
 * What the audit trim's summary says that its counts need (AuditTrimSummary, src/audit-trim.ts, which
 * only the admin command and the Worker's scheduled handler import, so no route reaches the trim).
 */
type TrimSummary = { mode: "deleted" | "counted" | "refused"; why: "off" | "dry_run" | "refused" | null; deleted: number; wouldDelete: number; stoppedEarly: boolean };

/** The audit trim: null when it read nothing because it is off (AUDIT_TRIM is not on). */
export function auditTrimCounts(s: TrimSummary | null): Counts {
  if (s === null) return { off: 1 };
  return {
    removed: s.deleted,
    would_remove: s.mode === "counted" ? s.wouldDelete : 0,
    off: flag(s.why === "off"),
    refused: flag(s.mode === "refused" || s.why === "refused"),
    more: flag(s.stoppedEarly),
  };
}

/** The upload clean-up: parts removed (the first and the second removal), or in a dry run those due. */
export function directCounts(s: (DirectSweep & { stoppedEarly?: boolean; due?: { firstPass: number; secondPass: number } | null }) | null): Counts {
  if (s === null) return {};
  if (s.due !== undefined && s.due !== null) return { would_remove: s.due.firstPass + s.due.secondPass };
  return { removed: s.firstPass + s.secondPass, failed: s.failed, more: flag(s.stoppedEarly ?? s.more) };
}
