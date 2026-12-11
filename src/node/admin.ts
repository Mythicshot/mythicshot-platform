// The server command, run by a person on the server beside the running app:
//
//   node dist/node/admin.js first-admin --email <address> --username <name>
//   node dist/node/admin.js signin-link --email <address>
//   node dist/node/admin.js change-email --username <name> --email <address>
//   node dist/node/admin.js mail-check [--send-to <address>]
//   node dist/node/admin.js audit [--last <n>]
//   node dist/node/admin.js terms publish <file>      ("-" reads the file from standard input)
//   node dist/node/admin.js terms list
//   node dist/node/admin.js terms show <id>
//   node dist/node/admin.js billing-sweep [--dry-run | --force]
//   node dist/node/admin.js billing-sweep --clear-claim <workspace id>
//   node dist/node/admin.js storage-sweep [--dry-run | --force]
//   node dist/node/admin.js storage-sweep --clear-claim <workspace id>
//   node dist/node/admin.js audit-trim [--dry-run | --force] [--allow-large]
//   node dist/node/admin.js audit-trim --future
//   node dist/node/admin.js audit-hold --workspace <workspace id> on|off
//   node dist/node/admin.js audit-hold list
//   node dist/node/admin.js r2-check
//   node dist/node/admin.js monitor [--force]
//   node dist/node/admin.js monitor --forget-safety-copy
//   node dist/node/admin.js tick
//   node dist/node/admin.js jobs-stop
//   node dist/node/admin.js files-copy --from disk --to r2 --app-is-stopped [--dry-run] [--remove-extra]
//   node dist/node/admin.js files-copy --from r2 --to disk --app-is-stopped [--dry-run] [--remove-extra]
//   node dist/node/admin.js plan --workspace <workspace id> essentials|personal|none [--until YYYY-MM-DD]
//   node dist/node/admin.js plan list
//
// Without a command, `--email` with `--username` is first-admin and `--email` alone is
// signin-link, which is how `./cpanel.sh admin --email … --username …` reads.
//
// It reads the same settings as the app (DATA_DIR, the two addresses or SITE_HOST, the
// mail block) from the environment, opens the app's database file with the app's busy
// timeout, and writes in single batches, so it is safe to run while the app runs. It
// never applies a migration: on a database without the accounts migration it stops and
// says to update first. Everything it says goes through `out`, one line at a time, to
// the terminal: no line names a setting's value, a token, the setup code, a digest or a
// cookie. The only secret it ever prints is a sign-in link, which is the point of it.
//
// Printing a link for an account that exists, and changing an account's email address
// without a mailed link, are recovery tools, behind a gate that is never read from this
// process's environment: app.cjs hands over what the settings file says (RECOVERY_LINKS),
// and run as its own file the gate is what the environment of process 1 says, which in
// the container is the app started from the stack's .env.
import { flushNodeReceipts } from "../deletion-receipts.ts";
import { existsSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseEmail } from "../accounts.ts";
import { auditStatement, type AuditEntry } from "../audit.ts";
import { CSV_HEADER, auditPage, csvLine, forTerminalLine, terminalLine } from "../audit-view.ts";
import { claimFirstAdmin, setEmailOnServer, signInLinkFor, type ClaimProblem, type EmailSetProblem } from "../admin.ts";
import { AUDIT_ADMIN_KEEP_SETTING, AUDIT_KEEP_SETTING, AUDIT_TRIM_SETTING, HOLD_NOT_HELD, NODE_MAX_BATCHES, TRIM_OFF_UNREAD, adminKeepDaysSetting, auditTrim, auditTrimLines, auditTrimSwitchedOn, futureAuditLines, futureAuditRows, keepDaysSetting, listAuditHolds, setAuditHold } from "../audit-trim.ts";
import { billingSweep, clearClaim, clearClaimLine, sweepLines, youngWarningClaims } from "../billing-sweep.ts";
import { clearStorageClaim, clearStorageClaimLine, storageSweep, storageSweepLines, youngStorageClaims } from "../storage-alert.ts";
import { mediaHousekeeping } from "../media.ts";
import { replacedHousekeeping } from "../replace.ts";
import { publishedHousekeeping } from "../go-back.ts";
import { tourDeletionHousekeeping } from "../tours.ts";
import { PRUNE_ROWS, pruneItemDeletions } from "../deletion-notice.ts";
import type { Mailer } from "../mail.ts";
import { recordingMailer } from "../mail-record.ts";
import { monitorLines, runMonitor, underRunLock } from "../monitor.ts";
import { forgetSafetyCopyStatement } from "../monitor-checks.ts";
import type { Config, Deps, FileStore } from "../ports.ts";
import { fullDate, removalSwitchedOn } from "../removal-rules.ts";
import { grantEndOf, setGrant } from "../admin-edit.ts";
import { billingConfigured, grantedPlanNameOf, isBeforeGrantedPlan } from "../billing-rules.ts";
import { claimBusy, notThisChange, readChange, recordOf, takenBy, windowOf, type ChangeRecord } from "../plan-change-rules.ts";
import { DOWN_OPEN_STATES, downBusy, downOf, type DownRecord } from "../plan-change-down-rules.ts";
import { stripeOverFetch, type Stripe } from "../stripe.ts";
import { listTerms, parseTerms, publishTerms, showTerms, TERMS_LIMITS } from "../terms.ts";
import { parseUsername } from "../usernames.ts";
import { configFromEnv, fileStoreFromEnv, mailFromEnv, NODE_SETTINGS, operatorMailFromEnv } from "./config.ts";
import { NodeDb } from "./db.ts";
import { makeFileStores, siteDirect, siteFileStores, type FileStoreSettings, type ListableStore } from "./file-stores.ts";
import { directSweepLines, dueDirect, resolveUnreadable, sweepDirectAll, unreadableLine } from "../direct-record.ts";
import { noteJobEnded, noteJobRan } from "../job-runs.ts";
import { auditTrimCounts, billingCounts, directCounts, monitorCounts, storageCounts } from "../job-counts.ts";
import { isNotNullViolation } from "../ports.ts";
import { OPERATOR_ACTOR, LEASE_HOSTING_MS, commandRunEnded, commandRunStarted, commandState, fallbackRunStarted, forcedRunStarted, stopJobs, type Counts, type ScheduledJob } from "../jobs.ts";
import { JOB_WORDS } from "../monitor-mail.ts";
import { runTick, type JobRunner } from "../tick.ts";
import { byPrefix, checkMarkers, holdsOtherKind, listFor, mirror, r2Probe, readMarker, reasonWords, writeMarker, type Listing, type MarkerCheck, type MirrorCounts } from "./file-tools.ts";
import type { R2Options } from "./r2-files.ts";
import { SmtpError, smtpMailer, type SmtpSettings } from "./smtp.ts";

/**
 * `makeMailer` replaces how the SMTP client is made (tests). `recoveryLinks` is the
 * recovery gate: true lets the command print a link for an account that exists. Absent
 * means closed.
 */
export type AdminOptions = {
  makeMailer?: (settings: SmtpSettings) => Mailer;
  recoveryLinks?: boolean;
  readStdin?: () => Promise<Uint8Array | "too_large">;
  /** Replaces how the Stripe client is made from the key (tests: a fake that reaches no network). */
  makeStripe?: (apiKey: string) => Stripe;
  /** How the R2 stores reach R2 (tests: the stand-in on 127.0.0.1). Never read from a setting. */
  r2?: R2Options;
  /** The clock of the monitor command (tests). Absent: the system's. */
  now?: () => number;
  /**
   * The audit trim's two settings when the command runs as its own file: what process 1's
   * environment says (auditTrimFromProcessOne), never this process's own, or `process-one-unknown`
   * when process 1 could not be read, so what the running app uses is not known. Absent (through
   * app.cjs, which puts the settings file's lines and nothing else in the environment): the
   * environment.
   */
  auditTrim?: { trim: string | undefined; keep: string | undefined; adminKeep?: string | undefined; source: "process-one" } | { source: "process-one-unknown" };
};

/** The line audit-trim says before it deletes: where AUDIT_TRIM=on came from. */
export const TRIM_SOURCE = {
  settings: "AUDIT_TRIM=on was read from the settings file.",
  processOne: "AUDIT_TRIM=on was read from the environment of the app's own process (process 1), not from this command's.",
  unknown:
    "audit-trim could not tell what the running app uses for AUDIT_TRIM and AUDIT_KEEP_DAYS: run as its own file it reads them only from the environment of process 1, which here cannot be read or is not the app's own server. Nothing was deleted. On shared hosting run it as cpanel.sh admin audit-trim, which reads the settings file.",
} as const;

/** The name of the recovery setting. Only this file and the startup file use it. */
const RECOVERY_SETTING = "RECOVERY_LINKS";

/**
 * The setting that lets billing-sweep remove anything (removalSwitchedOn, src/removal-rules.ts):
 * `on`, else off. Read by this command only, never by the app, so it is no setting of the app's.
 */
export const REMOVAL_SETTING = "BILLING_REMOVAL";

/**
 * Every setting the startup file clears from the environment before it reads the
 * settings file for this command, so the file is the command's only source: each one the
 * Node target reads, and the recovery setting.
 */
export const ADMIN_SETTINGS: readonly string[] = [...NODE_SETTINGS, RECOVERY_SETTING, REMOVAL_SETTING, AUDIT_KEEP_SETTING, AUDIT_ADMIN_KEEP_SETTING, AUDIT_TRIM_SETTING];

/**
 * True for the command line of this application's server as the image starts it (the
 * Dockerfile's CMD ["node", "dist/node/entry.js"]): a program named `node`, options
 * after it allowed, then a script that is `dist/node/entry.js` by a relative or an
 * absolute path. A shell, an init wrapper, another script or another program is not it.
 */
function isAppServer(args: string[]): boolean {
  if (args.length < 2 || !/^node(\.exe)?$/.test(basename(args[0]))) return false;
  const script = args.slice(1).find((a) => !a.startsWith("-"));
  if (script === undefined) return false;
  const path = script.replace(/\\/g, "/");
  return path === "dist/node/entry.js" || path.endsWith("/dist/node/entry.js");
}

/** The gate's rule for a written value: `on`, in any case, with spaces around it. Anything else, absent included, is closed. */
export function isRecoveryOn(value: unknown): boolean {
  return typeof value === "string" && value.trim().toLowerCase() === "on";
}

/**
 * The gate when the command runs as its own file: what the environment of process 1 says
 * of RECOVERY_LINKS. In a container process 1 is the app, started with the stack's .env,
 * so the gate opens only with the line there and the container recreated; `exec -e`
 * cannot open it. Closed when this is process 1 itself, on any system but Linux, and for
 * any file that cannot be read (shared hosting does not let it be read).
 */
export function recoveryFromProcessOne(at: ProcessOne = THIS_SYSTEM): boolean {
  return isRecoveryOn(processOneSetting(RECOVERY_SETTING, at));
}

type ProcessOne = { pid: number; platform: NodeJS.Platform; read: (path: string) => Buffer };
const THIS_SYSTEM: ProcessOne = { pid: process.pid, platform: process.platform, read: (p) => readFileSync(p) };

/**
 * One setting as the environment of process 1 holds it, read as the recovery gate is: only on
 * Linux, only when process 1 is this application's own server and this is not it; undefined
 * otherwise, and for anything that cannot be read.
 */
export function processOneSetting(name: string, at: ProcessOne = THIS_SYSTEM): string | undefined {
  return processOneSettings([name], at)?.[name];
}

/**
 * Settings as the environment of process 1 holds them, read as the recovery gate reads its own:
 * each name with its value, or undefined when process 1 has no such line. Null when process 1
 * cannot be read at all, is not this application's own server, or is this process: then what
 * the running app uses is not known, which is not the same as the line being absent.
 */
export function processOneSettings(names: readonly string[], at: ProcessOne = THIS_SYSTEM): Record<string, string | undefined> | null {
  if (at.pid === 1 || at.platform !== "linux") return null;
  let text: string;
  try {
    // Process 1 counts only when it is this application's own server.
    if (!isAppServer(at.read("/proc/1/cmdline").toString("utf8").split("\0").filter((s) => s !== ""))) return null;
    text = at.read("/proc/1/environ").toString("utf8");
  } catch {
    return null;
  }
  const pairs = text.split("\0");
  const out: Record<string, string | undefined> = {};
  for (const name of names) out[name] = pairs.find((pair) => pair.startsWith(`${name}=`))?.slice(name.length + 1);
  return out;
}

/** The audit trim's settings for a run as its own file: process 1's, or unknown when it cannot be read. */
export function auditTrimFromProcessOne(at: ProcessOne = THIS_SYSTEM): NonNullable<AdminOptions["auditTrim"]> {
  const read = processOneSettings([AUDIT_TRIM_SETTING, AUDIT_KEEP_SETTING, AUDIT_ADMIN_KEEP_SETTING], at);
  return read === null ? { source: "process-one-unknown" } : { trim: read[AUDIT_TRIM_SETTING], keep: read[AUDIT_KEEP_SETTING], adminKeep: read[AUDIT_ADMIN_KEEP_SETTING], source: "process-one" };
}

/** The migration that made the tables this command reads and writes. */
const ACCOUNTS_MIGRATION = "0008_accounts.sql";
/** The migration that made the table of email changes, which change-email also writes. */
const EMAIL_CHANGE_MIGRATION = "0009_email_change.sql";
/** The migration that made the tables of the terms, which the terms commands read and write. */
const TERMS_MIGRATION = "0018_terms.sql";
/** The migration that made the record of warning mails, which billing-sweep reads and writes. */
const REMOVAL_MIGRATION = "0024_billing_removal.sql";

/** The migration that made the record of low storage mails, which storage-sweep reads and writes. */
const STORAGE_MAIL_MIGRATION = "0026_storage_mail.sql";

/** The migration that made the monitor's tables, which the monitor command reads and writes. */
const MONITOR_MIGRATION = "0028_monitor.sql";

/** The migration that made the table of holds, which audit-trim reads and audit-hold writes. */
const AUDIT_HOLD_MIGRATION = "0029_audit_hold.sql";

/** The migration that made the schedule of the jobs, which tick reads and writes (Plan 7c). */
const JOBS_MIGRATION = "0037_jobs.sql";

/** How the usage names the command when nothing else is said: run as its own file. */
const DIRECT_NAME = "node dist/node/admin.js";

/**
 * The name the usage gives the command: DEMO_PLATFORM_ADMIN_NAME when a wrapper set it to
 * one short line of plain characters (cpanel.sh admin sets it to how it was started
 * itself), else DIRECT_NAME.
 */
function usageName(env: NodeJS.ProcessEnv): string {
  const name = env.DEMO_PLATFORM_ADMIN_NAME;
  return typeof name === "string" && /^[ -~]{1,100}$/.test(name) && name.trim() !== "" ? name : DIRECT_NAME;
}

