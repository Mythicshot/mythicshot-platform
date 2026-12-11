// The monitor's mails to the operator (src/monitor.ts), as plain text in the style of the
// app's other mails. The product name is the one the other mails use (siteNameOf, src/mail.ts).
// No customer ever receives one of these: they go to OPERATOR_MAIL_TO only.
//
// The mails of the safety copy and the digest are in the words the operator approved on
// 2026-11-28; every other text here was approved on 2026-11-29, but those marked UNAPPROVED
// (added with the deletion receipts: the held side's line, the digest's safety copy section and its BILLING_REMOVAL fact,
// and the kept-past-time mail). Only values are filled in.
//
// After the owner's decision of 2026-12-01 the operator is mailed about the safety copy only when
// the copy itself fails: the copy program not reporting, misconfigured or ending with an error, its
// runs failing, something it found suspicious about its own storage, and a failed restore test. A
// held side is no mail: a warning on the check, a line on the Admin page and one line in the digest.
// The one mail about deletions is the opposite of a mass deletion: files kept past their time.
import { DEFAULT_SITE_NAME, mailDate, siteNameOf } from "./mail.ts";

/** The product's name as the app's mails write it. */
export function productName(): string {
  return siteNameOf(DEFAULT_SITE_NAME);
}

/** One mail before its recipient is known: the subject and the plain text. */
export type MailText = { subject: string; text: string };

const two = (n: number) => String(n).padStart(2, "0");

/** A day as the mails write it: `27 Nov 2026`, in UTC. */
export function dayWords(ms: number): string {
  return mailDate(ms);
}

/** A day given as `YYYY-MM-DD` as the mails write it. */
export function isoDayWords(day: string): string {
  return mailDate(Date.parse(`${day}T00:00:00Z`));
}

/** A moment as the monitor's mails write it before "UTC": `27 Nov 2026 08:05`. */
export function timeWords(ms: number): string {
  const d = new Date(ms);
  return `${mailDate(ms)} ${two(d.getUTCHours())}:${two(d.getUTCMinutes())}`;
}

/** The text of a mail: its lines, each on a line of its own, ending with a line break. */
function lines(...ls: string[]): string {
  return ls.join("\n") + "\n";
}

// ---- The safety copy: approved mails ----

/** The steps of a daily restore test in plain words, for mail 1's Step line. */
export const STEP_WORDS: Readonly<Record<string, string>> = {
  planted: "after planting the test file",
  copied: "after copying it",
  "restore-requested": "while bringing it back",
};
/** The Step line when the reason names no step the monitor knows. */
export const STEP_NOT_KNOWN = "not known";
/** What happened, in mail 1, when the status file names no reason, or one the monitor does not know. */
export const NO_ERROR_GIVEN = "the copy program gave no reason";
export const UNKNOWN_REASON = "the copy program gave a reason the monitor does not know";

/**
 * The Worker's fixed reasons for a failed test (safety/run.ts, finishTest), each with the step it
 * stops at. Only these words ever reach a mail: a reason the monitor does not know is
 * UNKNOWN_REASON, never relayed. The words of each are the Worker's own.
 */
const REASONS: Readonly<Record<string, string | null>> = {
  "not finished before its UTC day ended": null,
  "a file the test did not write is in its place": "planted",
  "a copy of the day's test file was already there: an earlier record was lost": "copied",
  "the copy of the test file is gone": "copied",
  "the copy differs from the test file": "copied",
  "the restore's answer is not understood": "restore-requested",
  "the restored test file is not in the live bucket": "restore-requested",
  "the restored test file differs": "restore-requested",
  "the restore was answered not-in-copy": "restore-requested",
  "the restore was answered skipped": "restore-requested",
  "the restore was answered failed": "restore-requested",
};
/** The Worker's fixed reasons a try of a step did not complete, within "not passed within 6 hours, at step <step>: <reason>". */
const TRY_REASONS = new Set(["could not write the test file", "could not read the copy back", "could not delete the live test file", "could not remove an old restore answer", "could not ask for the restore", "could not check the restore"]);
const SIX_HOURS = /^not passed within 6 hours, at step (planted|copied|restore-requested)(?:: (.+))?$/;

