// The monitor's mails to the operator (src/monitor.ts), as plain text in the style of the
// app's other mails. The product name is the one the other mails use (siteNameOf, src/mail.ts).
// No customer ever receives one of these: they go to OPERATOR_MAIL_TO only.
//
// The five mails of the safety copy and the digest are in the words the operator approved;
// only their values are filled in. The texts marked UNAPPROVED are proposals in the same
// pattern, each in a constant of its own, and wait for the operator's approval before the
// version goes live.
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

// ---- The safety copy: approved ----

/** The steps of a daily restore test in plain words (the status file's `step`). UNAPPROVED: the words for each step. */
export const STEP_WORDS: Readonly<Record<string, string>> = {
  planted: "the test file was planted",
  copied: "the test file was copied",
  "restore-requested": "the restore was requested",
  passed: "passed",
  failed: "failed",
};

/** UNAPPROVED. The step of mail 1 for a side with no test recorded at all. */
export const NO_TEST_STEP = "no test recorded";

/** Mail 1: a restore test failed. Approved. */
export function restoreFailedMail(f: { day: string; side: string; step: string | null; error: string; lastPassedDay: string | null; ranAt: number }): MailText {
  return {
    subject: `${productName()} safety copy: restore test FAILED`,
    text: lines(
      `The daily restore test failed on ${isoDayWords(f.day)}.`,
      `Side: ${f.side}`,
      `Step: ${f.step === null ? NO_TEST_STEP : (STEP_WORDS[f.step] ?? f.step)}`,
      `What happened: ${f.error}`,
      `Last test that passed: ${f.lastPassedDay === null ? "never" : isoDayWords(f.lastPassedDay)}`,
      `The copy program last ran: ${timeWords(f.ranAt)} UTC`,
    ),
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

// ---- The safety copy: UNAPPROVED result lines ----

/** UNAPPROVED. What happened, in mail 1, when a side has no passed test on the current or the previous day. */
export const NO_PASS_ERROR = (yesterday: string, today: string) => `no restore test passed on ${isoDayWords(yesterday)} or ${isoDayWords(today)}`;
/** UNAPPROVED. What happened, in mail 1, when the status file names no error for a failed test. */
export const NO_ERROR_GIVEN = "the copy program gave no reason";
/** UNAPPROVED. The safety copy's lines for mail 2, one per rule. */
export const SAFETY_LINES = {
  misconfigured: "The copy program is refusing to run: a bucket setting does not match.",
  error: "The copy program's last run ended with an error.",
  held: (sides: string) => `The copy program is holding back the ${sides} side: more files went missing than it allows.`,
  suspicious: (what: string) => `The copy program found something suspicious and is waiting for a look: ${what}.`,
  failedRuns: (n: number) => `The copy program's last ${n} runs failed.`,
  neverReported: (since: number) => `The copy program has not reported since its setup was found on ${timeWords(since)} UTC.`,
  waiting: "set up, waiting for its first report",
  ok: (at: number) => `the copy program reported at ${timeWords(at)} UTC`,
  testPassed: (day: string) => `the last restore test passed on ${isoDayWords(day)}`,
  testWaiting: "waiting for the first restore test",
} as const;

// ---- The other checks: UNAPPROVED ----

/** UNAPPROVED. A check that has not reported within twice its interval. */
export const NOT_REPORTED = (at: number) => `has not reported since ${timeWords(at)} UTC`;

/** UNAPPROVED. The timer jobs' names in the lines below. */
export const JOB_WORDS = { "billing-sweep": "The billing sweep", "storage-sweep": "The storage sweep", monitor: "The monitor" } as const;
/** UNAPPROVED. The timer-jobs check's lines. */
export const TIMER_LINES = {
  late: (job: keyof typeof JOB_WORDS, at: number) => `${JOB_WORDS[job]} has not run since ${timeWords(at)} UTC.`,
  never: (job: keyof typeof JOB_WORDS, since: number) => `${JOB_WORDS[job]} has not run since the monitor began watching it on ${timeWords(since)} UTC.`,
  gap: (from: number, to: number) => `The monitor did not run from ${timeWords(from)} UTC to ${timeWords(to)} UTC.`,
  ok: "every timer job ran in time",
} as const;
/** UNAPPROVED. The timer-jobs alert, and the mail that says it is over. */
export const TIMER_MAILS = {
  needsLook: (line: string): MailText => ({ subject: `${productName()} timer jobs: needs a look`, text: lines(line) }),
  back: (reportedOn: number): MailText => ({ subject: `${productName()} timer jobs: back to normal`, text: lines(`The problem reported on ${dayWords(reportedOn)} is over. Every timer job ran in time.`) }),
} as const;

/** UNAPPROVED. The outgoing-mail check's lines. */
export const MAIL_LINES = {
  failing: (n: number, at: number) => `The last ${n} mails the site tried to send all failed. The last one failed at ${timeWords(at)} UTC.`,
  ok: (at: number) => `the last mail went out at ${timeWords(at)} UTC`,
  none: "no mail was sent yet",
  off: "mail is off",
} as const;
/** UNAPPROVED. The outgoing-mail alert, and the mail that says it is over. */
export const OUTGOING_MAILS = {
  needsLook: (line: string): MailText => ({ subject: `${productName()} outgoing mail: needs a look`, text: lines(line) }),
  back: (reportedOn: number): MailText => ({ subject: `${productName()} outgoing mail: back to normal`, text: lines(`The problem reported on ${dayWords(reportedOn)} is over. Mail goes out again.`) }),
} as const;

/** UNAPPROVED. The daily summary of the `watch` checks that did not pass. */
export function watchSummaryMail(day: string, items: { name: string; result: string; text: string }[]): MailText {
  return {
    subject: `${productName()}: ${items.length} ${items.length === 1 ? "check" : "checks"} to watch on ${isoDayWords(day)}`,
    text: lines(`These checks did not pass on ${isoDayWords(day)}:`, ...items.map((i) => `- ${i.name}: ${i.result}, ${i.text}`)),
  };
}

// ---- The sign-up digest ----

/** The digest's lines, as the digest gathered them (src/monitor-digest.ts). */
export type DigestLines = {
  newAccounts: { address: string; plan: string }[];
  changes: ({ kind: "plan"; address: string; from: string; to: string } | { kind: "cancelled"; address: string; until: number })[];
  totals: { accounts: number; paying: number; byPlan: { plan: string; n: number }[] | null };
};

/** UNAPPROVED (flagged): the digest's subject on a day with no new sign-up but other lines. */
export const DIGEST_NO_SIGNUPS_SUBJECT = (day: string) => `${productName()}: plan changes on ${isoDayWords(day)}`;

/** UNAPPROVED. The digest check's result lines. */
export const DIGEST_LINES = {
  sent: (day: string) => `the digest for ${isoDayWords(day)} was sent`,
  nothing: (day: string) => `nothing to report for ${isoDayWords(day)}`,
  failed: (day: string) => `the digest for ${isoDayWords(day)} could not be sent; it is tried again at the next run`,
  noAddress: "no operator address is set, so no digest is sent",
  mailOff: "mail is off, so no digest is sent",
  waiting: "the first digest goes out tomorrow",
} as const;

/**
 * Mail 5, the digest, in the approved words: its subject, the `New accounts` and `Plan changes`
 * sections (a section without lines is left out), and the totals line, without the yearly split
 * while only one paid plan exists (`byPlan` null).
 */
export function digestMail(day: string, d: DigestLines): MailText {
  const n = d.newAccounts.length;
  const subject = n > 0 ? `${productName()}: ${n} new sign-ups on ${isoDayWords(day)}` : DIGEST_NO_SIGNUPS_SUBJECT(day);
  const body: string[] = [];
  if (n > 0) body.push("New accounts", ...d.newAccounts.map((a) => `- ${a.address}, ${a.plan}`), "");
  if (d.changes.length > 0) {
    body.push("Plan changes", ...d.changes.map((c) => (c.kind === "plan" ? `- ${c.address}: ${c.from} to ${c.to}` : `- ${c.address}: cancelled, runs until ${dayWords(c.until)}`)), "");
  }
  const split = d.totals.byPlan === null ? "" : ` (${d.totals.byPlan.map((p) => `${p.n} ${p.plan}`).join(", ")})`;
  body.push(`Totals: ${d.totals.accounts} accounts, ${d.totals.paying} paying${split}`);
  return { subject, text: lines(...body) };
}