const usage = (name: string): string[] => [
  `Usage: ${name} <command> [options]`,
  "",
  "  first-admin --email <address> --username <name>",
  "      Make the site's owner its admin, with this address and username, and print a sign-in link. Works once.",
  "  signin-link --email <address>",
  "      Recovery only, while the settings file holds RECOVERY_LINKS=on: print a sign-in link for the account with this address. It works once and for 15 minutes.",
  "  change-email --username <name> --email <address>",
  "      Recovery only, while the settings file holds RECOVERY_LINKS=on: change the email address of the account with this username at once, without a mailed link. For a site whose mail is off.",
  "  mail-check [--send-to <address>]",
  "      Say whether mail is set up, without showing any setting. With --send-to, send one test mail.",
  "  audit [--last <n>]",
  "      Print the last n rows of the audit record, oldest first (default 20, at most 1000).",
  "  audit --admin [--workspace <id>] [--csv]",
  "      Print the admin actions in the audit record, oldest first; with --csv, as CSV.",
  "  terms publish <file>",
  '      Publish the site\'s terms from a plain-text file (the format is in docs/terms-example.txt); "-" reads it from standard input. From then on every account is asked to agree to them before it uses the dashboard.',
  "  terms list",
  "      List every published version of the terms, oldest first, with how many accounts agreed to each.",
  "  terms show <id>",
  "      Print one version of the terms exactly as it was published.",
  "  billing-sweep [--dry-run | --force]",
  "      On a site with billing: send the warning mails that are due and, only while the settings file holds BILLING_REMOVAL=on, remove what is due, a few workspaces at most. Prints counts. With --dry-run, says what it would do and changes nothing. Run it once a day.",
  "  billing-sweep --clear-claim <workspace id>",
  "      Clear a workspace's warning mail whose sending was never confirmed, so the next sweep sends it again.",
  "  storage-sweep [--dry-run | --force]",
  "      Send the low storage mails that are due and were not sent when the storage filled up (mail was off, or the mail server refused), with or without billing. Prints counts. With --dry-run, says what it would send and changes nothing. Run it once a day. With the files on R2 it also cleans up upload addresses that were handed out and never used (with --dry-run: counts only).",
  "  storage-sweep --clear-claim <workspace id>",
  "      Clear a workspace's low storage mail whose sending was never confirmed, so the next check or sweep sends it again if it is still due.",
  "  audit-trim [--dry-run | --force] [--allow-large]",
  "      Delete the audit rows older than AUDIT_KEEP_DAYS days (default 365, from 30 to 3650), and those of the admin's and the server operator's actions older than AUDIT_ADMIN_KEEP_DAYS days (default 2555, 7 years, never fewer than AUDIT_KEEP_DAYS), in small batches, at most 100,000 a run, except those of a workspace on hold, only while the settings file holds AUDIT_TRIM=on; otherwise, and with --dry-run, count what it would delete and change nothing. Prints counts. Run it once a day.",
  "      It refuses when the newest row is more than a day after the clock; when the record holds 1,000 rows or more and more than half of the rows no hold keeps are due; and when every row no hold keeps is due, whatever the size. --allow-large lets the last two through for this one run, after you checked the clock.",
  "  audit-trim --future",
  "      Show how many audit rows are dated more than a day after the clock, the earliest and the latest: the rows that make audit-trim refuse. Counts and times only; changes nothing.",
  "  audit-hold --workspace <workspace id> on|off",
  "      Put a workspace's audit rows on hold, so the trim deletes none of them, or take the hold off. Works for a deleted workspace whose rows are still in the record.",
  "  audit-hold list",
  "      List the workspaces on hold, with when each hold began.",
  "  r2-check",
  "      With the five R2 settings in the settings file, whatever FILE_STORE says: mark each bucket with its role the first time (r2-check/role.txt) and check that mark every time after, so two swapped bucket names are found; then write one small probe file to each bucket, read it back, compare it, delete it and check that it is gone. Prints one line per bucket and a verdict.",
  "  monitor [--force]",
  "      Run the monitor's checks once, store their results, and mail the operator (OPERATOR_MAIL_TO) what is due: an urgent problem at once, the daily digest, the weekly all-clear. Prints one line per check. Run it every hour.",
  "  monitor --forget-safety-copy",
  "      After the safety copy was retired on purpose (its Worker, its status file and its install marker removed): forget that it was ever seen, so the monitor says \"not set up\" for it again instead of alarming.",
  "  tick",
  "      Run what the schedule says is due: the monitor, the billing sweep, the storage sweep, the audit trim and the upload clean-up, each as often and at the time the Admin page's Scheduled jobs card sets, each at most once per slot. Prints each job's lines and how many ran. Run it every 15 minutes, from one cron line, through cpanel.sh admin or in the container (process 1 is the app); until an admin presses Start on the card it only notes that it ran. Once started, the four commands above no longer run their job without --force, and say so, unless the timer has not ticked for 45 minutes.",
  "  jobs-stop",
  "      The way back from Start: the scheduled jobs are stopped, the tick only notes that it ran, and the four commands above run their jobs again. Recorded in the audit record.",
  "  files-copy --from disk --to r2 --app-is-stopped [--dry-run] [--remove-extra --expect-extra <n>]",
  "  files-copy --from r2 --to disk --app-is-stopped [--dry-run] [--remove-extra --expect-extra <n>]",
  "      Copy the files to the side the site does not serve from now: the data folder's private files and the private bucket, its public files and the public bucket, never one into the other. Each file is copied with its type and cache control and read back to compare its size and SHA-256; one already the same is left alone, so it can be run again. A file at the destination that the source does not hold is counted and left in place. Prints counts. It refuses to write to the side FILE_STORE names, and to run before r2-check has marked both buckets. Run it only with the app stopped, and say so with --app-is-stopped: a copy while files are being written can leave a deleted file, or a picture of a tour just made restricted, behind at the destination. With --dry-run, counts what it would do and changes nothing.",
  "      --remove-extra also deletes every file at the destination that the source does not hold, so the destination ends holding exactly the source's files. R2 has no bin: a file deleted there cannot be brought back. It needs --expect-extra <n>, the number of extra files a run with --dry-run --remove-extra shows, and refuses when that is not the number it finds, when a source is empty while its destination is not, or when the data folder has no drafts or public folder to copy from. A copy to R2 that leaves extra files in the public bucket ends with Not done: remove them before FILE_STORE is set to r2.",
  "  plan --workspace <workspace id> essentials|personal|none [--until YYYY-MM-DD]",
  "      Give a workspace a plan for free, or take it back, as the Admin page does. Recorded in the audit record.",
  "  plan list",
  "      List the workspaces with a free plan, with the plan and its end date.",
  // Approved wording (Ember for Alex, 11 Dec 2026) (the two plan-change usage lines and their descriptions; round 5 R7:
  // "a move between Mythicshot Personal and Essentials")
  "  plan-change show <workspace id>",
  "      On a site with billing: print the workspace's plan change in hand (a move between Mythicshot Personal and Essentials): its state, the amounts and the Stripe ids. Changes nothing.",
  "  plan-change clear <workspace id>",
  "      Remove it, so the subscriber can ask for a new preview: after money taken without the change was put right in Stripe, or a change stuck at Stripe was looked at. Refuses while Stripe still holds the change. Recorded in the audit record.",
  // Approved wording (Ember for Alex, 11 Dec 2026) (the --paid-handled usage line and its description)
  "  plan-change clear <workspace id> --paid-handled",
  // Approved wording (Ember for Alex, 11 Dec 2026) (round 5 R6: the description naming an overcharge over the cap)
  "      The same, after a payment taken for the change (or an overcharge over the cap) was refunded or credited in Stripe. Recorded in the audit record as handled.",
  "",
  "Without a command, --email with --username is first-admin, and --email alone is signin-link.",
];

const DEFAULT_AUDIT_ROWS = 20;
const MAX_AUDIT_ROWS = 1000;

const SAID = {
  linkFollows: "Open this link within 15 minutes to sign in:",
  noLinkHost: "No address for sign-in links is set, so the link is shown without one. Set APP_HOST and TOURS_HOST, or SITE_HOST.",
  pathFollows: "Open your site's address followed by:",
  noLink: "No link was made. Check the address, and that the site has an admin.",
  notAnEmail: "That is not an email address.",
  older: "The database is from an older version. Update the site first.",
  noDataDir: "DATA_DIR is not set, so the site's data is not known. Nothing was changed.",
  noDatabase: "There is no database in the data folder yet. Start the site once, then run this again.",
  busy: "The database is busy. Try again in a moment.",
  failed: "The command stopped on an unexpected error.",
  madeNoLink: "The admin was made, but no link was made. To get one, add the line RECOVERY_LINKS=on to the site's settings file, run the command again with --email alone, then remove the line.",
  recoveryOff: "Recovery links are off. To get one, add the line RECOVERY_LINKS=on to the site's settings file, run this again, then remove the line.",
  recoveryRemind: "Remove the line RECOVERY_LINKS=on from the settings file now.",
  changeOff: "Changing an email address here is off. To do it, add the line RECOVERY_LINKS=on to the site's settings file, run this again, then remove the line.",
  setupUnfinished: 'This site\'s setup did not finish. Follow "If the setup did not finish" in the hosting guide, then run this again.',
  mailOff: "Mail is off.",
  mailOn: "Mail is set to SMTP: host, port, user, password and sender are set.",
  mailNoLinkHost: "Mail is off because no address for sign-in links is set. Set APP_HOST and TOURS_HOST, or SITE_HOST.",
  auditEmpty: "The audit record is empty.",
  // UNAPPROVED wording
  auditNoAdmin: "The audit record holds no admin action.",
  // UNAPPROVED wording
  notRecorded: "This was not written to the audit record: the site's database could not be written.",
  // No data folder, or no database in it (rework round 2, D9): nothing could be written, and this says why.
  notRecordedNoDb: "This was not written to the audit record: there is no site database here.",
  // A database there but not migrated (rework round 3, F8): the existing "older version" line does not say the row was not written, and this does. UNAPPROVED wording.
  notRecordedOlder: "This was not written to the audit record: the site's database is from an older version.",
} as const;

/**
 * files-copy's line when its result row (`files_copied`) was written but the row before the copy (`action_started`)
 * could not be: the copy is in the record, only the proof that it began is not. Fixed text.
 */
// Approved wording (Alex, 10 Dec 2026)
export const FILES_COPY_STARTED_NOT_RECORDED = "The copy was written to the audit record, but the row saying it began could not be written: the site's database could not be written at the start.";

/** What plan says (new-wording.md's lines where it has them; UNAPPROVED wording for the rest). */
/** What plan-change says (Plan 14, rework round 4 F2). Ids, states and amounts only; never a secret or an address. */
export const PLAN_CHANGE_SAID = {
  // Approved wording (Ember for Alex, 11 Dec 2026) (every line of plan-change, the over-cap sentence in `show`,
  // invoiceOpen, creditOwed, showDown, scheduleHeld, paidTaken, the downFlags texts and " Credit used: {n} {currency}."
  // in show included)
  none: "This workspace has no plan change on record.",
  show: (ws: string, r: ChangeRecord): string[] => [
    `Plan change of ${ws}: ${r.state}${r.stuck === 1 ? " (stuck: the operator was told)" : ""}, from Mythicshot Personal to ${r.target === "yearly" ? "Mythicshot Essentials, yearly" : "Mythicshot Essentials, monthly"}.`,
    // Approved wording (Ember for Alex, 11 Dec 2026) (activation rework 1 item 4: the over-cap sentence ending "then clear
    // this with --paid-handled.")
    `Shown as due today: ${r.due} ${r.cur} (minor units). Charged: ${r.charged === undefined ? "not known" : `${r.charged} ${r.cur}`}.${r.creditUsed === undefined ? "" : ` Credit used: ${r.creditUsed} ${r.cur}.`} Credited back: ${r.credited === undefined ? (r.creditDue === undefined ? "none" : `${r.creditDue} ${r.cur} still to credit`) : `${r.credited} ${r.cur}`}.${r.overDue === undefined ? "" : ` Charged ${r.overDue} ${r.cur} over the cap: credit it by hand in Stripe, then clear this with --paid-handled.`}`,
    `Stripe: subscription ${r.sub}, customer ${r.customer}, price ${r.from} to ${r.price}, invoice ${r.invoice ?? "none"}.`,
    `Previewed ${new Date(r.at).toISOString()}; first confirmed ${r.first === undefined ? "never" : new Date(r.first).toISOString()}.`,
  ],
  held: "Stripe still holds this plan change (a pending update), so nothing was cleared. Wait until it ends (about a day), then run this again.",
  busy: "This plan change is being sent to Stripe right now, so nothing was cleared. Run this again in a few minutes.",
  noStripe: "Stripe could not be read, so nothing was cleared. Try again later.",
  cleared: (ws: string, state: string) => `The plan change of ${ws} was cleared (it was ${state}). The subscriber can ask for a new preview. Recorded in the audit record.`,
  lost: "The plan change changed while this ran, so nothing was cleared. Run this again.",
  invoiceOpen: "The change's invoice is still open at Stripe and could still be paid, so nothing was cleared. Void it in Stripe first, then run this again.",
  creditOwed: "A credit for an overcharge is still owed on this change, so nothing was cleared. Credit it in Stripe (or wait for the next sweep to), then run this again.",
  showDown: (ws: string, r: DownRecord): string[] => [
    `Plan change of ${ws}: ${r.state}${r.stuck === 1 ? " (stuck: the operator was told)" : ""}, from Mythicshot Essentials, ${r.plan_was} to Mythicshot Personal on ${new Date(r.ends).toISOString().slice(0, 10)}.`,
    `Stripe: subscription ${r.sub}, customer ${r.customer}, price ${r.from} to ${r.to}, schedule ${r.schedule ?? "none"}.`,
    `Previewed ${new Date(r.at).toISOString()}; first confirmed ${r.first === undefined ? "never" : new Date(r.first).toISOString()}.`,
  ],
  scheduleHeld: "Stripe still holds a schedule on this subscription, so nothing was cleared. Release it in Stripe first (the move then does not happen), then run this again.",
  // Approved wording (Ember for Alex, 11 Dec 2026) (rework 4 item 4: after the move)
  attachedHeld: "Stripe still holds the site's schedule on this subscription after the move, so nothing was cleared. Release it in Stripe first (the plan stays Mythicshot Personal), then run this again.",
  paidTaken: "A payment was taken for this change, so nothing was cleared. Refund or credit it in Stripe, then run this again with --paid-handled.",
  downFlags: (r: DownRecord): string => {
    // Approved wording (Ember for Alex, 11 Dec 2026) (rework 4 item 10: where a stuck mark came from)
    const from = { undo: "an undo Stripe could not do", unsure: "no answer for a day", foreign: "a schedule made or edited in Stripe", late: "the day came during an undo", release: "a release that keeps failing", unchecked: "" } as const;
    // Approved wording (Ember for Alex, 11 Dec 2026) (activation rework 1 item 9: "foreign (a schedule made or edited in
    // Stripe is on the subscription)")
    // Approved wording (Ember for Alex, 11 Dec 2026) (activation rework 2 m1: "reshaped (edited in Stripe around the move's
    // moment; the site never releases it)" and, for a foreign or reshaped record, "attached (a schedule is still on the
    // subscription after the move)")
    // Approved wording (Ember for Alex, 11 Dec 2026) (sandbox fixes rework 3 item 2: "unchecked (the plan changed on the
    // day without the amount check; compare the day's invoice with the price shown)")
    const f = [r.stuck === 1 ? `stuck (the operator was told${r.stuckFrom === undefined || r.stuckFrom === "unchecked" ? "" : `; from ${from[r.stuckFrom]}`})` : null, r.stuckFrom === "unchecked" ? "unchecked (the plan changed on the day without the amount check; compare the day's invoice with the price shown)" : null, r.foreign === 1 ? "foreign (a schedule made or edited in Stripe is on the subscription)" : null, r.dropped === 1 ? "dropped (the card says the move is no longer scheduled)" : null, r.attached === 1 ? (r.stuckFrom === "foreign" || r.reshaped === 1 ? "attached (a schedule is still on the subscription after the move)" : "attached (the site's schedule is still on the subscription after the move)") : null, r.reshaped === 1 ? "reshaped (edited in Stripe around the move's moment; the site never releases it)" : null].filter((x) => x !== null);
    return `Flags: ${f.length === 0 ? "none" : f.join(", ")}.`;
  },
} as const;