/** A failed test's reason in fixed words: its Step line and its What happened line. */
export function testFailureWords(reason: string | null): { step: string; error: string } {
  if (reason === null) return { step: STEP_NOT_KNOWN, error: NO_ERROR_GIVEN };
  if (Object.hasOwn(REASONS, reason)) {
    const step = REASONS[reason];
    return { step: step === null ? STEP_NOT_KNOWN : STEP_WORDS[step], error: reason };
  }
  const six = SIX_HOURS.exec(reason);
  if (six !== null && (six[2] === undefined || TRY_REASONS.has(six[2]))) {
    return { step: STEP_WORDS[six[1]], error: six[2] === undefined ? `not passed within 6 hours, at step ${six[1]}` : `not passed within 6 hours, at step ${six[1]}: ${six[2]}` };
  }
  return { step: STEP_NOT_KNOWN, error: UNKNOWN_REASON };
}

/** One failing side of mail 1: its step and what happened already in the monitor's own words. */
export type FailedSide = { side: string; step: string; error: string; lastPassedDay: string | null };

/**
 * Mail 1: a restore test failed. Approved words; with two failing sides the Side / Step / What
 * happened / Last test that passed block is written once per side (the operator asked for one
 * mail naming both).
 */
export function restoreFailedMail(f: { day: string; sides: FailedSide[]; ranAt: number }): MailText {
  const blocks = f.sides.flatMap((s) => [`Side: ${s.side}`, `Step: ${s.step}`, `What happened: ${s.error}`, `Last test that passed: ${s.lastPassedDay === null ? "never" : isoDayWords(s.lastPassedDay)}`]);
  return {
    subject: `${productName()} safety copy: restore test FAILED`,
    text: lines(`The daily restore test failed on ${isoDayWords(f.day)}.`, ...blocks, `The copy program last ran: ${timeWords(f.ranAt)} UTC`),
  };
}

/** Mail 2: the safety copy needs a look; the body is the one line that says what is wrong. Approved. */
export function safetyNeedsLookMail(line: string): MailText {
  return { subject: `${productName()} safety copy: needs a look`, text: lines(line) };
}

/** The line of mail 2 when the copy program has not reported for 6 hours. Approved. */
export function notReportedLine(lastRun: number): string {
  return `The copy program has not reported for 6 hours. Its last run was ${timeWords(lastRun)} UTC.`;
}

/** Mail 3: the problem is over. Approved. */
export function safetyBackMail(reportedOn: number): MailText {
  return {
    subject: `${productName()} safety copy: back to normal`,
    text: lines(`The problem reported on ${dayWords(reportedOn)} is over. Today's restore test passed on both sides.`),
  };
}

/** Mail 4: the weekly all-clear, on Mondays. Approved. */
export function weeklyMail(monday: string, files: number): MailText {
  return {
    subject: `${productName()} safety copy: all 7 daily tests passed`,
    text: lines(`Week of ${isoDayWords(monday)}: 7 of 7 restore tests passed on both sides. ${files} files are in the copy.`, "If this mail ever fails to arrive on a Monday, treat that as an alarm."),
  };
}

/** The line every check's result says when the status file cannot be used. Approved. */
export const STATUS_UNREADABLE = "the status file could not be read";

/** The result of the two safety copy checks on an install without the safety copy. Approved. */
export const NOT_SET_UP = "not set up";

// ---- The safety copy: its other lines ----

/** What the copy program found suspicious, by its code; any other code is SUSPICION_OTHER. */
export const SUSPICION_WORDS: Readonly<Record<string, string>> = {
  "empty-live-listing": "an empty listing where files were expected",
  "fresh-state": "its saved position was lost",
  "side-object-missing": "its record for a side is missing",
};
/** A suspicion code the monitor does not know. */
export const SUSPICION_OTHER = "something it did not expect";

/**
 * The held sides' line (UNAPPROVED wording), the safety-copy check's warning and the Admin page's
 * notice: each side with the unaccounted files that tripped its hold when the status file says them.
 */
export function heldLine(holds: { side: string; files: number | null }[]): string {
  const parts = holds.map((h) => (h.files === null || h.files === 0 ? `the ${h.side} side` : `the ${h.side} side (${h.files} ${h.files === 1 ? "file" : "files"} went missing with no deletion receipt)`));
  return `The copy program is holding back ${parts.join(" and ")}. Its copies are kept and nothing there expires until it is released by hand (runbook: When a side is held).`;
}