export const PLAN_SAID = {
  noBilling: "This site has no billing, so every workspace already has everything.",
  noChange: "Nothing would change. Pick another plan or date.",
  badDay: "Pick a day from tomorrow up to 5 years ahead.",
  removal: "Finish or undo the removal first.",
  payment: "A payment is being confirmed for this workspace. Try again in a few minutes.",
  // UNAPPROVED wording
  notFound: "No workspace has that id. Nothing was changed.",
  // UNAPPROVED wording
  hasEverything: "This workspace has everything already: it is the admin's, or it was made before billing was switched on. Nothing was changed.",
  // UNAPPROVED wording
  given: (id: string, name: string, until: number | null) => `${id} now has ${name} for free, ${until === null ? "with no end date" : `until ${fullDate(until - DAY_MS)}`}.`,
  // UNAPPROVED wording
  takenBack: (id: string) => `The free plan of ${id} was taken back.`,
  // UNAPPROVED wording
  none: "No workspace has a free plan.",
  row: (id: string, plan: string, until: number | null) => `${id}  ${plan}  ${until === null ? "no end date" : `until ${new Date(until - DAY_MS).toISOString().slice(0, 10)}`}`,
} as const;

/** What the terms commands say: fixed lines, and functions for the lines that carry a version's number, id or label. */
export const TERMS_SAID = {
  notRead: "The file could not be read. Nothing was changed.",
  refused: (reason: string) => `The terms were not published: ${reason}`,
  same: (version: { seq: number; id: string } | null) =>
    version === null ? "These terms are the same as a version already published. Nothing was changed." : `These terms are the same as version ${version.seq} (${version.id}), already published. Nothing was changed.`,
  busy: "Another version of the terms was published at the same moment. Nothing was changed; run the command again.",
  published: (seq: number, id: string, label: string) => `Published version ${seq} of the terms, "${label}" (${id}).`,
  publishedNext: "From now on every account is asked to agree to it at its next sign-in or dashboard request. Connected computers keep working.",
  none: "No terms have been published. Nobody is asked to agree to anything.",
  row: (seq: number, id: string, at: number, label: string, agreed: number, current: boolean) =>
    `${seq}  ${id}  ${new Date(at).toISOString()}  "${label}"  ${agreed === 1 ? "1 account agreed" : `${agreed} accounts agreed`}${current ? "  (current)" : ""}`,
  notFound: "No version of the terms has that id.",
  shown: (seq: number, at: number, sha256: string) => `Version ${seq} of the terms, published ${new Date(at).toISOString()}, SHA-256 ${sha256}:`,
} as const;

/**
 * A line of stored text made safe for a terminal: every control character, line or paragraph
 * separator and direction control becomes U+FFFD. parseTerms never stores one; this holds
 * even for a database changed by other means.
 */
function forTerminal(text: string): string {
  return text.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, "\ufffd");
}

/**
 * The bytes of a terms file, at most TERMS_LIMITS.fileBytes: "-" is standard input. A relative
 * path is taken from the folder the person ran cpanel.sh in when it says so
 * (DEMO_PLATFORM_ADMIN_FROM, an absolute path), else from this process's own folder. null when
 * there is no such file or it cannot be read; "too_large" past the cap.
 */
async function readTermsFile(file: string, env: NodeJS.ProcessEnv, opts: AdminOptions): Promise<Uint8Array | "too_large" | null> {
  if (file === "-") return (opts.readStdin ?? readStdinCapped)();
  const from = env.DEMO_PLATFORM_ADMIN_FROM;
  const path = isAbsolute(file) || typeof from !== "string" || !isAbsolute(from) ? resolve(file) : resolve(from, file);
  try {
    const st = statSync(path);
    if (!st.isFile()) return null;
    if (st.size > TERMS_LIMITS.fileBytes) return "too_large";
    const bytes = readFileSync(path);
    return bytes.byteLength > TERMS_LIMITS.fileBytes ? "too_large" : new Uint8Array(bytes);
  } catch {
    return null;
  }
}

/** Standard input, read until it ends or passes TERMS_LIMITS.fileBytes. */
async function readStdinCapped(): Promise<Uint8Array | "too_large"> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    total += chunk.byteLength;
    if (total > TERMS_LIMITS.fileBytes) return "too_large";
    chunks.push(chunk);
  }
  return new Uint8Array(Buffer.concat(chunks));
}

const REFUSED: Record<ClaimProblem, string> = {
  has_admin: "This site already has an admin. Nothing was changed.",
  not_set_up: "This site is not set up yet. Open the setup page first.",
  bad_email: SAID.notAnEmail,
  email_taken: "That email address belongs to another account.",
  bad_username: "A username is 3 to 30 lowercase letters, digits and hyphens, and starts with a letter.",
  reserved: "That username is reserved. Choose another.",
  username_taken: "That username is taken.",
};

/** What change-email says when it changes nothing. */
const NOT_CHANGED: Record<EmailSetProblem, string> = {
  bad_email: "That is not an email address. Nothing was changed.",
  no_account: "No account has that username. Nothing was changed.",
  email_taken: "That email address belongs to another account. Nothing was changed.",
  same_email: "That is already the account's email address. Nothing was changed.",
};

type Parsed =
  | { kind: "help" }
  | { kind: "change-email"; username: string; email: string }
  | { kind: "first-admin"; email: string; username: string }
  | { kind: "signin-link"; email: string }
  | { kind: "mail-check"; sendTo: string | null }
  | { kind: "audit"; last: number }
  | { kind: "audit-admin"; workspaceId: string | null; csv: boolean }
  | { kind: "terms-publish"; file: string }
  | { kind: "terms-list" }
  | { kind: "terms-show"; id: string }
  | { kind: "billing-sweep"; dryRun: boolean; force: boolean }
  | { kind: "clear-claim"; workspaceId: string }
  | { kind: "storage-sweep"; dryRun: boolean; force: boolean }
  | { kind: "storage-clear-claim"; workspaceId: string }
  | { kind: "audit-trim"; dryRun: boolean; allowLarge: boolean; force: boolean }
  | { kind: "audit-future" }
  | { kind: "audit-hold"; workspaceId: string; on: boolean }
  | { kind: "audit-hold-list" }
  | { kind: "r2-check" }
  | { kind: "monitor"; force: boolean }
  | { kind: "monitor-forget" }
  | { kind: "tick" }
  | { kind: "jobs-stop" }
  | { kind: "plan"; workspaceId: string; plan: "essentials" | "personal" | "none"; until: string | null }
  | { kind: "plan-list" }
  | { kind: "plan-change"; action: "show" | "clear"; workspaceId: string; paidHandled?: boolean }
  | FilesCopy;

type FilesCopy = { kind: "files-copy"; from: "disk" | "r2"; to: "disk" | "r2"; dryRun: boolean; stopped: boolean; removeExtra: boolean; expectExtra: number | null };

const COMMANDS = ["first-admin", "signin-link", "change-email", "mail-check", "audit"] as const;
type Command = (typeof COMMANDS)[number];
const FLAGS: Record<Command | "", readonly string[]> = {
  "": ["--email", "--username"],
  "first-admin": ["--email", "--username"],
  "signin-link": ["--email"],
  "change-email": ["--username", "--email"],
  "mail-check": ["--send-to"],
  audit: ["--last"],
};

/** The arguments as a command, or null for anything it does not take exactly. */
function parseArgs(argv: readonly string[]): Parsed | null {
  if (argv.length === 1 && (argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help")) return { kind: "help" };
  // The sweep takes one option without a value, and nothing else.
  if (argv[0] === "billing-sweep") {
    if (argv.length === 1) return { kind: "billing-sweep", dryRun: false, force: false };
    if (argv.length === 2 && argv[1] === "--dry-run") return { kind: "billing-sweep", dryRun: true, force: false };
    if (argv.length === 2 && argv[1] === "--force") return { kind: "billing-sweep", dryRun: false, force: true };
    if (argv.length === 3 && argv[1] === "--clear-claim" && /^ws_[0-9a-f]{24}$/.test(argv[2])) return { kind: "clear-claim", workspaceId: argv[2] };
    return null;
  }
  // So does the storage sweep.
  if (argv[0] === "storage-sweep") {
    if (argv.length === 1) return { kind: "storage-sweep", dryRun: false, force: false };
    if (argv.length === 2 && argv[1] === "--dry-run") return { kind: "storage-sweep", dryRun: true, force: false };
    if (argv.length === 2 && argv[1] === "--force") return { kind: "storage-sweep", dryRun: false, force: true };
    if (argv.length === 3 && argv[1] === "--clear-claim" && /^ws_[0-9a-f]{24}$/.test(argv[2])) return { kind: "storage-clear-claim", workspaceId: argv[2] };
    return null;
  }
  // The audit trim takes --dry-run and --allow-large, or --future alone; the hold, a workspace id
  // and on or off, or list.
  if (argv[0] === "audit-trim") {
    const rest = argv.slice(1);
    if (rest.length === 1 && rest[0] === "--future") return { kind: "audit-future" };
    if (rest.some((a) => a !== "--dry-run" && a !== "--allow-large" && a !== "--force") || new Set(rest).size !== rest.length) return null;
    if (rest.includes("--dry-run") && rest.includes("--force")) return null;
    return { kind: "audit-trim", dryRun: rest.includes("--dry-run"), allowLarge: rest.includes("--allow-large"), force: rest.includes("--force") };
  }
  if (argv[0] === "audit-hold") {
    if (argv.length === 2 && argv[1] === "list") return { kind: "audit-hold-list" };
    if (argv.length === 4 && argv[1] === "--workspace" && /^ws_[0-9a-f]{24}$/.test(argv[2]) && (argv[3] === "on" || argv[3] === "off")) return { kind: "audit-hold", workspaceId: argv[2], on: argv[3] === "on" };
    return null;
  }
  // audit --admin takes --workspace with an id and --csv, each once, in any order; audit without --admin is the generic parser's.
  if (argv[0] === "audit" && argv.includes("--admin")) return parseAuditAdmin(argv.slice(1));
  if (argv[0] === "r2-check") return argv.length === 1 ? { kind: "r2-check" } : null;
  if (argv[0] === "monitor") {
    if (argv.length === 1) return { kind: "monitor", force: false };
    if (argv.length === 2 && argv[1] === "--force") return { kind: "monitor", force: true };
    return argv.length === 2 && argv[1] === "--forget-safety-copy" ? { kind: "monitor-forget" } : null;
  }
  if (argv[0] === "files-copy") return parseFilesCopy(argv.slice(1));
  if (argv[0] === "tick") return argv.length === 1 ? { kind: "tick" } : null;
  if (argv[0] === "jobs-stop") return argv.length === 1 ? { kind: "jobs-stop" } : null;
  if (argv[0] === "plan") return parsePlan(argv.slice(1));
  // plan-change show|clear <workspace id>, exactly.
  if (argv[0] === "plan-change") {
    if (argv.length === 3 && (argv[1] === "show" || argv[1] === "clear") && /^ws_[0-9a-f]{24}$/.test(argv[2])) return { kind: "plan-change", action: argv[1], workspaceId: argv[2] };
    // clear … --paid-handled: a payment taken for the change was refunded or credited in Stripe by a person (rework 2 S6).
    if (argv.length === 4 && argv[1] === "clear" && /^ws_[0-9a-f]{24}$/.test(argv[2]) && argv[3] === "--paid-handled") return { kind: "plan-change", action: "clear", workspaceId: argv[2], paidHandled: true };
    return null;
  }
  // The terms commands take words, not options: exactly these shapes and nothing more.
  if (argv[0] === "terms") {
    if (argv.length === 2 && argv[1] === "list") return { kind: "terms-list" };
    if (argv.length === 3 && argv[1] === "show" && argv[2] !== "") return { kind: "terms-show", id: argv[2] };
    if (argv.length === 3 && argv[1] === "publish" && argv[2] !== "" && (argv[2] === "-" || !argv[2].startsWith("-"))) return { kind: "terms-publish", file: argv[2] };
    return null;
  }
  let i = 0;
  let command: Command | "" = "";
  if (argv.length > 0 && (COMMANDS as readonly string[]).includes(argv[0])) {
    command = argv[0] as Command;
    i = 1;
  }
  const allowed = FLAGS[command];
  const values = new Map<string, string>();
  for (; i < argv.length; i++) {
    const a = argv[i];
    const eq = a.indexOf("=");
    const name = a.startsWith("--") && eq > 0 ? a.slice(0, eq) : a;
    if (!allowed.includes(name) || values.has(name)) return null;
    let value: string | undefined;
    if (name !== a) {
      value = a.slice(eq + 1);
    } else {
      value = argv[i + 1];
      i += 1;
    }
    // A value that is missing, empty or another option is no value.
    if (value === undefined || value === "" || value.startsWith("--")) return null;
    values.set(name, value);
  }
  const email = values.get("--email");
  const username = values.get("--username");
  switch (command) {
    case "":
      if (email === undefined) return null;
      return username === undefined ? { kind: "signin-link", email } : { kind: "first-admin", email, username };
    case "first-admin":
      return email === undefined || username === undefined ? null : { kind: "first-admin", email, username };
    case "signin-link":
      return email === undefined ? null : { kind: "signin-link", email };
    case "change-email":
      return email === undefined || username === undefined ? null : { kind: "change-email", username, email };
    case "mail-check":
      return { kind: "mail-check", sendTo: values.get("--send-to") ?? null };
    case "audit": {
      const last = values.get("--last");
      if (last === undefined) return { kind: "audit", last: DEFAULT_AUDIT_ROWS };
      if (!/^[1-9][0-9]{0,3}$/.test(last) || Number(last) > MAX_AUDIT_ROWS) return null;
      return { kind: "audit", last: Number(last) };
    }
  }
}

/** audit --admin's words: --admin, and optionally --workspace <id> and --csv, each once. */
function parseAuditAdmin(args: readonly string[]): Parsed | null {
  let admin = false;
  let csv = false;
  let workspaceId: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--admin" && !admin) admin = true;
    else if (a === "--csv" && !csv) csv = true;
    else if (a === "--workspace" && workspaceId === null && i + 1 < args.length && /^ws_[0-9a-f]{24}$/.test(args[i + 1]!)) workspaceId = args[++i]!;
    else return null;
  }
  return admin ? { kind: "audit-admin", workspaceId, csv } : null;
}

/** plan's words: `list`, or --workspace with an id, the plan, and --until with a day, each once, in any order. */
function parsePlan(args: readonly string[]): Parsed | null {
  if (args.length === 1 && args[0] === "list") return { kind: "plan-list" };
  let workspaceId: string | null = null;
  let plan: "essentials" | "personal" | "none" | null = null;
  let until: string | null = null;
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--workspace" || a === "--until") {
      const v = args[++i];
      if (v === undefined || v.startsWith("-")) return null;
      if (a === "--workspace") {
        if (workspaceId !== null || !/^ws_[0-9a-f]{24}$/.test(v)) return null;
        workspaceId = v;
      } else {
        if (until !== null || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}$/.test(v)) return null;
        until = v;
      }
    } else if (a === "essentials" || a === "personal" || a === "none") {
      if (plan !== null) return null;
      plan = a;
    } else return null;
  }
  if (workspaceId === null || plan === null || (plan === "none" && until !== null)) return null;
  return { kind: "plan", workspaceId, plan, until };
}