/** The safety copy's lines for mail 2, one per rule, and its results. */
export const SAFETY_LINES = {
  misconfigured: "The copy program is refusing to run because one of its storage settings does not match its setup.",
  error: "The copy program's last run ended with an error.",
  suspicious: (what: string) => `The copy program found something suspicious and is waiting for a look: ${what}.`,
  failedRuns: (n: number) => `The copy program's last ${n} runs failed.`,
  neverReported: (since: number) => `The copy program has not reported since its setup was found on ${timeWords(since)} UTC.`,
  noPassSince: (at: number) => `No restore test has passed since ${timeWords(at)} UTC.`,
  noPassYet: "No restore test has passed yet.",
  readAgain: "the status file could not be read this time; it is read again at the next run",
  waiting: "set up, waiting for its first report",
  ok: (at: number) => `the copy program reported at ${timeWords(at)} UTC`,
  testPassed: (day: string) => `the last restore test passed on ${isoDayWords(day)}`,
  testWaiting: "waiting for the first restore test",
} as const;

// ---- The other checks and the incidents ----

/** A check that has not reported within twice its interval. */
export const NOT_REPORTED = (check: string, at: number) => `The monitor could not run its ${check} check since ${timeWords(at)} UTC.`;

/** The timer jobs' names in the lines below; the audit trim is a scheduled job too (Plan 7c). */
export const JOB_WORDS = { "billing-sweep": "The billing sweep", "storage-sweep": "The storage sweep", monitor: "The monitor", "direct-sweep": "The upload clean-up", "audit-trim": "The audit trim" } as const;
/** The timer-jobs check's lines. */
export const TIMER_LINES = {
  late: (job: keyof typeof JOB_WORDS, at: number) => `${JOB_WORDS[job]} has not run since ${timeWords(at)} UTC.`,
  never: (job: keyof typeof JOB_WORDS, since: number) => `${JOB_WORDS[job]} has not run since the monitor began watching it on ${timeWords(since)} UTC.`,
  notFinished: (job: keyof typeof JOB_WORDS, at: number) => `${JOB_WORDS[job]} has not finished since ${timeWords(at)} UTC.`,
  gap: (from: number, to: number) => `The monitor did not run from ${timeWords(from)} UTC to ${timeWords(to)} UTC.`,
  /** Plan 7c, proposed: a scheduled job due and not started two ticks after its slot, once the tick runs. */
  scheduleLate: (job: keyof typeof JOB_WORDS, due: number) => `${JOB_WORDS[job]} should have run at ${timeWords(due)} UTC and has not.`,
  ok: "every timer job ran in time",
} as const;

/**
 * Plan 7c, proposed: the weekly mail while a scheduled job is paused on the Admin page, one sentence per
 * paused job, with since when.
 */
export function pausedJobsMail(paused: { job: keyof typeof JOB_WORDS; since: number | null }[]): MailText {
  return {
    subject: `${productName()} timer jobs: paused`,
    text: lines(...paused.map((p) => (p.since === null ? `${JOB_WORDS[p.job]} is paused.` : `${JOB_WORDS[p.job]} is paused since ${timeWords(p.since)} UTC.`))),
  };
}

/** The outgoing-mail check's lines. */
export const MAIL_LINES = {
  failing: (n: number, at: number) => `The last ${n} mails the site tried to send all failed. The last one failed at ${timeWords(at)} UTC.`,
  ok: (at: number) => `the last mail went out at ${timeWords(at)} UTC`,
  none: "no mail was sent yet",
  notYet: "no mail has gone out yet",
  off: "mail is off",
} as const;

/** The monitor's own check: whether it could store its results and run in full. */
export const MONITOR_LINES = {
  ok: "the monitor ran in full",
  notStored: "The monitor could not store its results.",
  partly: "The monitor stopped part of its last run on an unexpected error.",
} as const;

/** The title of each group in the subjects of its mails. */
export const GROUP_TITLES: Readonly<Record<string, string>> = { safety: "safety copy", "timer-jobs": "timer jobs", "outgoing-mail": "outgoing mail", monitor: "monitor", "billing-prices": "billing prices", overdue: "files kept past their time" };

// ---- Files kept past their time (UNAPPROVED wording) ----

/** The kept-past-time check's lines: one per kind of file that is overdue, counts only. */
export const OVERDUE_LINES = {
  copies: (n: number, side: string, days: number | null) =>
    `${n} ${n === 1 ? "copy" : "copies"} on the ${side} side ${n === 1 ? "is" : "are"} older than the ${days === null ? "" : `${days}-day `}retention and still in the safety copy.`,
  retired: (n: number) => `${n} retired published ${n === 1 ? "file is" : "files are"} more than 48 hours past due.`,
  deletedTours: (n: number) => `${n} ${n === 1 ? "file" : "files"} of deleted tours ${n === 1 ? "is" : "are"} still there more than 48 hours after the delete.`,
  replaced: (n: number) => `${n} replaced draft ${n === 1 ? "picture is" : "pictures are"} more than 48 hours past due.`,
  kept: (n: number) => `${n} kept ${n === 1 ? "version is" : "versions are"} more than 48 hours past ${n === 1 ? "its" : "their"} 30 days.`,
  removals: (n: number) => `${n} account ${n === 1 ? "removal has" : "removals have"} not finished more than 48 hours after ${n === 1 ? "it" : "they"} began: finish or undo ${n === 1 ? "it" : "each"} on the Admin page's account list.`,
  contentRemoval: (n: number, more: boolean) => `${more ? "At least " : ""}${n} ${n === 1 ? "account's content is" : "accounts' content is"} still there more than 48 hours after the day it was to be removed (the account itself is kept).`,
  accountRemoval: (n: number, more: boolean) => `${more ? "At least " : ""}${n} ${n === 1 ? "account is" : "accounts are"} still there more than 48 hours after the day ${n === 1 ? "it was" : "they were"} to be removed completely.`,
  ok: "nothing is kept past its time",
  okBillingOff: "nothing is kept past its time; accounts are not removed when a trial or subscription ends, because BILLING_REMOVAL is off",
} as const;

/** The fact the Admin page and the digest say once while BILLING_REMOVAL is off on a site with billing. UNAPPROVED wording. */
export const BILLING_REMOVAL_OFF = "Accounts are not removed when a trial or subscription ends, because BILLING_REMOVAL is off.";

/** The kept-past-time mail: what is overdue, in counts, and what usually causes it. UNAPPROVED wording. */
export function keptPastTimeMail(items: string[]): MailText {
  return {
    subject: `${productName()} files kept past their time: needs a look`,
    text: lines(
      "Files that should have been removed by now are still there:",
      ...items.map((i) => `- ${i}`),
      "",
      "What usually causes it: a held side of the safety copy that was never released (runbook: When a side is held); a clean-up or the billing sweep that is not running (the Admin page's scheduled jobs); or storage refusing deletes.",
      "This mail comes again once a week while it lasts, and not when it is over.",
    ),
  };
}

/** The failure mail of a group other than the safety copy: the one line as its body. */
export const needsLookMail = (title: string, line: string): MailText => ({ subject: `${productName()} ${title}: needs a look`, text: lines(line) });
/** The mail that says an incident of a group other than the safety copy is over. */
export const BACK_LINES: Readonly<Record<string, string>> = {
  "timer-jobs": "Every timer job ran in time.",
  "outgoing-mail": "Mail goes out again.",
  monitor: "The monitor runs in full again.",
};
export const backMail = (group: string, title: string, reportedOn: number): MailText => ({
  subject: `${productName()} ${title}: back to normal`,
  text: lines(`The problem reported on ${dayWords(reportedOn)} is over.${BACK_LINES[group] === undefined ? "" : ` ${BACK_LINES[group]}`}`),
});
/** An incident that is over and of which no failure mail could be sent. */
export const wasDownMail = (title: string, began: number, over: number, line: string): MailText => ({
  subject: `${productName()} ${title}: was down`,
  text: lines(`A problem began on ${timeWords(began)} UTC and was over by ${timeWords(over)} UTC. No mail could be sent while it lasted.`, line),
});