/** files-copy's options: --from and --to, disk and r2 one each way, and the three flags, each at most once. */
function parseFilesCopy(args: readonly string[]): FilesCopy | null {
  const values = new Map<string, string>();
  const flags = new Set<string>();
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--dry-run" || a === "--app-is-stopped" || a === "--remove-extra") {
      if (flags.has(a)) return null;
      flags.add(a);
      continue;
    }
    const eq = a.indexOf("=");
    const name = eq > 0 ? a.slice(0, eq) : a;
    if ((name !== "--from" && name !== "--to" && name !== "--expect-extra") || values.has(name)) return null;
    const value = eq > 0 ? a.slice(eq + 1) : args[++i];
    if (name === "--expect-extra" ? value === undefined || !/^(0|[1-9][0-9]{0,8})$/.test(value) : value !== "disk" && value !== "r2") return null;
    values.set(name, value);
  }
  // The count goes only with --remove-extra, which it confirms.
  if (values.has("--expect-extra") && !flags.has("--remove-extra")) return null;
  const from = values.get("--from") as "disk" | "r2" | undefined;
  const to = values.get("--to") as "disk" | "r2" | undefined;
  if (from === undefined || to === undefined || from === to) return null;
  const expect = values.get("--expect-extra");
  return { kind: "files-copy", from, to, dryRun: flags.has("--dry-run"), stopped: flags.has("--app-is-stopped"), removeExtra: flags.has("--remove-extra"), expectExtra: expect === undefined ? null : Number(expect) };
}

/** The file stores of these deps: nothing this command does reads or writes a file. */
const NO_FILES: FileStore = {
  put: () => Promise.reject(new Error("the admin command stores no file")),
  get: () => Promise.reject(new Error("the admin command reads no file")),
  delete: () => Promise.reject(new Error("the admin command deletes no file")),
};

/** True for SQLite's answer when another connection held the write lock past the busy timeout. */
function isBusy(err: unknown): boolean {
  for (let e: unknown = err, depth = 0; e instanceof Error && depth < 3; e = e.cause, depth++) {
    if (/\bdatabase is locked\b|\bSQLITE_BUSY\b/i.test(e.message)) return true;
  }
  return false;
}

/** The mail settings in one sentence, with the exit code a check of them gets. Never a value. */
function mailState(mail: { mode: "off" | "smtp"; problem: string | null; setting: string | null }): { line: string; usable: boolean; code: number } {
  if (mail.mode === "smtp") return { line: SAID.mailOn, usable: true, code: 0 };
  if (mail.problem === null) return { line: SAID.mailOff, usable: false, code: 0 };
  return { line: mail.setting === null ? SAID.mailNoLinkHost : `Mail is off because ${mail.setting} is missing or not usable.`, usable: false, code: 1 };
}

/** The lines that hand a person their link, or the path when the site has no configured address. */
function linkLines(link: { link: string; whole: boolean }): string[] {
  return link.whole ? [SAID.linkFollows, link.link] : [SAID.noLinkHost, SAID.pathFollows, link.link];
}

type AuditRow = { at: number; event: string; user_id: string | null; workspace_id: string | null; subject: string | null; detail: string | null };

/** One audit row as a line: time, event, the ids that are set, and the detail when there is one. */
function auditLine(row: AuditRow): string {
  const parts = [new Date(row.at).toISOString(), row.event];
  if (row.user_id !== null) parts.push(`account=${row.user_id}`);
  if (row.workspace_id !== null) parts.push(`workspace=${row.workspace_id}`);
  if (row.subject !== null) parts.push(`subject=${row.subject}`);
  if (row.detail !== null) parts.push(row.detail);
  // A name in a detail (a rename, a username) is held to its rule; the line is made safe for a terminal all the same.
  return forTerminalLine(parts.join("  "));
}

/**
 * Writes one audit row for a server command that changed something outside the database (r2-check,
 * files-copy, mail-check --send-to), under the operator's fixed id, in the site's database. Without
 * a data folder or a database in it (a site never started, or these commands run before the setup), a
 * database that is not migrated, or a write that fails, it says the one line that it was not recorded:
 * the command's own work is done and stays done. Exported for its test.
 */
export async function recordServerRow(env: NodeJS.ProcessEnv, config: Config | null, entry: AuditEntry, out: (line: string) => void): Promise<void> {
  const dir = env.DATA_DIR;
  const dbPath = typeof dir === "string" && dir !== "" ? join(dir, "db.sqlite") : null;
  // No database to write to (DATA_DIR unset, or no db.sqlite in it) while the command acted outside: said, never silent (rework B7), in its own true words (D9).
  if (dbPath === null || !existsSync(dbPath)) {
    out(SAID.notRecordedNoDb);
    return;
  }
  let db: NodeDb | null = null;
  try {
    db = new NodeDb(dbPath);
    const migrated = await db.first("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_migrations'");
    if (migrated === null || (await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [ACCOUNTS_MIGRATION])) === null) {
      out(SAID.notRecordedOlder);
      return;
    }
    const deps: Deps = { db, drafts: NO_FILES, pub: NO_FILES, config: config ?? ({} as Config), now: () => Date.now() };
    await db.batch([auditStatement(deps, { ...entry, userId: OPERATOR_ACTOR })]);
  } catch {
    out(SAID.notRecorded);
  } finally {
    db?.close();
  }
}

/**
 * Runs the command and returns its exit code: 0 when it did what was asked, 1 when it
 * refused or could not, 2 for arguments it does not take (the usage is printed, and
 * nothing of what was typed is repeated). `env` is the app's settings, as the app gets
 * them. `out` takes every line the command says.
 */
export async function runAdmin(argv: string[], env: NodeJS.ProcessEnv, out: (line: string) => void, opts: AdminOptions = {}): Promise<number> {
  try {
    return await runAdminCommand(argv, env, out, opts);
  } finally {
    // What the command deleted on R2, in its deletion receipts, before it ends (src/deletion-receipts.ts).
    await flushNodeReceipts();
  }
}

async function runAdminCommand(argv: string[], env: NodeJS.ProcessEnv, out: (line: string) => void, opts: AdminOptions): Promise<number> {
  const parsed = parseArgs(argv);
  if (parsed === null || parsed.kind === "help") {
    for (const line of usage(usageName(env))) out(line);
    return parsed === null ? 2 : 0;
  }

  if (parsed.kind !== "mail-check" && parsed.kind !== "r2-check" && (typeof env.DATA_DIR !== "string" || env.DATA_DIR === "")) {
    out(SAID.noDataDir);
    return 1;
  }
  let config;
  try {
    // A SOURCE_URL the server would refuse is no reason to close these commands: they show no page.
    config = configFromEnv(env, { forCommands: true });
  } catch (err) {
    // The app's own one line for a setting it would refuse to start with. It never holds a value.
    out(err instanceof Error ? err.message : SAID.failed);
    return 1;
  }

  if (parsed.kind === "r2-check" || parsed.kind === "files-copy") {
    try {
      return await filesCommand(parsed, env, out, opts);
    } catch {
      // Fixed lines only: an error's text is never shown.
      out(SAID.failed);
      return 1;
    }
  }

  if (parsed.kind === "mail-check") {
    const mail = mailFromEnv(env, config, opts.makeMailer ?? smtpMailer);
    let to: string | null = null;
    if (parsed.sendTo !== null) {
      to = parseEmail(parsed.sendTo);
      if (to === null) {
        out(SAID.notAnEmail);
        return 1;
      }
    }
    const state = mailState(mail);
    out(state.line);
    if (to === null) return state.code;
    if (!state.usable) return 1;
    // Mail is on only with an address for links, so this is the app address or SITE_HOST.
    const host = config.hosts?.app ?? config.siteHost ?? "";
    try {
      await mail.mailer.send({ to, subject: `Test mail from ${host}`, text: `This is a test mail from the site at ${host}. Nothing needs to be done.\n` });
    } catch (err) {
      out(`The mail server did not take the test mail (${err instanceof SmtpError ? err.reason : "unknown"}).`);
      await recordServerRow(env, config, { event: "mail_check_sent", detail: { by: "cli", taken: 0 } }, out);
      return 1;
    }
    out(`A test mail was handed to the mail server for ${to}.`);
    // Whether the mail server took it, never the address.
    await recordServerRow(env, config, { event: "mail_check_sent", detail: { by: "cli", taken: 1 } }, out);
    return 0;
  }

  const dbPath = join(env.DATA_DIR as string, "db.sqlite");
  // Opening a file that is not there would create an empty database: never from here.
  if (!existsSync(dbPath)) {
    out(SAID.noDatabase);
    return 1;
  }
  let db: NodeDb | null = null;
  try {
    db = new NodeDb(dbPath);
    const tables = await db.first("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = '_migrations'");
    const migrated = tables === null ? null : await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [ACCOUNTS_MIGRATION]);
    if (migrated === null) {
      out(SAID.older);
      return 1;
    }
    const deps: Deps = { db, drafts: NO_FILES, pub: NO_FILES, config, now: () => Date.now() };

    if (parsed.kind === "jobs-stop") {
      if ((await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [JOBS_MIGRATION])) === null) {
        out(SAID.older);
        return 1;
      }
      const r = await stopJobs(deps);
      out(r === "stopped" ? TICK_SAID.stopped : TICK_SAID.notStartedStop);
      return 0;
    }

    if (parsed.kind === "tick") {
      // Run as its own file where process 1 is not the app, the trim's settings cannot be known: nothing runs.
      if (opts.auditTrim?.source === "process-one-unknown") {
        out(TICK_SAID.unknown);
        return 1;
      }
      if ((await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [JOBS_MIGRATION])) === null) {
        out(SAID.older);
        return 1;
      }
      return await tickCommand(db, config, env, out, opts);
    }

    if (parsed.kind === "billing-sweep" || parsed.kind === "clear-claim") {
      if ((await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [REMOVAL_MIGRATION])) === null) {
        out(SAID.older);
        return 1;
      }
      if (parsed.kind === "clear-claim") {
        const n = await clearClaim({ db, drafts: NO_FILES, pub: NO_FILES, config, now: () => Date.now() }, parsed.workspaceId);
        out(clearClaimLine(n, n === 0 ? await youngWarningClaims(deps, parsed.workspaceId) : 0));
        return 0;
      }
      const open = db;
      return await recorded(open, "billing-sweep", howOf(parsed), out, () => billingRun(parsed.dryRun, open, config, env, out, opts));
    }

    if (parsed.kind === "storage-sweep" || parsed.kind === "storage-clear-claim") {
      if ((await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [STORAGE_MAIL_MIGRATION])) === null) {
        out(SAID.older);
        return 1;
      }
      if (parsed.kind === "storage-clear-claim") {
        const n = await clearStorageClaim(deps, parsed.workspaceId);
        out(clearStorageClaimLine(n, n === 0 ? await youngStorageClaims(deps, parsed.workspaceId) : 0));
        return 0;
      }
      return await storageSweepCommand(howOf(parsed), db, config, env, out, opts);
    }

    if (parsed.kind === "monitor" || parsed.kind === "monitor-forget") {
      if ((await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [MONITOR_MIGRATION])) === null) {
        out(SAID.older);
        return 1;
      }
      if (parsed.kind === "monitor-forget") {
        // Under the run lock, so a run going on cannot write back what is forgotten; the delete and its
        // row under the operator's fixed id are one batch (rework B6): neither lands without the other.
        const open = db;
        const forget = () => open.batch([forgetSafetyCopyStatement(), auditStatement(deps, { event: "safety_copy_forgotten", userId: OPERATOR_ACTOR, detail: { by: "cli" } })]).then(() => true);
        if ((await underRunLock({ db: open }, (opts.now ?? Date.now)(), forget)) === null) {
          out("The monitor is running just now. Nothing was changed; run this again in a minute.");
          return 1;
        }
        out("The monitor forgot the safety copy: it says \"not set up\" for it until a status file or its install marker is seen again.");
        return 0;
      }
      const open = db;
      return await recorded(open, "monitor", parsed.force ? "force" : "timer", out, () => monitorRun(open, config, env, out, opts, "hourly"), opts.now);
    }

    if (parsed.kind === "audit-trim" || parsed.kind === "audit-future" || parsed.kind === "audit-hold" || parsed.kind === "audit-hold-list") {
      if ((await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [AUDIT_HOLD_MIGRATION])) === null) {
        out(SAID.older);
        return 1;
      }
      return await auditCommand(parsed, deps, env, out, opts);
    }

    if (parsed.kind === "plan" || parsed.kind === "plan-list") return await planCommand(parsed, deps, out, opts);
    if (parsed.kind === "plan-change") return await planChangeCommand(parsed, deps, out, opts);

    if (parsed.kind === "audit-admin") {
      // Every admin action, oldest first, a thousand rows a read; each line made safe for a terminal,
      // each CSV cell inert (src/audit-view.ts). No cap: the operator asked for the whole record.
      if (parsed.csv) out(CSV_HEADER);
      // Paged on the record's own order (rework round 5, L4): a row written later with an older time is never skipped.
      // A database before migration 0050 has no such order: by time, as before.
      const seqToo = (await db.first<{ n: number }>("SELECT count(*) AS n FROM pragma_table_info('audit') WHERE name = 'seq'"))?.n === 1;
      let after = 0;
      let before: { at: number; id: string } | null = null;
      let any = false;
      for (;;) {
        const page: Awaited<ReturnType<typeof auditPage>> = seqToo
          ? await auditPage(deps, { workspace: parsed.workspaceId, kind: "admin", before: null, limit: 1000, bySeq: "asc", seqAfter: after })
          : await auditPage(deps, { workspace: parsed.workspaceId, kind: "admin", before, limit: 1000, oldestFirst: true });
        for (const [n, row] of page.rows.entries()) out(parsed.csv ? csvLine(row, page.seqs[n] ?? null) : terminalLine(row));
        any ||= page.rows.length > 0;
        if (!page.more || page.last === null) break;
        if (seqToo && page.last.seq !== null) after = page.last.seq;
        else before = page.after;
      }
      if (!any && !parsed.csv) out(SAID.auditNoAdmin);
      return 0;
    }

    if (parsed.kind === "terms-publish" || parsed.kind === "terms-list" || parsed.kind === "terms-show") {
      if ((await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [TERMS_MIGRATION])) === null) {
        out(SAID.older);
        return 1;
      }
      return await termsCommand(parsed, deps, env, out, opts);
    }

    switch (parsed.kind) {
      case "first-admin": {
        // The owner is the oldest account of the workspace the setup row names (claimFirstAdmin).
        const claim = await claimFirstAdmin(deps, { email: parsed.email, username: parsed.username });
        if (!claim.ok) {
          // A setup row with nobody in its workspace is a setup that stopped half-way, not a site never set up.
          const unfinished = claim.problem === "not_set_up" && (await db.first("SELECT 1 AS x FROM setup WHERE id = 1")) !== null;
          out(unfinished ? SAID.setupUnfinished : REFUSED[claim.problem]);
          return 1;
        }
        // The claim is written. Whatever goes wrong from here (a refusal, a busy database,
        // any error), the one true thing to say is that the admin exists and how to get a link.
        let link: Awaited<ReturnType<typeof signInLinkFor>>;
        try {
          link = await signInLinkFor(deps, parsed.email);
        } catch {
          link = { ok: false };
        }
        if (!link.ok) {
          out(SAID.madeNoLink);
          return 1;
        }
        const name = parseUsername(parsed.username);
        out(`The admin account "${name.ok ? name.username : ""}" was created.`);
        out("Your tours, their links and your tokens stay exactly as they are.");
        out("");
        for (const line of linkLines(link)) out(line);
        return 0;
      }
      case "signin-link": {
        // A link for an account that exists is a recovery tool, off unless the settings
        // file says so for this one run: nothing is made or recorded while it is off.
        if (opts.recoveryLinks !== true) {
          out(SAID.recoveryOff);
          return 1;
        }
        const link = await signInLinkFor(deps, parsed.email);
        if (!link.ok) {
          out(SAID.noLink);
          return 1;
        }
        for (const line of linkLines(link)) out(line);
        out(SAID.recoveryRemind);
        return 0;
      }
      case "change-email": {
        // Changing an address without a mailed link is a recovery tool, off unless the
        // settings file says so for this one run: nothing is read or written while it is off.
        if (opts.recoveryLinks !== true) {
          out(SAID.changeOff);
          return 1;
        }
        if ((await db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [EMAIL_CHANGE_MIGRATION])) === null) {
          out(SAID.older);
          return 1;
        }
        const changed = await setEmailOnServer(deps, { username: parsed.username, email: parsed.email });
        if (!changed.ok) {
          out(NOT_CHANGED[changed.problem]);
          return 1;
        }
        out(`The account "${parsed.username.trim().toLowerCase()}" now signs in with ${changed.email}.`);
        out(SAID.recoveryRemind);
        return 0;
      }
      default: {
        // audit
        const rows = await db.all<AuditRow>("SELECT at, event, user_id, workspace_id, subject, detail FROM audit ORDER BY at DESC, id DESC LIMIT ?", [parsed.last]);
        if (rows.length === 0) {
          out(SAID.auditEmpty);
          return 0;
        }
        for (const row of rows.reverse()) out(auditLine(row));
        return 0;
      }
    }
  } catch (err) {
    // Fixed lines only: an error's text is never shown, since it could carry anything.
    out(isBusy(err) ? SAID.busy : SAID.failed);
    return 1;
  } finally {
    db?.close();
  }
}

/**
 * billing-sweep (src/billing-sweep.ts): with the site's own data folder, its mail (sent directly,
 * as mail-check sends, without the mail thread) and its Stripe client, one sweep; removal only
 * with BILLING_REMOVAL=on in the settings. Prints the sweep's lines, counts only. Code 0 when the
 * sweep ran (whatever it found), 1 when it could not; and the run's counts for its record (Plan 7c).
 */
async function billingRun(dryRun: boolean, db: NodeDb, config: Config, env: NodeJS.ProcessEnv, out: (line: string) => void, opts: AdminOptions): Promise<RunDone> {
  const root = resolve(env.DATA_DIR as string);
  const mail = mailFromEnv(env, config, opts.makeMailer ?? smtpMailer);
  const billing = config.billing ?? null;
  const fileSettings = fileSettingsOrSay(env, out);
  if (fileSettings === null) return NOT_RUN;
  const files = siteFileStores(fileSettings, root, opts.r2);
  // A sweep that may remove what is due deletes stored files: on R2, only once both buckets are
  // known to carry their own role, so swapped bucket names in an edited settings file cannot make
  // it delete from the wrong bucket while it removes the rows.
  const removal = removalSwitchedOn(env[REMOVAL_SETTING]);
  if (fileSettings.mode === "r2" && removal && !dryRun) {
    const marks = await checkMarkers(files);
    if (!marks.ok) {
      out(FILES_SAID.sweepMarkers(marks));
      return NOT_RUN;
    }
  }
  const deps: Deps = {
    db,
    drafts: files.drafts,
    pub: files.pub,
    config,
    now: () => Date.now(),
    // Every send's outcome is recorded for the monitor's outgoing-mail check (src/mail-record.ts).
    ...(mail.mode === "smtp" ? { mail: recordingMailer(mail.mailer, db, () => Date.now()) } : {}),
    ...(billing === null ? {} : { stripe: (opts.makeStripe ?? ((key: string) => stripeOverFetch(key)))(billing.apiKey) }),
  };
  // With the files on R2, a workspace's removal removes the objects of its upload addresses too (src/direct-record.ts).
  const directObjects = siteDirect(fileSettings, opts.r2);
  if (directObjects !== undefined) deps.directObjects = directObjects;
  const summary = await billingSweep(deps, { dryRun, removal });
  for (const line of sweepLines(summary)) out(line);
  return { code: 0, counts: billingCounts(summary) };
}

/**
 * storage-sweep (src/storage-alert.ts): with the site's own data folder and its mail (sent
 * directly, as mail-check and billing-sweep send, without the mail thread), one storage sweep,
 * with or without billing. Then, with the files on R2 (whose store can remove direct objects), the
 * clean-up of unused upload addresses (src/direct-record.ts): at most NODE_SWEEP_MAX rows, noted as
 * the timer job "direct-sweep" (src/job-runs.ts); a dry run counts what is due and changes nothing. With the files on
 * disk it makes no call and says nothing. Prints the lines, counts only. Exit 0 when the sweep ran.
 */
async function storageSweepCommand(how: How, db: NodeDb, config: Config, env: NodeJS.ProcessEnv, out: (line: string) => void, opts: AdminOptions): Promise<number> {
  // Once the scheduled jobs are started, the tick runs both halves: one line, nothing run (unless the timer stopped).
  if (how === "timer") {
    const state = await commandState(db, Date.now());
    if (state.unreadable) {
      out(TICK_SAID.unreadable);
      return 1;
    }
    if (state.started && !state.timerStopped) {
      out(TICK_SAID.byTick("storage-sweep"));
      return 0;
    }
  }
  const fileSettings = fileSettingsOrSay(env, out);
  if (fileSettings === null) return 1;
  const dryRun = how === "dry";
  // Each half is recorded as its own scheduled job (Plan 7c): the storage sweep, then the clean-up where there is one.
  const code = await recorded(db, "storage-sweep", how, out, () => storageRun(dryRun, db, config, env, fileSettings, opts, out));
  if (siteDirect(fileSettings, opts.r2) === undefined) return code;
  await recorded(db, "direct-sweep", how, out, () => directRun(dryRun, db, config, fileSettings, opts, out), undefined, false);
  return code;
}

/** The storage sweep half of storage-sweep: its lines, and its counts. */
async function storageRun(dryRun: boolean, db: NodeDb, config: Config, env: NodeJS.ProcessEnv, fileSettings: FileStoreSettings, opts: AdminOptions, out: (line: string) => void): Promise<RunDone> {
  const root = resolve(env.DATA_DIR as string);
  const mail = mailFromEnv(env, config, opts.makeMailer ?? smtpMailer);
  const files = siteFileStores(fileSettings, root, opts.r2);
  const deps: Deps = {
    db,
    drafts: files.drafts,
    pub: files.pub,
    config,
    now: () => Date.now(),
    // Every send's outcome is recorded for the monitor's outgoing-mail check (src/mail-record.ts).
    ...(mail.mode === "smtp" ? { mail: recordingMailer(mail.mailer, db, () => Date.now()) } : {}),
  };
  const summary = await storageSweep(deps, { dryRun });
  for (const line of storageSweepLines(summary)) out(line);
  // The shared items' share of the pass (src/media.ts): abandoned replaces and the files a replace
  // swapped out. Never in a dry run, no line of its own, and a failure never fails the sweep.
  if (!dryRun) {
    try {
      await mediaHousekeeping(deps, () => true, 100);
    } catch {
      console.error("storage sweep: the shared items' clean-up could not run; the next run tries again");
    }
    // And the tours' replaced pictures of every workspace (src/replace.ts); it never throws.
    await replacedHousekeeping(deps, () => true, 100);
    // The published files' share (src/kept.ts): kept previous versions past their 30 days and retired files past their grace.
    try {
      await publishedHousekeeping(deps, () => true, 100);
    } catch {
      console.error("storage sweep: the published files' clean-up could not run; the next run tries again");
    }
    // Tour deletions their clients left unfinished (src/tours.ts): only files whose rows the member's own
    // delete already removed. An admin's account removal is never gone on with here: it is reported.
    await tourDeletionHousekeeping(deps, () => true, 100);
    // The deletion notice's rows older than a day (src/deletion-notice.ts).
    for (let i = 0; i < 100; i++) if ((await pruneItemDeletions(deps)) < PRUNE_ROWS) break;
  }
  return { code: 0, counts: storageCounts(summary) };
}

/**
 * The clean-up half of storage-sweep, and the upload clean-up of the tick: with the files on R2 (whose
 * store can remove direct objects), at most NODE_SWEEP_MAX rows, noted as the timer job "direct-sweep";
 * a dry run counts what is due and changes nothing. With the files on disk: no call, no line.
 */
async function directRun(dryRun: boolean, db: NodeDb, config: Config, fileSettings: FileStoreSettings, opts: AdminOptions, out: (line: string) => void): Promise<RunDone> {
  const directObjects = siteDirect(fileSettings, opts.r2);
  if (directObjects === undefined) return { code: 0, counts: {} };
  const withDirect: Deps = { db, drafts: NO_FILES, pub: NO_FILES, config, now: () => Date.now(), directObjects };
  if (dryRun) {
    const due = await dueDirect(withDirect);
    for (const line of directSweepLines({ looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0, more: false }, due)) out(line);
    return { code: 0, counts: directCounts({ looked: 0, firstPass: 0, secondPass: 0, landed: 0, failed: 0, more: false, due }) };
  }
  await noteJobRan(withDirect, "direct-sweep");
  const swept = await sweepDirectAll(withDirect);
  for (const line of directSweepLines(swept)) out(line);
  let resolved = 0;
  for (let page = 0; page < 100; page++) {
    const n = await resolveUnreadable(withDirect);
    resolved += n;
    if (n === 0) break;
  }
  const bad = unreadableLine(resolved);
  if (bad !== null) out(bad);
  await noteJobEnded(withDirect, "direct-sweep");
  // The Node clean-up stops at its own cap: the next run goes on, never the tick's next one.
  return { code: 0, counts: directCounts({ ...swept, more: false }) };
}

/**
 * What one job's run of these commands gave: its exit code, its counts for the record (null when it
 * could not run), and, when the record's outcome is not what the exit code says, that outcome (an audit
 * trim stopped by a safety limit exits 1 and is a run that did its job: ok).
 */
type RunDone = { code: number; counts: Counts | null; outcome?: "ok" | "failed" };
const NOT_RUN: RunDone = { code: 1, counts: null };

/** How a separate command was asked to run: by its cron line (no flag), as a dry run, or by hand with --force. */
type How = "timer" | "dry" | "force";
const howOf = (p: { dryRun: boolean; force: boolean }): How => (p.dryRun ? "dry" : p.force ? "force" : "timer");

/**
 * Runs one job of these commands (Plan 7c, src/jobs.ts). A dry run records nothing. Without a flag:
 * before the scheduled jobs are started, as before, recorded as its slot's run; once they are started,
 * the tick runs the job, so it runs nothing and says so in one line (exit 0). With --force: by hand,
 * recorded as such, only while no run of the job holds its mark. Recording never fails the command.
 */
async function recorded(db: NodeDb, job: ScheduledJob, how: How, out: (line: string) => void, work: () => Promise<RunDone>, now: () => number = () => Date.now(), say = true): Promise<number> {
  const clock = { db, now };
  let started: number | null = null;
  if (how === "timer") {
    const state = await commandState(db, now());
    if (state.unreadable) {
      if (say) out(TICK_SAID.unreadable);
      return 1;
    }
    if (state.started && !state.timerStopped) {
      if (say) out(TICK_SAID.byTick(job));
      return 0;
    }
    if (state.timerStopped) {
      // Started, but the timer stopped: this line runs its job after all, with the tick's own claim:
      // never a job paused on the card, never a slot the tick ran meanwhile.
      const fallback = await fallbackRunStarted(clock, job);
      if (fallback === "paused" || fallback === "taken") {
        if (say) out(fallback === "paused" ? TICK_SAID.paused(job) : TICK_SAID.taken(job));
        return 0;
      }
      if (say) out(TICK_SAID.timerStopped(job));
      started = fallback;
    } else {
      started = await commandRunStarted(clock, job);
    }
  } else if (how === "force") {
    const forced = await forcedRunStarted(clock, job);
    if (forced === "busy") {
      out(TICK_SAID.busy(job));
      return 1;
    }
    started = forced;
  }
  let done: RunDone;
  try {
    done = await work();
  } catch (err) {
    await commandRunEnded(clock, job, started, "failed", null);
    throw err;
  }
  const outcome = done.outcome ?? (done.code === 0 ? "ok" : "failed");
  await commandRunEnded(clock, job, started, outcome, outcome === "ok" ? done.counts : null);
  return done.code;
}

/** What tick and the separate commands say about the scheduled jobs. */
export const TICK_SAID = {
  nothing: "Tick done. Nothing was due.",
  notStarted: "Tick noted. The scheduled jobs are not started yet: start them on the Admin page.",
  ran: (n: number, failed: number) => `Tick done. Jobs run: ${n}. Failed: ${failed}.`,
  byTick: (job: ScheduledJob) => `${JOB_WORDS[job === "direct-sweep" ? "storage-sweep" : job]} is run by the scheduled jobs now; this line can be removed. Use --force to run it by hand.`,
  busy: (job: ScheduledJob) => `${JOB_WORDS[job]} is running just now. Nothing was done; run this again in a minute.`,
  timerStopped: (job: ScheduledJob) => `${JOB_WORDS[job === "direct-sweep" ? "storage-sweep" : job]}: the timer has not ticked for 45 minutes, so this line ran it.`,
  paused: (job: ScheduledJob) => `${JOB_WORDS[job === "direct-sweep" ? "storage-sweep" : job]} is paused on the Admin page, so this line did not run it.`,
  taken: (job: ScheduledJob) => `${JOB_WORDS[job === "direct-sweep" ? "storage-sweep" : job]} ran in its slot already. Nothing was run.`,
  unreadable: "Could not tell whether the scheduled jobs are started. Nothing was run.",
  stopped: "The scheduled jobs are stopped: the tick only notes that it ran, and the separate commands run their jobs again.",
  notStartedStop: "The scheduled jobs were not started. Nothing was changed.",
  unknown:
    "tick could not tell what the running app uses for AUDIT_TRIM and AUDIT_KEEP_DAYS: run as its own file it reads them only from the environment of process 1, which here cannot be read or is not the app's own server. Nothing was run. On shared hosting run it as cpanel.sh admin tick, which reads the settings file.",
} as const;

/**
 * tick (Plan 7c, src/tick.ts): what the schedule says is due, EVERY job that is due, each at most once
 * per slot, each with the same code and settings as its own command, the upload clean-up as the half
 * of storage-sweep it is; a trial run as that command's --dry-run. Each job's lines, then one closing
 * line. Exit 0 when no run failed, 1 when one did.
 */
async function tickCommand(db: NodeDb, config: Config, env: NodeJS.ProcessEnv, out: (line: string) => void, opts: AdminOptions): Promise<number> {
  const now = opts.now ?? (() => Date.now());
  let trimRefused = false;
  const ran = (done: RunDone): Counts => {
    if (done.code !== 0 || done.counts === null) throw new Error("tick: the job could not run");
    return done.counts;
  };
  const files = (): FileStoreSettings => {
    const f = fileSettingsOrSay(env, out);
    if (f === null) throw new Error("tick: the file settings cannot be used");
    return f;
  };
  const runners: Record<ScheduledJob, JobRunner> = {
    monitor: async () => ran(await monitorRun(db, config, env, out, opts, "learned")),
    "billing-sweep": async ({ trial }) => ran(await billingRun(trial, db, config, env, out, opts)),
    "storage-sweep": async ({ trial }) => ran(await storageRun(trial, db, config, env, files(), opts, out)),
    "audit-trim": async ({ trial }): Promise<Counts> => {
      // Off in the settings: no count of the record at all, as on the Worker.
      const given = opts.auditTrim;
      const trim = given === undefined ? env[AUDIT_TRIM_SETTING] : given.source === "process-one" ? given.trim : undefined;
      if (!trial && !auditTrimSwitchedOn(trim)) {
        out(TRIM_OFF_UNREAD);
        return { off: 1 };
      }
      const done = await auditRun(trial, false, { db, drafts: NO_FILES, pub: NO_FILES, config, now: () => Date.now() }, env, out, opts);
      if (done.counts === null || (done.outcome ?? (done.code === 0 ? "ok" : "failed")) !== "ok") throw new Error("tick: the job could not run");
      // Stopped by a safety limit (or a setting it cannot use): its record says why, and the tick exits 1 as the command does, so cron reports it.
      if (done.code !== 0) trimRefused = true;
      // Its own cap of a run a day: the rest waits for its next slot, never the next tick.
      return { ...done.counts, more: 0 };
    },
    "direct-sweep": async ({ trial }) => ran(await directRun(trial, db, config, files(), opts, out)),
  };
  const r = await runTick({ db, drafts: NO_FILES, pub: NO_FILES, config, now }, runners, { maxJobs: Number.MAX_SAFE_INTEGER, budget: null, leaseMs: LEASE_HOSTING_MS, log: out, error: out });
  if (!r.started) {
    out(TICK_SAID.notStarted);
    return 0;
  }
  const failed = r.ran.filter((x) => x.outcome === "failed").length;
  out(r.ran.length === 0 ? TICK_SAID.nothing : TICK_SAID.ran(r.ran.length, failed));
  return failed > 0 || trimRefused ? 1 : 0;
}