/** The daily summary of the `watch` checks that did not pass. */
export function watchSummaryMail(day: string, items: { name: string; result: string; text: string }[]): MailText {
  return {
    subject: `${productName()}: ${items.length} ${items.length === 1 ? "check" : "checks"} to watch on ${isoDayWords(day)}`,
    text: lines(`These checks did not pass on ${isoDayWords(day)}:`, ...items.map((i) => `- ${i.name}: ${i.result}, ${i.text}`)),
  };
}

// ---- The sign-up digest ----

/** The most lines a section of the digest lists. */
export const DIGEST_LINES_AT_MOST = 200;

/** The digest's lines, as the digest gathered them (src/monitor-digest.ts). */
export type DigestLines = {
  newAccounts: { address: string; plan: string }[];
  /** Every account made that day, also those past the listed ones. */
  newAccountsTotal: number;
  changes: ({ kind: "plan"; address: string; from: string; to: string } | { kind: "cancelled"; address: string; until: number })[];
  totals: { accounts: number; paying: number; byPlan: { plan: string; n: number }[] | null };
  /** Prices that differ from what was shown at a checkout or stored for a subscription (billing_price_mismatch): ids and amounts only. */
  prices: { workspace: string; subscription: string; kind: "checkout" | "changed"; now: string; was: string }[];
  /** Holds of the safety copy the monitor first saw that day, each once (absent: none). */
  safetyHolds?: { side: string; files: number | null }[];
  /** True on the one digest that says BILLING_REMOVAL is off (absent: no). */
  billingRemovalOff?: boolean;
  /** Sides with more files deleted on purpose that day than the larger of 10% of their copies and 500 (absent: none). */
  accountedDay?: { side: string; files: number }[];
};

/** The heading of the digest's safety copy section. UNAPPROVED wording. */
export const SAFETY_SECTION = "Safety copy";
/** The heading of the digest's section on accounts. UNAPPROVED wording. */
export const ACCOUNTS_SECTION = "Accounts";
/** The files deleted on purpose in a day above which the digest says so: the larger of this share of the side's copies and ACCOUNTED_DAY_AT_LEAST. */
export const ACCOUNTED_DAY_SHARE = 0.1;
export const ACCOUNTED_DAY_AT_LEAST = 500;
/** The digest's line for a large deletion on purpose. UNAPPROVED wording. */
export const accountedDayLine = (files: number, side: string, day: string) => `${files} files were deleted on purpose from the ${side} side on ${isoDayWords(day)}.`;

/**
 * One price difference as the digest and the billing-prices check write it: the workspace's and the
 * subscription's ids, both amounts, and where to look (the subscription's price in Stripe). Ids and amounts only, never an address.
 */
// UNAPPROVED wording
export function priceMismatchLine(p: DigestLines["prices"][number]): string {
  const what = p.kind === "checkout" ? `Stripe charged ${p.now} where the Subscribe page showed ${p.was}` : `the subscription's price is now ${p.now}, it was ${p.was}`;
  return `workspace ${p.workspace}, subscription ${p.subscription}: ${what}. Check the subscription's price in Stripe: this happens when a price is changed there without moving its lookup key to it, or when a subscription is moved to another price.`;
}
/** The heading of the digest's section of price differences. */
// UNAPPROVED wording
export const PRICE_DIFFERENCES = "Price differences";
/** The billing-prices check's result lines. */
// UNAPPROVED wording
export const BILLING_PRICE_LINES = {
  off: "billing is off",
  ok: "every price charged is the one shown or stored",
  failed: (n: number, first: string) => `${n === 1 ? "A price differs" : `${n} prices differ`} from what was shown or stored in the last 20 hours. ${first}`,
  // Approved wording (Ember for Alex, 11 Dec 2026) (Plan 14, rework round 4 G2: it reads the changes that stand; ids only;
  // an overcharge over the cap is among "an overcharge not credited")
  planChange: (n: number, workspace: string) => `A plan change needs a person (${n === 1 ? "1 workspace" : `${n} workspaces`}): paid without the change, an overcharge not credited, or stuck at Stripe. Workspace ${workspace}: look at the audit record and at the subscription in Stripe, then run plan-change show.`,
} as const;

/** the digest's subject on a day with no new sign-up but other lines. */
export const DIGEST_NO_SIGNUPS_SUBJECT = (day: string) => `${productName()}: account changes on ${isoDayWords(day)}`;
/** The plan of a new account that joined someone else's workspace. */
export const MEMBER_PLAN = "member";
/** The last line of a section with more lines than it lists. */
export const MORE_LINES = (n: number) => `… and ${n} more`;
/** The line that names the days no digest covered, after the monitor did not run for longer than it catches up on. */
export const NOT_COVERED = (from: string, to: string) =>
  from === to ? `No digest covers ${isoDayWords(from)}: the monitor did not run then.` : `No digest covers ${isoDayWords(from)} to ${isoDayWords(to)}: the monitor did not run then.`;

/** The digest check's result lines. */
export const DIGEST_LINES = {
  sent: (day: string) => `the digest for ${isoDayWords(day)} was sent`,
  nothing: (day: string) => `nothing to report for ${isoDayWords(day)}`,
  failed: (day: string) => `the digest for ${isoDayWords(day)} could not be sent; it is tried again at the next run`,
  uncertain: (day: string) => `the digest for ${isoDayWords(day)} may not have arrived`,
  noAddress: "no operator address is set, so no digest is sent",
  mailOff: "mail is off, so no digest is sent",
  waiting: "the first digest goes out tomorrow",
} as const;

/**
 * Mail 5, the digest, in the approved words: its subject (the count of every account made that
 * day), the `New accounts` and `Plan changes` sections (at most DIGEST_LINES_AT_MOST lines each,
 * then MORE_LINES; a section without lines is left out), the totals line without the yearly
 * split while only one paid plan exists (`byPlan` null), and, after missed days, NOT_COVERED.
 */
export function digestMail(day: string, d: DigestLines, notCovered: string | null = null): MailText {
  const n = d.newAccountsTotal;
  const subject = n > 0 ? `${productName()}: ${n} new sign-ups on ${isoDayWords(day)}` : DIGEST_NO_SIGNUPS_SUBJECT(day);
  const body: string[] = [];
  if (n > 0) {
    const shown = d.newAccounts.slice(0, DIGEST_LINES_AT_MOST);
    body.push("New accounts", ...shown.map((a) => `- ${a.address}, ${a.plan}`));
    if (n > shown.length) body.push(MORE_LINES(n - shown.length));
    body.push("");
  }
  if (d.changes.length > 0) {
    const shown = d.changes.slice(0, DIGEST_LINES_AT_MOST);
    body.push("Plan changes", ...shown.map((c) => (c.kind === "plan" ? `- ${c.address}: ${c.from} to ${c.to}` : `- ${c.address}: cancelled, runs until ${dayWords(c.until)}`)));
    if (d.changes.length > shown.length) body.push(MORE_LINES(d.changes.length - shown.length));
    body.push("");
  }
  if (d.prices.length > 0) {
    const shown = d.prices.slice(0, DIGEST_LINES_AT_MOST);
    body.push(PRICE_DIFFERENCES, ...shown.map((x) => `- ${priceMismatchLine(x)}`));
    if (d.prices.length > shown.length) body.push(MORE_LINES(d.prices.length - shown.length));
    body.push("");
  }
  if ((d.safetyHolds?.length ?? 0) > 0 || (d.accountedDay?.length ?? 0) > 0) {
    body.push(SAFETY_SECTION);
    if ((d.safetyHolds?.length ?? 0) > 0) body.push(`- ${heldLine(d.safetyHolds!)}`);
    for (const a of d.accountedDay ?? []) body.push(`- ${accountedDayLine(a.files, a.side, day)}`);
    body.push("");
  }
  if (d.billingRemovalOff === true) body.push(ACCOUNTS_SECTION, `- ${BILLING_REMOVAL_OFF}`, "");
  const split = d.totals.byPlan === null ? "" : ` (${d.totals.byPlan.map((p) => `${p.n} ${p.plan}`).join(", ")})`;
  body.push(`Totals: ${d.totals.accounts} accounts, ${d.totals.paying} paying${split}`);
  if (notCovered !== null) body.push("", notCovered);
  return { subject, text: lines(...body) };
}