/** What audit-hold says: fixed lines, and functions for the lines with a workspace id and a time. */
export const HOLD_SAID = {
  on: (id: string, since: number) => `Audit hold on for ${id} since ${new Date(since).toISOString()}: the audit trim deletes none of its rows until the hold is taken off.`,
  already: (id: string, since: number) => `${id} is already on hold, since ${new Date(since).toISOString()}. Nothing was changed.`,
  off: (id: string) => `Audit hold taken off ${id}: the next audit trim deletes its rows that are due.`,
  notHeld: (id: string) => `${id} is not on hold. Nothing was changed.`,
  unknown: "No workspace and no audit row has that id, or its rows were already trimmed. Nothing was changed.",
  none: "No workspace is on hold.",
  row: (h: { workspaceId: string; heldSince: number; exists: boolean; rows: number }) =>
    `${h.workspaceId}  held since ${new Date(h.heldSince).toISOString()}  ${h.exists ? "workspace exists" : "workspace deleted"}  ${h.rows === 1 ? "1 audit row" : `${h.rows} audit rows`}`,
} as const;

/**
 * audit-trim, audit-hold and audit-hold list (src/audit-trim.ts). The trim deletes only with
 * AUDIT_TRIM=on in the settings and no --dry-run; otherwise it counts. Its exit code is 1 only for
 * an AUDIT_KEEP_DAYS it cannot use. Every line holds counts, times or the workspace id typed.
 */
async function auditCommand(
  parsed: { kind: "audit-trim"; dryRun: boolean; allowLarge: boolean; force: boolean } | { kind: "audit-future" } | { kind: "audit-hold"; workspaceId: string; on: boolean } | { kind: "audit-hold-list" },
  deps: Deps,
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  opts: AdminOptions,
): Promise<number> {
  if (parsed.kind === "audit-trim") {
    return recorded(deps.db as NodeDb, "audit-trim", howOf(parsed), out, () => auditRun(parsed.dryRun, parsed.allowLarge, deps, env, out, opts));
  }
  if (parsed.kind === "audit-future") {
    // Reads only, whatever the settings say: the rows that make the trim refuse, by count and times.
    for (const line of futureAuditLines(await futureAuditRows(deps))) out(line);
    return 0;
  }
  if (parsed.kind === "audit-hold-list") {
    const holds = await listAuditHolds(deps);
    if (holds.length === 0) out(HOLD_SAID.none);
    for (const h of holds) out(HOLD_SAID.row(h));
    return 0;
  }
  const r = await setAuditHold(deps, parsed.workspaceId, parsed.on);
  if (!r.ok) {
    out(HOLD_SAID.unknown);
    return 1;
  }
  if (parsed.on) {
    out(r.changed ? HOLD_SAID.on(parsed.workspaceId, r.heldSince!) : HOLD_SAID.already(parsed.workspaceId, r.heldSince!));
    out(HOLD_NOT_HELD);
  }
  else out(r.changed ? HOLD_SAID.off(parsed.workspaceId) : HOLD_SAID.notHeld(parsed.workspaceId));
  return 0;
}

/**
 * The trim of audit-trim and of the tick: it deletes only with AUDIT_TRIM=on and no dry run, otherwise
 * it counts. Code 1 only for an AUDIT_KEEP_DAYS it cannot use, a refusal, or settings it cannot tell.
 */
async function auditRun(dryRun: boolean, allowLarge: boolean, deps: Deps, env: NodeJS.ProcessEnv, out: (line: string) => void, opts: AdminOptions): Promise<RunDone> {
  {
    const parsed = { dryRun, allowLarge };
    // Run as its own file, the two settings are process 1's (the app's), never this command's own.
    // When process 1 cannot be read, what the app uses is not known: the audit record is not read
    // and nothing is deleted (only the migrations were checked), and the line says so rather than
    // calling the trim off.
    const given = opts.auditTrim;
    if (given?.source === "process-one-unknown") {
      out(TRIM_SOURCE.unknown);
      return NOT_RUN;
    }
    const trim = given === undefined ? env[AUDIT_TRIM_SETTING] : given.trim;
    const keep = given === undefined ? env[AUDIT_KEEP_SETTING] : given.keep;
    const adminKeep = given === undefined ? env[AUDIT_ADMIN_KEEP_SETTING] : given.adminKeep;
    const remove = auditTrimSwitchedOn(trim) && !parsed.dryRun;
    if (remove) out(given === undefined ? TRIM_SOURCE.settings : TRIM_SOURCE.processOne);
    const summary = await auditTrim(deps, {
      keepDays: keepDaysSetting(keep),
      adminKeepDays: adminKeepDaysSetting(adminKeep),
      remove,
      ...(remove ? {} : { why: parsed.dryRun ? ("dry_run" as const) : ("off" as const) }),
      maxBatches: NODE_MAX_BATCHES,
      target: "node",
      ...(parsed.allowLarge ? { allowLarge: true as const } : {}),
    });
    for (const line of auditTrimLines(summary)) out(line);
    // A refusal (a safety limit, or an AUDIT_KEEP_DAYS it cannot use) exits 1 as before; its record is a run that said why: ok, with its count.
    return summary.mode === "refused" || summary.why === "refused" ? { code: 1, counts: auditTrimCounts(summary), outcome: "ok" } : { code: 0, counts: auditTrimCounts(summary) };
  }
}

/**
 * monitor (src/monitor.ts): with the site's own data folder, its file store, its mail (sent
 * directly, as the sweeps send, and recorded with `failures: false`, src/mail-record.ts: a failure
 * never counts against the site's mail, a success proves mail works only as that file says) and the operator's address from OPERATOR_MAIL_TO, one run of the monitor. Prints the run's lines: one per check, and counts of
 * mails; never the address. Code 0 when the run was made (whatever the checks found), and its counts.
 * `interval`: hourly from its own cron line; learned from its own runs from the tick, whose schedule
 * the Admin page sets (Plan 7c).
 */
async function monitorRun(db: NodeDb, config: Config, env: NodeJS.ProcessEnv, out: (line: string) => void, opts: AdminOptions, interval: "hourly" | "learned"): Promise<RunDone> {
  const root = resolve(env.DATA_DIR as string);
  const fileSettings = fileSettingsOrSay(env, out);
  if (fileSettings === null) return NOT_RUN;
  const files = siteFileStores(fileSettings, root, opts.r2);
  const now = opts.now ?? (() => Date.now());
  const mail = mailFromEnv(env, config, opts.makeMailer ?? smtpMailer);
  const operator = operatorMailFromEnv(env);
  if (operator.problem !== null) out(operator.problem);
  // With the files on R2 the clean-up of upload addresses runs (storage-sweep), so with DIRECT_UPLOADS=on the monitor expects it.
  const directObjects = siteDirect(fileSettings, opts.r2);
  const deps: Deps = {
    db,
    drafts: files.drafts,
    pub: files.pub,
    config,
    now,
    ...(directObjects === undefined ? {} : { directObjects }),
    // On a site with billing, Stripe: the run settles the move down's stale claims (Plan 14, sandbox fixes rework 5).
    ...(config.billing === null || config.billing === undefined ? {} : { stripe: (opts.makeStripe ?? ((key: string) => stripeOverFetch(key)))(config.billing.apiKey) }),
    // The monitor's own mails count as proof that mail works when the mail server takes them, and
    // never as a failure of the site's mail (src/mail-record.ts).
    ...(mail.mode === "smtp" ? { mail: recordingMailer(mail.mailer, db, now, { failures: false }) } : {}),
  };
  let summary;
  try {
    summary = await runMonitor(deps, { operatorTo: operator.to, store: fileSettings.mode, interval, billingRemoval: removalSwitchedOn(env[REMOVAL_SETTING]), unrecordedGate: () => unrecordedGate(root, now()), busyRuns: busyRuns(root) });
  } catch (err) {
    // A database that refuses writes: the run sent what it could (once, unrecorded) and ends with exit code 1.
    out(isBusy(err) ? SAID.busy : SAID.failed);
    return NOT_RUN;
  }
  for (const line of monitorLines(summary)) out(line);
  return { code: 0, counts: monitorCounts(summary) };
}

/** The file beside the database that counts the monitor's runs in a row that found the database busy: a count and a time. */
export const BUSY_MARK = "monitor-busy-runs.txt";
/** Busy runs in a row, or a time since the first of them, from which a busy database alarms. */
export const BUSY_RUNS_ALARM = 3;
export const BUSY_FOR_ALARM_MS = 2 * 3_600_000;

/**
 * The count of the monitor's runs in a row that found the database busy, in the data folder (the
 * database cannot hold it). One busy run is silent; from the third in a row, or once they have gone
 * on for BUSY_FOR_ALARM_MS, the run alarms. A mark that cannot be read starts the count again; one
 * that cannot be written cannot count, so that run alarms rather than stay silent for good.
 */
export function busyRuns(root: string): { busy(now: number): Promise<boolean>; reset(): Promise<void> } {
  const mark = join(root, BUSY_MARK);
  return {
    async busy(now) {
      let n = 0;
      let first = now;
      try {
        const [a, b] = readFileSync(mark, "utf8").trim().split(" ").map(Number);
        if (Number.isSafeInteger(a) && a > 0 && Number.isFinite(b) && b <= now) {
          n = a;
          first = b;
        }
      } catch {
        // No mark: the first busy run.
      }
      n += 1;
      try {
        writeFileSync(mark, `${n} ${first}\n`, { mode: 0o600 });
      } catch {
        return true;
      }
      return n >= BUSY_RUNS_ALARM || now - first >= BUSY_FOR_ALARM_MS;
    },
    async reset() {
      if (existsSync(mark)) rmSync(mark, { force: true });
    },
  };
}

/** The file beside the database that bounds the monitor's unrecorded failure mail to one an hour. It holds a time only. */
export const UNRECORDED_MARK = "monitor-unrecorded-mail.txt";

/**
 * Whether the monitor's own failure mail may go out unrecorded now (src/monitor.ts): not when the
 * mark in the data folder says one went out less than an hour ago; else the mark is written and it
 * may. A mark that cannot be read counts as none; one that cannot be written does not stop the mail.
 */
export async function unrecordedGate(root: string, now: number): Promise<boolean> {
  const mark = join(root, UNRECORDED_MARK);
  try {
    const last = Number(readFileSync(mark, "utf8").trim());
    if (Number.isFinite(last) && now - last < 3_600_000 && now >= last) return false;
  } catch {
    // No mark yet.
  }
  try {
    writeFileSync(mark, `${now}\n`, { mode: 0o600 });
  } catch {
    // The mail still goes, once for this run.
  }
  return true;
}

/**
 * The file settings for a command that touches files, or null after printing their one fixed
 * line. The admin command reads its config with `forCommands`, which does not stop on them, so
 * a bad R2 set never closes the recovery commands; each command that touches a file asks here.
 */
function fileSettingsOrSay(env: NodeJS.ProcessEnv, out: (line: string) => void): FileStoreSettings | null {
  try {
    return fileStoreFromEnv(env);
  } catch (err) {
    out(err instanceof Error ? err.message : SAID.failed);
    return null;
  }
}

/** What the two file commands say: fixed lines, and functions for the lines with counts. Never a value of a setting. */
export const FILES_SAID = {
  notSetUp: (what: string) => `R2 is not set up: write the five R2 settings in the settings file first. Nothing was ${what}.`,
  checking: (mode: "disk" | "r2") =>
    mode === "r2" ? "The files are kept on R2 now (FILE_STORE=r2). Checking the two R2 buckets with the key in the settings file." : "The files are kept on disk now. Checking the two R2 buckets with the key in the settings file.",
  markWritten: (b: string) => `${b} bucket: marked as the ${b} bucket (r2-check/role.txt).`,
  markOk: (b: string) => `${b} bucket: its marker says ${b}, as it should.`,
  markWrong: (b: "private" | "public") =>
    b === "private" ? "the private bucket is marked as the public one: R2_PRIVATE_BUCKET and R2_PUBLIC_BUCKET are swapped." : "the public bucket is marked as the private one: R2_PRIVATE_BUCKET and R2_PUBLIC_BUCKET are swapped.",
  markUnknown: (b: string) => `${b} bucket: its marker r2-check/role.txt holds something r2-check never writes. Nothing was changed; look at that bucket before going on.`,
  otherKind: (b: "private" | "public") =>
    b === "private"
      ? "private bucket: it holds public pictures (p/), so it may be the public bucket: check that R2_PRIVATE_BUCKET and R2_PUBLIC_BUCKET are not swapped. No marker was written."
      : "public bucket: it holds files that are not public pictures, so it may be the private bucket: check that R2_PRIVATE_BUCKET and R2_PUBLIC_BUCKET are not swapped. No marker was written.",
  markUnreadable: (b: string, reason: string) => `${b} bucket: its marker could not be read: ${reason}.`,
  probeOk: (bucket: string) => `${bucket} bucket: a probe file was written, read back the same and deleted.`,
  probeFailed: (bucket: string, step: string, reason: string) => `${bucket} bucket: failed to ${step}: ${reason}.`,
  checkPassed: "R2 check passed: both buckets are marked with their roles and can be written, read and deleted with this key.",
  checkFailed: "R2 check failed: put the settings or the token right before setting FILE_STORE=r2.",
  servedSide: (mode: "disk" | "r2") =>
    `files-copy does not write to the files the site serves from now: FILE_STORE says ${mode === "r2" ? "r2, so the two buckets" : "disk, so the data folder"}. Copy to the other side first, and change FILE_STORE only after the copy. Nothing was copied.`,
  notStopped:
    "files-copy runs only while the app is stopped: a copy while files are being written can leave a deleted file, or a picture of a tour just made restricted, behind at the destination. Stop the app, then run it again with --app-is-stopped. Nothing was copied.",
  markerProblem: (m: Exclude<MarkerCheck, { ok: true }>) => {
    if (m.problem === "unreadable") return `The role markers of the two buckets could not be read: ${m.reason}. Nothing was copied.`;
    if (m.problem === "missing") return `files-copy needs both buckets marked first: the ${m.role} bucket has no role marker. Run r2-check first. Nothing was copied.`;
    if (m.problem === "wrong") return `${FILES_SAID.markWrong(m.role)} Nothing was copied.`;
    return `${m.role} bucket: its marker r2-check/role.txt holds something r2-check never writes. Nothing was copied.`;
  },
  toR2: "Copying the files from the data folder to R2: the private files to the private bucket, the public files to the public bucket.",
  toDisk: "Copying the files from R2 to the data folder: the private bucket to the private files, the public bucket to the public files.",
  dryRun: "Dry run: nothing is written or removed. ",
  emptySource: (name: string, n: number) => `files-copy --remove-extra stops: the ${name} files at the source are empty while the destination holds ${n}. Nothing was copied or removed.`,
  missingFolder: (folder: string) => `files-copy --remove-extra stops: the data folder has no ${folder} folder, so DATA_DIR may name the wrong folder. Nothing was copied or removed.`,
  noFolder: (folder: string) => `the data folder has no ${folder} folder: there is nothing to copy from it.`,
  counts: (name: string, c: MirrorCounts, bad: number, dryRun: boolean, removeExtra: boolean) => {
    const extra = dryRun ? (removeExtra ? "to be removed" : "to be left in place") : removeExtra ? "removed" : "left in place";
    return `${name} files: ${c.copied} ${dryRun ? "to copy" : "copied"}, ${c.replaced} ${dryRun ? "to replace" : "replaced"}, ${c.already} already there, ${c.failed} failed, ${bad} that can never be copied; extra at the destination: ${c.extra}, ${extra}.`;
  },
  extraTotal: (n: number) => `Extra files at the destination, both pairs together: ${n}. To remove them, run the same command again without --dry-run, with --remove-extra --expect-extra ${n}.`,
  expectMissing: (n: number) => `files-copy --remove-extra needs --expect-extra <n>, the number of extra files a run with --dry-run --remove-extra shows. This run finds ${n}. Nothing was copied or removed.`,
  expectWrong: (said: number, n: number) => `files-copy --remove-extra stops: --expect-extra says ${said}, but this run finds ${n} extra files at the destination. Nothing was copied or removed.`,
  missingFolders: (folders: string[]) => `Not done: the data folder has no ${folders.join(" and no ")} folder, so DATA_DIR may name the wrong folder. Check DATA_DIR in the settings file, then run the command again.`,
  publicExtra: (n: number) =>
    `Not done: the public bucket holds ${n === 1 ? "1 file" : `${n} files`} that the data folder does not hold, such as pictures of tours made restricted or deleted since an earlier copy. See them with --dry-run --remove-extra, then remove them with --remove-extra --expect-extra, before FILE_STORE is set to r2.`,
  cannotCopy: (name: string, what: string) => `${name} files: can never be copied: ${what}.`,
  prefixes: (name: string, list: string) => `${name} files at the destination, by key prefix: ${list}.`,
  notListed: (name: string, reason: string) => `${name} files: not copied, the files could not be listed: ${reason}.`,
  dryDone: "Dry run: nothing was changed.",
  sweepMarkers: (m: Exclude<MarkerCheck, { ok: true }>) => {
    const why =
      m.problem === "unreadable"
        ? `the role markers of the two R2 buckets could not be read (${m.reason})`
        : m.problem === "missing"
          ? `the ${m.role} bucket has no role marker; run r2-check`
          : m.problem === "wrong"
            ? FILES_SAID.markWrong(m.role).replace(/\.$/, "")
            : `the ${m.role} bucket's role marker holds something r2-check never writes`;
    return `billing-sweep did not run: ${why}. Nothing was removed and no mail was sent.`;
  },
  done: "Done: every file of the source is at the destination, checked by size and SHA-256.",
  someFailed: (n: number) => `Not done: ${n === 1 ? "1 file" : `${n} files`} failed. Run the command again, and do not change FILE_STORE until it ends with 0 failed.`,
  someBad: (n: number) =>
    `Not done: ${n === 1 ? "1 file" : `${n} files`} can never be copied (named above): a damaged object file in the data folder, or a key the app never writes in a bucket. Restore each from a backup or remove it by hand, then run the command again.`,
  unlisted: (names: string[]) => `Not done: the ${names.join(" and the ")} files could not be listed. Put that right and run the command again; do not change FILE_STORE until it ends with 0 failed.`,
} as const;

/** r2-check's marker step for one bucket: true when the bucket is marked with its own role (now or before). */
async function markBucket(role: "private" | "public", store: ListableStore, out: (line: string) => void): Promise<boolean> {
  let found: Awaited<ReturnType<typeof readMarker>>;
  try {
    found = await readMarker(store);
  } catch (err) {
    out(FILES_SAID.markUnreadable(role, reasonWords(err)));
    return false;
  }
  if (found === role) {
    out(FILES_SAID.markOk(role));
    return true;
  }
  if (found === "unknown") {
    out(FILES_SAID.markUnknown(role));
    return false;
  }
  if (found !== "absent") {
    out(FILES_SAID.markWrong(role));
    return false;
  }
  // Not marked yet: only a bucket that holds nothing of the other kind is marked.
  try {
    if (holdsOtherKind(role, await store.keys())) {
      out(FILES_SAID.otherKind(role));
      return false;
    }
    await writeMarker(store, role);
  } catch (err) {
    out(FILES_SAID.probeFailed(role, "write the marker", reasonWords(err)));
    return false;
  }
  out(FILES_SAID.markWritten(role));
  return true;
}

/**
 * r2-check and files-copy (0.1.71, src/node/file-tools.ts). Both need the five R2 settings,
 * whatever FILE_STORE says, and neither opens the database. files-copy pairs the private
 * store with the private one and the public with the public, and nothing else: the two are
 * never copied into each other.
 */
async function filesCommand(parsed: { kind: "r2-check" } | FilesCopy, env: NodeJS.ProcessEnv, out: (line: string) => void, opts: AdminOptions): Promise<number> {
  const settings = fileSettingsOrSay(env, out);
  if (settings === null) return 1;
  // R2 settings that cannot be used yet, while the files are on disk: the site runs, these two refuse.
  if (settings.r2Problem !== undefined) {
    out(settings.r2Problem);
    return 1;
  }
  if (settings.r2 === null) {
    out(FILES_SAID.notSetUp(parsed.kind === "r2-check" ? "checked" : "copied"));
    return 1;
  }
  if (parsed.kind === "r2-check") {
    out(FILES_SAID.checking(settings.mode));
    const buckets = makeFileStores("r2", settings, "", opts.r2);
    let ok = true;
    for (const [name, store] of [["private", buckets.drafts], ["public", buckets.pub]] as const) {
      if (!(await markBucket(name, store, out))) {
        ok = false;
        continue;
      }
      const r = await r2Probe(store);
      if (r.ok) {
        out(FILES_SAID.probeOk(name));
      } else {
        ok = false;
        out(FILES_SAID.probeFailed(name, r.step, r.reason));
      }
    }
    out(ok ? FILES_SAID.checkPassed : FILES_SAID.checkFailed);
    // It wrote and deleted probe files (and marked the buckets the first time): recorded with its verdict.
    await recordServerRow(env, null, { event: "buckets_checked", detail: { by: "cli", passed: ok ? 1 : 0 } }, out);
    return ok ? 0 : 1;
  }
  // Never into the files the site serves from: the changeover copies to R2 while FILE_STORE is
  // disk, and the way back copies to disk while it is still r2.
  if (parsed.to === settings.mode) {
    out(FILES_SAID.servedSide(settings.mode));
    return 1;
  }
  if (!parsed.stopped && !parsed.dryRun) {
    out(FILES_SAID.notStopped);
    return 1;
  }
  const root = resolve(env.DATA_DIR as string);
  const disk = makeFileStores("disk", settings, root);
  const r2 = makeFileStores("r2", settings, root, opts.r2);
  // Both buckets must carry their own role before anything is read or written in either direction.
  const marks = await checkMarkers(r2);
  if (!marks.ok) {
    out(FILES_SAID.markerProblem(marks));
    return 1;
  }
  const [src, dst] = parsed.from === "disk" ? [disk, r2] : [r2, disk];
  const pairs = [
    { name: "private", folder: "drafts", from: src.drafts, to: dst.drafts },
    { name: "public", folder: "public", from: src.pub, to: dst.pub },
  ] as const;
  // Everything is listed before anything changes, so a refusal changes nothing.
  const listed: { source: Listing; dest: Listing }[] = [];
  const unlisted: string[] = [];
  for (const pair of pairs) {
    try {
      listed.push({ source: await listFor(pair.from, pair.folder, pair.name), dest: await listFor(pair.to, pair.folder, pair.name) });
    } catch (err) {
      listed.push({ source: { keys: [], bad: [], missing: false, all: [] }, dest: { keys: [], bad: [], missing: false, all: [] } });
      unlisted.push(pair.name);
      out(FILES_SAID.notListed(pair.name, reasonWords(err)));
    }
  }
  if (unlisted.length > 0) {
    out(FILES_SAID.unlisted(unlisted));
    return 1;
  }
  if (parsed.removeExtra) {
    for (const [i, pair] of pairs.entries()) {
      const { source, dest } = listed[i];
      if (parsed.from === "disk" && source.missing) {
        out(FILES_SAID.missingFolder(pair.folder));
        return 1;
      }
      if (source.keys.length === 0 && source.bad.length === 0 && dest.keys.length > 0) {
        out(FILES_SAID.emptySource(pair.name, dest.keys.length));
        return 1;
      }
    }
  }
  const extras = listed.map(({ source, dest }) => {
    const held = new Set(source.keys);
    return dest.keys.filter((k) => !held.has(k)).length;
  });
  const totalExtra = extras[0] + extras[1];
  if (parsed.removeExtra && !parsed.dryRun) {
    if (parsed.expectExtra === null) {
      out(FILES_SAID.expectMissing(totalExtra));
      return 1;
    }
    if (parsed.expectExtra !== totalExtra) {
      out(FILES_SAID.expectWrong(parsed.expectExtra, totalExtra));
      return 1;
    }
  }
  out((parsed.dryRun ? FILES_SAID.dryRun : "") + (parsed.to === "r2" ? FILES_SAID.toR2 : FILES_SAID.toDisk));
  // The started row before the first file is copied or removed (0.1.119): a copy cut short leaves proof it began. Its
  // failure is kept and said once at the end, with the result row's (0.1.119 rework): never two lines for one copy.
  let unrecorded: string | null = null;
  if (!parsed.dryRun) await recordServerRow(env, null, { event: "action_started", detail: { action: "files_copy", by: "cli", from: parsed.from, to: parsed.to, remove_extra: parsed.removeExtra ? 1 : 0 } }, (line) => void (unrecorded ??= line));
  let failed = 0;
  let bad = 0;
  const totals = { copied: 0, replaced: 0, removed: 0 };
  for (const [i, pair] of pairs.entries()) {
    const { source, dest } = listed[i];
    if (parsed.from === "disk" && source.missing) out(FILES_SAID.noFolder(pair.folder));
    const c = await mirror(pair.from, pair.to, source, dest, { dryRun: parsed.dryRun, removeExtra: parsed.removeExtra });
    const never = [...source.bad, ...dest.bad];
    failed += c.failed;
    bad += never.length;
    totals.copied += c.copied;
    totals.replaced += c.replaced;
    totals.removed += c.removed;
    out(FILES_SAID.counts(pair.name, c, never.length, parsed.dryRun, parsed.removeExtra));
    for (const what of never) out(FILES_SAID.cannotCopy(pair.name, what));
    // What the destination holds now (or would), by key prefix, so a public bucket holding
    // anything but public pictures shows without listing it by hand.
    let after: string[];
    if (parsed.dryRun) {
      const held = new Set(source.keys);
      const valid = new Set(dest.keys);
      after = [...source.keys, ...dest.all.filter((k) => !held.has(k) && !(parsed.removeExtra && valid.has(k)))];
    } else {
      try {
        after = (await listFor(pair.to, pair.folder, pair.name)).all;
      } catch {
        after = [];
      }
    }
    out(FILES_SAID.prefixes(pair.name, byPrefix(after)));
  }
  if (parsed.dryRun) out(FILES_SAID.extraTotal(totalExtra));
  // A copy that wrote (and with --remove-extra deleted) files: recorded with its counts and whether it removed.
  if (!parsed.dryRun) {
    let resultUnrecorded: string | null = null;
    await recordServerRow(env, null, { event: "files_copied", detail: { by: "cli", from: parsed.from, to: parsed.to, copied: totals.copied + totals.replaced, removed: totals.removed, failed, remove_extra: parsed.removeExtra ? 1 : 0 } }, (line) => void (resultUnrecorded ??= line));
    // Said once, where the result row's line has always been, before the verdict. The result row written and only the
    // started row not: the copy is recorded, so its own line says just that the started row is missing (0.1.119 review).
    const said = resultUnrecorded ?? (unrecorded !== null ? FILES_COPY_STARTED_NOT_RECORDED : null);
    if (said !== null) out(said);
  }
  // A missing folder on the disk side is never a finished copy: DATA_DIR may name the wrong folder.
  const missingFolders = parsed.from === "disk" ? pairs.filter((_, i) => listed[i].source.missing).map((p) => p.folder) : [];
  // Toward R2, a public picture the data folder no longer holds must not stay in the public bucket.
  const publicLeft = parsed.to === "r2" && !parsed.removeExtra ? extras[1] : 0;
  if (failed > 0) out(FILES_SAID.someFailed(failed));
  if (bad > 0) out(FILES_SAID.someBad(bad));
  if (missingFolders.length > 0) out(FILES_SAID.missingFolders(missingFolders));
  if (publicLeft > 0) out(FILES_SAID.publicExtra(publicLeft));
  if (failed > 0 || bad > 0 || missingFolders.length > 0 || publicLeft > 0) return 1;
  out(parsed.dryRun ? FILES_SAID.dryDone : FILES_SAID.done);
  return 0;
}

/**
 * The three terms commands, on a database that has the terms tables. publish reads the file
 * before anything else and writes one version in one statement (src/terms.ts); list and show
 * only read. Each prints only its own fixed lines and the version's number, id, time, label and,
 * for show, its text, made safe for the terminal.
 */
const DAY_MS = 86_400_000;
const GRANTED_MIGRATION = "0050_granted_plan.sql";

/**
 * plan: gives a workspace a plan for free, changes its end, or takes it back, as the Admin page does
 * (setGrant, src/admin-edit.ts), recorded under the operator's fixed id with by "cli"; plan list:
 * the workspaces with a free plan that lasts, ids, plans and end dates only, never an address.
 * On a site without billing it changes nothing and says every workspace has everything already.
 */
async function planCommand(parsed: { kind: "plan"; workspaceId: string; plan: "essentials" | "personal" | "none"; until: string | null } | { kind: "plan-list" }, deps: Deps, out: (line: string) => void, opts: AdminOptions): Promise<number> {
  if (!billingConfigured(deps.config)) {
    out(PLAN_SAID.noBilling);
    return 0;
  }
  if ((await deps.db.first("SELECT 1 AS x FROM _migrations WHERE name = ?", [GRANTED_MIGRATION])) === null) {
    out(SAID.older);
    return 1;
  }
  const now = (opts.now ?? Date.now)();
  const at = { ...deps, now: () => now };
  if (parsed.kind === "plan-list") {
    let rows: { id: string; plan: string; until: number | null }[];
    try {
      rows = await deps.db.all<{ id: string; plan: string; until: number | null }>(
        "SELECT id, granted_plan AS plan, granted_until AS until FROM workspace WHERE granted_plan IS NOT NULL AND (granted_until IS NULL OR granted_until > ?) ORDER BY id LIMIT 10000",
        [now],
      );
    } catch (err) {
      if (!isBeforeGrantedPlan(err)) throw err;
      out(SAID.older);
      return 1;
    }
    if (rows.length === 0) out(PLAN_SAID.none);
    for (const r of rows) out(PLAN_SAID.row(r.id, r.plan, r.until));
    return 0;
  }
  let until: number | null = null;
  if (parsed.until !== null) {
    until = grantEndOf(parsed.until, now);
    if (until === null) {
      out(PLAN_SAID.badDay);
      return 1;
    }
  }
  const done = await setGrant(at, parsed.workspaceId, { plan: parsed.plan === "none" ? null : parsed.plan, until }, { id: OPERATOR_ACTOR, username: null, cli: true });
  if (!done.ok) {
    out(done.refusal === "removal_in_progress" ? PLAN_SAID.removal : done.refusal === "payment_pending" ? PLAN_SAID.payment : done.refusal === "has_everything" ? PLAN_SAID.hasEverything : done.refusal === "no_billing" ? PLAN_SAID.noBilling : PLAN_SAID.notFound);
    return 1;
  }
  if (!done.changed) {
    out(PLAN_SAID.noChange);
    return 0;
  }
  out(parsed.plan === "none" ? PLAN_SAID.takenBack(parsed.workspaceId) : PLAN_SAID.given(parsed.workspaceId, grantedPlanNameOf(parsed.plan), until));
  return 0;
}

/**
 * plan-change show|clear (Plan 14, rework round 4 F2): show prints the record; clear removes it, after reading the
 * change's subscription at Stripe (one call) when it may still hold the change, refusing while it holds a pending update
 * or a confirmation is being sent; one plan_change_cleared row under the operator's fixed id, by "cli", with the state.
 */
export async function planChangeCommand(parsed: { kind: "plan-change"; action: "show" | "clear"; workspaceId: string; paidHandled?: boolean }, deps: Deps, out: (line: string) => void, opts: AdminOptions): Promise<number> {
  // --paid-handled with nothing that could have been paid (no billing, no record): the usage (round 5 R6).
  const needless = () => {
    for (const line of usage(usageName(process.env))) out(line);
    return 2;
  };
  if (!billingConfigured(deps.config)) {
    if (parsed.paidHandled === true) return needless();
    out(PLAN_SAID.noBilling);
    return 0;
  }
  const read = await readChange(deps, parsed.workspaceId);
  if (read === "before") {
    out(SAID.older);
    return 1;
  }
  // Plan 14 step 3: a move to Personal scheduled at Stripe.
  const down = downOf(read.text);
  if (down !== null) return downChangeCommand(parsed, deps, out, opts, read.text!, down);
  const rec = recordOf(read.text);
  if (rec === null) {
    if (parsed.paidHandled === true) return needless();
    out(PLAN_CHANGE_SAID.none);
    return 0;
  }
  if (parsed.action === "show") {
    for (const line of PLAN_CHANGE_SAID.show(parsed.workspaceId, rec)) out(line);
    return 0;
  }
  const now = (opts.now ?? Date.now)();
  let paidSeen = false;
  // Money taken without the change: cleared only with --paid-handled, after it was refunded or credited (rework 4 item 7).
  // An overcharge over the cap is money too: the same (round 5 R6).
  if (rec.state === "paid_unapplied" || rec.overDue !== undefined) {
    if (parsed.paidHandled !== true) {
      out(PLAN_CHANGE_SAID.paidTaken);
      return 1;
    }
    paidSeen = true;
  }
  if (claimBusy(rec, now)) {
    out(PLAN_CHANGE_SAID.busy);
    return 1;
  }
  // A credit still owed is lost with the record (merge gate B2): refused.
  if (rec.state === "changed" && rec.creditDue !== undefined) {
    out(PLAN_CHANGE_SAID.creditOwed);
    return 1;
  }
  // A state in which Stripe may still hold the change: its subscription read first, and the change's own invoice, which
  // must be void, paid or gone (merge gate B2). A subscription Stripe no longer has holds no pending update.
  if (rec.state === "confirming" || rec.state === "unknown" || rec.state === "bank" || rec.state === "processing" || rec.state === "void_due") {
    const billing = deps.config.billing!;
    const stripe = (opts.makeStripe ?? ((key: string) => stripeOverFetch(key)))(billing.apiKey);
    let a;
    try {
      a = await stripe.call("GET", `/v1/subscriptions/${rec.sub}`);
    } catch {
      out(PLAN_CHANGE_SAID.noStripe);
      return 1;
    }
    if (a.status !== 404) {
      if (a.status !== 200 || a.body === null || typeof a.body !== "object") {
        out(PLAN_CHANGE_SAID.noStripe);
        return 1;
      }
      const pending = (a.body as Record<string, unknown>).pending_update;
      if (pending !== null && pending !== undefined) {
        out(PLAN_CHANGE_SAID.held);
        return 1;
      }
    }
    // No invoice known (a lost answer, a refused card's void not confirmed): any open, or PAID, change invoice in its
    // window refuses (rework 10: a paid one is money taken that a person must see); every page of Stripe's list is read.
    if (rec.invoice === undefined && (rec.state === "unknown" || rec.state === "void_due" || rec.state === "confirming")) {
      const { from, to } = windowOf(rec);
      let after: string | null = null;
      for (let page = 0; ; page++) {
        if (page === 20) {
          out(PLAN_CHANGE_SAID.noStripe);
          return 1;
        }
        let l;
        try {
          const form: [string, string][] = [["customer", rec.customer], ["subscription", rec.sub], ["created[gte]", String(from)], ["created[lte]", String(to)], ["limit", "100"]];
          if (after !== null) form.push(["starting_after", after]);
          l = await stripe.call("GET", "/v1/invoices", form);
        } catch {
          out(PLAN_CHANGE_SAID.noStripe);
          return 1;
        }
        const body = l.status === 200 && l.body !== null && typeof l.body === "object" ? (l.body as Record<string, unknown>) : null;
        const data = body === null ? null : body.data;
        if (!Array.isArray(data)) {
          out(PLAN_CHANGE_SAID.noStripe);
          return 1;
        }
        // A subscription update that is no part of this change (the day of a move down: sandbox fixes 2) never refuses.
        const change = (i: unknown) => i !== null && typeof i === "object" && (i as Record<string, unknown>).billing_reason === "subscription_update" && !notThisChange(i as Record<string, unknown>, rec);
        // Paid from the card or from the customer's credit (rework 2 R1): money taken, its own refusal unless handled (S6).
        const paidFor = (i: unknown) => (i as Record<string, unknown>).status === "paid" && takenBy(i as Record<string, unknown>) !== null;
        if (data.some((i) => change(i) && ((i as Record<string, unknown>).status === "open" || (i as Record<string, unknown>).status === "draft"))) {
          out(PLAN_CHANGE_SAID.invoiceOpen);
          return 1;
        }
        if (data.some((i) => change(i) && paidFor(i))) {
          if (parsed.paidHandled !== true) {
            out(PLAN_CHANGE_SAID.paidTaken);
            return 1;
          }
          paidSeen = true;
        }
        const last = data.at(-1) as Record<string, unknown> | undefined;
        if (body!.has_more !== true || last === undefined || typeof last.id !== "string") break;
        after = last.id;
      }
    }
    if (rec.invoice !== undefined) {
      let g;
      try {
        g = await stripe.call("GET", `/v1/invoices/${rec.invoice}`);
      } catch {
        out(PLAN_CHANGE_SAID.noStripe);
        return 1;
      }
      const status = g.status === 200 && g.body !== null && typeof g.body === "object" ? (g.body as Record<string, unknown>).status : null;
      if (g.status !== 404 && status !== "void" && status !== "paid") {
        out(g.status === 200 ? PLAN_CHANGE_SAID.invoiceOpen : PLAN_CHANGE_SAID.noStripe);
        return 1;
      }
      // The change's own invoice paid (from the card or from credit): the same refusal as the list's (rework 3 item 5).
      if (status === "paid" && takenBy(g.body as Record<string, unknown>) !== null) {
        if (parsed.paidHandled !== true) {
          out(PLAN_CHANGE_SAID.paidTaken);
          return 1;
        }
        paidSeen = true;
      }
    }
  }
  // --paid-handled where no payment is involved: refused with the usage, never taken silently (rework 4 item 7).
  if (parsed.paidHandled === true && !paidSeen) {
    for (const line of usage(usageName(process.env))) out(line);
    return 2;
  }
  const at = { ...deps, now: () => now };
  try {
    await deps.db.batch([
      { sql: "UPDATE workspace SET plan_change = NULL WHERE id = ? AND plan_change IS ?", params: [parsed.workspaceId, read.text] },
      auditStatement(at, { event: "plan_change_cleared", userId: OPERATOR_ACTOR, workspaceId: parsed.workspaceId, detail: { state: rec.state, by: "cli", ...(paidSeen ? { paid_handled: 1 } : {}) } }, { onlyAfterOneChange: true }),
    ]);
  } catch (err) {
    if (!isNotNullViolation(err)) throw err;
    out(PLAN_CHANGE_SAID.lost);
    return 1;
  }
  out(PLAN_CHANGE_SAID.cleared(parsed.workspaceId, rec.state));
  return 0;
}

/**
 * plan-change show|clear for a move to Personal (Plan 14 step 3): show prints the record; clear removes it, refusing
 * while a confirmation or an undo is being sent, and, for a move that may be scheduled, while Stripe's subscription still
 * names a schedule (one call): clearing then would leave a move the site no longer shows or can undo.
 */
async function downChangeCommand(parsed: { action: "show" | "clear"; workspaceId: string; paidHandled?: boolean }, deps: Deps, out: (line: string) => void, opts: AdminOptions, text: string, rec: DownRecord): Promise<number> {
  if (parsed.action === "show") {
    for (const line of PLAN_CHANGE_SAID.showDown(parsed.workspaceId, rec)) out(line);
    out(PLAN_CHANGE_SAID.downFlags(rec));
    return 0;
  }
  // A move down takes no payment: --paid-handled is refused with the usage (rework 4 item 7).
  if (parsed.paidHandled === true) {
    for (const line of usage(usageName(process.env))) out(line);
    return 2;
  }
  const now = (opts.now ?? Date.now)();
  if (downBusy(rec, now)) {
    out(PLAN_CHANGE_SAID.busy);
    return 1;
  }
  // Open, or done with our schedule still attached (rework 3 item 7): Stripe read first.
  // Any record with the schedule still attached (done, or gone with a schedule edited in Stripe: activation rework 1 item 4).
  if (DOWN_OPEN_STATES.includes(rec.state) || rec.attached === 1) {
    const stripe = (opts.makeStripe ?? ((key: string) => stripeOverFetch(key)))(deps.config.billing!.apiKey);
    let a;
    try {
      a = await stripe.call("GET", `/v1/subscriptions/${rec.sub}`);
    } catch {
      out(PLAN_CHANGE_SAID.noStripe);
      return 1;
    }
    if (a.status !== 404) {
      if (a.status !== 200 || a.body === null || typeof a.body !== "object") {
        out(PLAN_CHANGE_SAID.noStripe);
        return 1;
      }
      const sch = (a.body as Record<string, unknown>).schedule;
      if (sch !== null && sch !== undefined) {
        out(rec.state === "down_done" ? PLAN_CHANGE_SAID.attachedHeld : PLAN_CHANGE_SAID.scheduleHeld);
        return 1;
      }
    }
  }
  const at = { ...deps, now: () => now };
  try {
    await deps.db.batch([
      { sql: "UPDATE workspace SET plan_change = NULL WHERE id = ? AND plan_change IS ?", params: [parsed.workspaceId, text] },
      auditStatement(at, { event: "plan_change_cleared", userId: OPERATOR_ACTOR, workspaceId: parsed.workspaceId, detail: { state: rec.state, by: "cli" } }, { onlyAfterOneChange: true }),
    ]);
  } catch (err) {
    if (!isNotNullViolation(err)) throw err;
    out(PLAN_CHANGE_SAID.lost);
    return 1;
  }
  out(PLAN_CHANGE_SAID.cleared(parsed.workspaceId, rec.state));
  return 0;
}

async function termsCommand(
  parsed: { kind: "terms-publish"; file: string } | { kind: "terms-list" } | { kind: "terms-show"; id: string },
  deps: Deps,
  env: NodeJS.ProcessEnv,
  out: (line: string) => void,
  opts: AdminOptions,
): Promise<number> {
  if (parsed.kind === "terms-publish") {
    const bytes = await readTermsFile(parsed.file, env, opts);
    if (bytes === null) {
      out(TERMS_SAID.notRead);
      return 1;
    }
    const read = await parseTerms(bytes === "too_large" ? new Uint8Array(TERMS_LIMITS.fileBytes + 1) : bytes);
    if (!read.ok) {
      out(TERMS_SAID.refused(read.reason));
      return 1;
    }
    const made = await publishTerms(deps, read);
    if (!made.ok) {
      out(made.problem === "busy" ? TERMS_SAID.busy : TERMS_SAID.same(made.version));
      return 1;
    }
    out(forTerminal(TERMS_SAID.published(made.seq, made.id, read.terms.version)));
    out(TERMS_SAID.publishedNext);
    return 0;
  }
  if (parsed.kind === "terms-list") {
    const rows = await listTerms(deps);
    if (rows.length === 0) {
      out(TERMS_SAID.none);
      return 0;
    }
    for (const [i, r] of rows.entries()) out(forTerminal(TERMS_SAID.row(r.seq, r.id, r.published_at, r.version, r.agreed, i === rows.length - 1)));
    return 0;
  }
  const found = await showTerms(deps, parsed.id);
  if (found === null) {
    out(TERMS_SAID.notFound);
    return 1;
  }
  out(TERMS_SAID.shown(found.seq, found.answer.published_at, found.sha256));
  out("");
  const lines = found.canonical.split("\n");
  if (lines[lines.length - 1] === "") lines.pop();
  for (const line of lines) out(forTerminal(line));
  return 0;
}

/**
 * Runs the command with the environment's settings and the terminal's standard output.
 * `opts.recoveryLinks` is the recovery gate, given by the caller: app.cjs hands over the
 * settings file's value, and a run as its own file hands over recoveryFromProcessOne().
 */
export async function main(argv: string[], opts: { recoveryLinks?: boolean; auditTrim?: AdminOptions["auditTrim"] } = {}): Promise<void> {
  // As the app does: anything SQLite creates beside the database is for this account only.
  process.umask(0o077);
  process.exitCode = await runAdmin(argv, process.env, (line) => {
    process.stdout.write(line + "\n");
  }, { recoveryLinks: opts.recoveryLinks === true, ...(opts.auditTrim === undefined ? {} : { auditTrim: opts.auditTrim }) });
}

/** The usage, to standard output, for a start under this command's name that is not recognised as this file. */
function usageAndStop(): void {
  for (const line of usage(usageName(process.env))) process.stdout.write(line + "\n");
  process.exitCode = 2;
}

/**
 * True when `argv1` (the script Node was started with) is the file at `moduleUrl`, also
 * through a link to it or to its folder, and on Windows whatever the letter case. False
 * for anything else, a path that does not exist included. (import.meta.main is not used:
 * it needs a later Node 24 than the one this package allows.)
 */
export function isMainModule(argv1: string | undefined, moduleUrl: string): boolean {
  if (typeof argv1 !== "string" || argv1 === "") return false;
  const same = (path: string): boolean => {
    try {
      const started = realpathSync.native(path);
      const self = realpathSync.native(fileURLToPath(moduleUrl));
      return process.platform === "win32" ? started.toLowerCase() === self.toLowerCase() : started === self;
    } catch {
      return false;
    }
  };
  // `node dist/node/admin` names the file without its extension.
  return same(argv1) || same(argv1 + ".js");
}

/**
 * What to do when this module is loaded: `run` when Node was started with this file;
 * `usage` when it was started with a file of this file's name that is not it (a copy, or
 * a hard link elsewhere), so that it never ends silently with nothing done; `none` when
 * something else loaded it (app.cjs, a test).
 */
export function mainDecision(argv1: string | undefined, moduleUrl: string): "run" | "usage" | "none" {
  if (isMainModule(argv1, moduleUrl)) return "run";
  if (typeof argv1 !== "string" || argv1 === "") return "none";
  const self = basename(fileURLToPath(moduleUrl)).toLowerCase();
  const started = basename(argv1).toLowerCase();
  return started === self || started + ".js" === self ? "usage" : "none";
}

const decision = mainDecision(process.argv[1], import.meta.url);
// Run as its own file, the gate and the audit trim's two settings are process 1's, never this process's own.
if (decision === "run") void main(process.argv.slice(2), { recoveryLinks: recoveryFromProcessOne(), auditTrim: auditTrimFromProcessOne() });
else if (decision === "usage") usageAndStop();
