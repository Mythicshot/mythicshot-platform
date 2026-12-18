// The dashboard's Admin page, /admin, and its script /dash/admin.js: what their answers
// are (headers, where they answer, no database or storage call, nothing about anyone and
// the same document for an admin and a member), the exact wording of the approved mockups
// 9 and 10, and what the script's text may and may not do. What the script does when it
// runs, for an admin and for a member, and the size parser's table of inputs, are tested
// under Node in test/node-dash-admin.test.ts: the Workers runtime runs no code from a
// string, so on this target the parser's rule is pinned by its text.
import { describe, expect, it } from "vitest";
import { CHOSEN_WORDMARK_CSS, MANROPE_FACE } from "../src/brand-css.ts";
import { makeDeps, seedAccount } from "#harness";
import { ADMIN_HTML, ADMIN_JS, SIZE_JS } from "../src/dash/admin.ts";
import { DASH_PAGES } from "../src/dash/routes.ts";
import { DASH_JS } from "../src/dash/script.ts";
import { DASH_CSS } from "../src/dash/style.ts";
import { UNDOCUMENTED_ROUTES } from "../src/docs/openapi.ts";
import { HOST_RULES } from "../src/host-gate.ts";
import type { Hosts } from "../src/hosts.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { send, type Call } from "./bundle.ts";
import { isBrandMarkAlt, withoutSourceLine } from "./dash-checks.ts";
import { FakeDocument, textNodes, inSourceLine } from "./pages-dom.ts";

const HOSTS: Hosts = { tours: "tours.example.com", app: "app.example.com" };
const TOURS = "https://tours.example.com";
const APP = "https://app.example.com";
const UNKNOWN = "https://evil.example.net";
const NOT_FOUND = '{"error":"not_found"}';
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const POLICY = "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const SECURITY: Record<string, string> = {
  "content-security-policy": POLICY,
  "x-frame-options": "DENY",
  "referrer-policy": "no-referrer",
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "cross-origin-opener-policy": "same-origin",
};

type Served = { path: string; body: string; type: string };
const PAGE: Served = { path: "/admin", body: ADMIN_HTML, type: "text/html; charset=utf-8" };
const SCRIPT: Served = { path: "/dash/admin.js", body: ADMIN_JS, type: "text/javascript; charset=utf-8" };
const ALL = [PAGE, SCRIPT];

const seen = (c: Call) => ({ status: c.status, headers: [...c.headers.entries()].sort(), body: c.text });

/** A signed-in browser's cookie for a new account. */
async function signedIn(deps: Parameters<typeof seedAccount>[0], opts: { admin?: boolean; username?: string } = {}) {
  const account = await seedAccount(deps, opts);
  const made = await redeemSignInCode(deps, await createSignInCode(deps, account.userId), BROWSER, null);
  expect(made).not.toBeNull();
  return { ...account, cookie: `${SESSION_COOKIE}=${made!.secret}`, secret: made!.secret, sessionId: made!.sessionId, csrf: await csrfFor(made!.secret) };
}

// ---- The wording ----

/** Every text of the Admin page's body, in order, hidden parts included. Nothing else may be in it. */
const ADMIN_WORDING = [
  "Mythicshot",
  "Images",
  "GIFs",
  "Tours",
  "Storage",
  "Connections",
  "Settings",
  "Account",
  "Admin",
  // The account menu under the username (Help is there, hidden, without HELP_URL).
  "Account",
  "Help",
  "Appearance",
  "System",
  "Light",
  "Dark",
  "Sign out",
  "This page needs JavaScript.",
  // The invites set's mockup 1: the page's heading is "Admin", and the accounts are a card of their own.
  "Admin",
  "Invite someone",
  "They get a mail with a link that works once and for 7 days. They pick their own username and get an empty workspace of their own.",
  // Proposed: the field's name for a screen reader; the eye sees the placeholder.
  "Email address",
  "Send invite",
  "Open invites",
  "Address",
  "Sent",
  "Works until",
  "Actions",
  // Proposed: the open invites card with none.
  "No open invites.",
  "Accounts",
  "Account",
  "Workspace",
  // The approved admin edits mockup (2026-12-03): the Plan column, shown only on a site with billing.
  "Plan",
  "Tours",
  // Proposed: the names a screen reader gives the bar's column and the buttons' column; the eye does not see them.
  "Share",
  "Used",
  "Allowance",
  "Joined",
  // 0.1.53: the site's terms, hidden on a site where no account has agreed to any (test/dash-terms.test.ts).
  "Terms",
  "Actions",
  "Show more",
  "You see totals only. What is in another person's workspace is never shown here.",
  // The approved admin edits mockup: the site's audit record, read-only, under the Accounts card.
  "Audit record",
  "Show",
  "Admin actions",
  "Everything",
  "Download as CSV",
  "When",
  "Who",
  "What",
  "Before",
  "After",
  "No entries yet.",
  // UNAPPROVED wording (rework B3): after a CSV part with older entries left, the next part (its times are named in words of TEXT, rework round 2 D2).
  "Download this part again",
  "Download the next part",
  // UNAPPROVED wording: the audit record's paging button (the mockup shows no paging).
  "Show older entries",
  // Plan 7c's approved mockup: the scheduled jobs card. The intro names the viewer's own time zone after it, as the browser reports it.
  "Scheduled jobs",
  "What the service does by itself, and when. Times are in your time zone.",
  // Proposed (rework round): before an admin starts the scheduled jobs.
  "The scheduled jobs are not started yet. Until you start them, your existing cron lines keep running each job.",
  "Start scheduled jobs",
  "Job",
  "Runs",
  "Last run",
  "Next run",
  "Actions",
  "Every change made here is written to the audit record, with who made it.",
  // The approved admin edits mockup: one workspace's page, its Edit card.
  "Back to accounts",
  "Edit",
  "Every change here goes into the audit record: who made it, when, and the value before and after.",
  // And the workspace's own audit record.
  "Audit record",
  "Show",
  "Admin actions",
  "Everything",
  "Download as CSV",
  "When",
  "Who",
  "What",
  "Before",
  "After",
  "No entries yet.",
  // UNAPPROVED wording (rework B3): after a CSV part with older entries left, the next part (its times are named in words of TEXT, rework round 2 D2).
  "Download this part again",
  "Download the next part",
  // UNAPPROVED wording: the audit record's paging button (the mockup shows no paging).
  "Show older entries",
  "Page not found",
  "Back to Tours",
  "Allowance",
  "Cancel",
  // The allowance question's first step now goes on to a confirmation (the approved admin edits mockup).
  "Continue",
  "The link in the mail stops working. You can invite the same address again later.",
  "Keep it",
  "Cancel invite",
  "Pictures that people already opened may stay in their browsers.",
  "Keep it",
  "Disable account",
  "This removes the account and everything in its workspace:",
  "Tours",
  "Images and GIFs",
  "Connected computers",
  "Storage freed",
  "Keep it",
  "Delete account",
  // The approved admin edits mockup: the Edit card's question, its first step.
  "Cancel",
  "Continue",
  // Plan 7c's approved mockup: the Change dialog.
  "How often",
  "At",
  "Jobs start on the quarter hour, so a time is one of :00, :15, :30 or :45.",
  "Try it",
  "Trial run",
  "Run now",
  "Past runs",
  "A trial run shows what the job would do and changes nothing.",
  "Cancel",
  "Save",
];

/** Every text the Admin page's script puts on the page. */
const ADMIN_TEXT: Record<string, string> = {
  // The approved admin edits mockup (2026-12-03, new-wording.md): the Plan column, one workspace's page and its questions. allowanceByHand and endedWord are UNAPPROVED wording.
  plan: "Plan",
  editWorkspace: "Edit workspace",
  hasEverything: "Has everything",
  adminsWorkspace: "The admin's workspace",
  allowanceByHand: "Free, allowance set by hand",
  trialWord: "Trial",
  endsBefore: "Ends ",
  trialEnded: "Trial ended",
  essentials: "Essentials",
  personal: "Personal",
  free: "Free",
  noEnd: "No end date",
  untilBefore: "Until ",
  endsIn: "Ends in ",
  daysAfter: " days",
  dayAfter: " day",
  paysMonthly: "Pays monthly",
  paysYearly: "Pays yearly",
  freeWaits: " · free plan waits",
  freeEnded: "Free plan ended",
  readOnlySince: "Read-only since ",
  endedWord: "Ended",
  backToAccounts: "Back to accounts",
  joinedBefore: " · joined ",
  rowPlan: "Plan",
  rowTrial: "Trial ends",
  rowName: "Workspace name",
  rowUsername: "Username",
  rowAllowance: "Storage allowance",
  rowAccount: "Account",
  rowComputers: "Connected computers",
  rowEmail: "Email address",
  trialComma: "Trial, ends ",
  trialEndedSpace: "Trial ended ",
  paysComma: ", pays ",
  monthly: "monthly",
  yearly: "yearly",
  freeComma: ", free, ",
  noEndLower: "no end date",
  untilLower: "until ",
  freeEndedSpace: "Free plan ended ",
  overSuffix: " (over)",
  trialHint: "Changing it moves the day their content would be removed.",
  noTrial: "No trial: they pay, or have a free plan",
  noUsername: "No username",
  planDefault: "What their plan gives",
  setByHand: "Set by hand",
  active: "Active",
  computersHint: "They manage these on their Connections page.",
  emailHint: "Only they can change it, from their Account page. It is how they sign in.",
  ownHasAll: "Your own workspace has everything already.",
  beforeBilling: "This workspace was made before billing was switched on, so it has everything already.",
  savedBefore: "Saved. ",
  savedColon: ": ",
  savedOf: " of ",
  savedEnd: ".",
  cont: "Continue",
  back: "Back",
  before: "Before",
  after: "After",
  saveChange: "Save change",
  nothing: "Nothing would change. Pick another plan or date.",
  // UNAPPROVED wording: the approved sentence's first half, for a name, a username or an allowance (no plan or date to pick).
  nothingSame: "Nothing would change.",
  planFor: "Plan for ",
  nowBefore: "Now: ",
  nowAfter: ".",
  optNone: "No free plan (their trial or their own subscription)",
  optEssentials: "Mythicshot Essentials, free",
  optPersonal: "Mythicshot Personal, free",
  howLong: "How long",
  optForever: "No end date",
  optUntil: "Until a date",
  lastDay: "Last free day",
  lastDayHint: "The plan lasts to the end of this day (UTC). Up to 5 years ahead.",
  badDay: "Pick a day from tomorrow up to 5 years ahead.",
  paysWarn: "They pay for a subscription now. The free plan only starts if that subscription ends. Their subscription is not cancelled: they keep paying until they cancel it themselves.",
  giveBefore: "Give ",
  giveMiddle: " Mythicshot ",
  giveAfter: " for free?",
  changeFreeBefore: "Change the free plan of ",
  takeBackBefore: "Take back the free plan from ",
  question: "?",
  give: "Give plan",
  takeBack: "Take back",
  getList: "While it lasts they get:",
  getEssOne: "5 GB of storage and 3 connected computers",
  getEssTwo: "No trial stamp; they can switch off the Made with Mythicshot line",
  getEssThree: "The web editors, and their own logo and stamp on shared pages",
  getPerOne: "1 GB of storage and 3 connected computers",
  getPerTwo: "No trial stamp; the Made with Mythicshot line stays",
  getPerThree: "The web editors (their own logo is not part of Personal)",
  getBothFour: "Nothing is ever removed while the plan lasts",
  getBothFive: "Nothing to pay, and no card asked for",
  backTrialBefore: "They go back to their trial, which ends on ",
  backTrialAfter: ". Uploads stay as they are.",
  backEndedA: "Their workspace becomes read-only now: they can view, download and delete, but not publish. Their links stay up until ",
  backEndedB: ". Their tours, images and clips are removed on ",
  backEndedC: " after three warning mails, unless they subscribe.",
  backPaying: "They keep their own subscription. Nothing changes for them now.",
  noneWord: "none",
  trialFor: "Trial end for ",
  newTrialEnd: "New last day of the trial",
  trialRange: "From 7 days ahead up to 1 year ahead.",
  trialBad: "Pick a day from 7 days ahead up to 1 year ahead.",
  returning: "This address had a trial before. Setting a date gives it another one.",
  trialConfirmBefore: "Change the trial end of ",
  trialMovesA: "Their content would be removed on ",
  trialMovesB: " instead, after three new warning mails. Warning mails already sent no longer count.",
  trialBackOn: "Their trial runs again: they can upload and publish, and their links work again.",
  nameFor: "Workspace name for ",
  nameHint: "1 to 80 characters. They see it on their Account page and in Mythicshot for Windows. It is never shown on a public page.",
  nameBad: "Write 1 to 80 characters.",
  renameTitle: "Rename the workspace?",
  renameWhat: "Their links do not change. They get a mail that says so. Mythicshot for Windows shows the new name the next time it checks in; a profile they named themselves keeps its own name.",
  userFor: "Username for ",
  userHint: "3 to 30 lowercase letters, digits and single hyphens, starting with a letter.",
  allowReserved: "Allow a name the site holds back, such as one with \"mythicshot\" in it",
  userShape: "Use 3 to 30 lowercase letters, digits and single hyphens, starting with a letter.",
  userReserved: "The site holds this name back. Tick the box below to give it anyway.",
  userTaken: "Another account has this name (hyphens do not count).",
  userTitle: "Change the username?",
  userWhat: "They still sign in with their email address. Their links do not change. They get a mail that says so. To delete this account later, you type the new name.",
  reservedWarn: "This name is held back for the site itself. Give it only to an account the site runs.",
  allowHintPlan: "Write a size such as 500 MB or 10 GB. Leave it empty for what their plan gives.",
  allowConfirm: "Change the storage allowance?",
  allowWhat: "An allowance set here wins over their plan's storage. Nothing is deleted if it is below what they use; their new uploads are refused until they are under it.",
  removalFirst: "Finish or undo the removal first.",
  paymentPending: "A payment is being confirmed for this workspace. Try again in a few minutes.",
  // The audit record's rows: who and what, as the mockup's wording has them; the five words for who acted (rework round 4, H1c) and " UTC" are UNAPPROVED wording.
  auditAdminSuffix: " (admin)",
  auditDeleted: "Deleted account",
  // UNAPPROVED wording (rework round 2, D6): beside a Before name the record altered.
  beforeCleaned: "(cleaned)",
  beforeWithheld: "(withheld)",
  beforeShortened: "(shortened)",
  beforeBlank: "(blank)",
  // UNAPPROVED wording (rework round 4, I2): the CSV part asked for, by the numbers of its first and last entry.
  csvAskedBefore: "Part asked for: ",
  csvAskedEntries: " entries, numbered ",
  csvAskedEntry: " entry, numbered ",
  csvAskedMiddle: " to ",
  csvAskedAfter: " in the record's own order.",
  csvLater: " Entries written later can be downloaded as a next part.",
  csvNoNewer: "No newer entries yet.",
  auditServer: "The site",
  auditVisitor: "A visitor",
  auditProvider: "Payment notice",
  auditApp: "A connected app",
  auditViaApp: " through a connected app",
  auditUtc: " UTC",
  auditWhatPlan: "Plan",
  auditWhatTrial: "Trial end",
  auditWhatName: "Workspace name",
  auditWhatUser: "Username",
  auditWhatAllow: "Storage allowance",
  auditWhatDisable: "Account disabled",
  auditWhatEnable: "Account enabled",
  auditWhatSignin: "Signed in",
  // The sentence under the record, true for the site: UNAPPROVED wording for two periods; the approved sentence's words for one.
  keepUnknown: "Entries cannot be changed or deleted from this page.",
  keepBefore: "Entries cannot be changed or deleted from this page. They are kept for ",
  keepAfter: ", also after an account is deleted.",
  keepAllBefore: "Entries cannot be changed or deleted from this page. Admin actions are kept for ",
  keepAllMiddle: " and the rest for ",
  twelveMonths: "12 months",
  yearsAfter: " years",
  oneAccount: "1 account",
  accounts: " accounts",
  dot: " · ",
  usedInAll: " used in all",
  standard: " · standard allowance ",
  noStandard: " · no standard allowance",
  admin: "Admin",
  over: "Over",
  none: "None",
  tours: "Tours",
  used: "Used",
  allowance: "Allowance",
  askTitle: "Storage allowance for ",
  usesBefore: "Uses ",
  usesAfter: " now.",
  hintSize: "Write a size such as 500 MB or 10 GB.",
  hintStandardBefore: " Leave it empty to use the standard allowance of ",
  hintStandardAfter: ".",
  hintNone: " Leave it empty for no allowance.",
  warnBefore: "That is less than this workspace uses. Nothing is deleted, but its new uploads are refused until it is under ",
  warnAfter: ".",
  // Proposed (review follow-up): an allowance exactly what is used, and an allowance of 0.
  warnEqualBefore: "That is exactly what this workspace uses. Nothing is deleted, but its new uploads are refused until it is under ",
  zero: "An allowance of 0 refuses every upload from this workspace.",
  badSize: "Write a size such as 500 MB or 10 GB.",
  saving: "Saving…",
  notFound: "Page not found",
  disabled: "Disabled",
  notReloaded: "The change was made, but the list could not be loaded again. Reload the page to see it.",
  // The invites set's mockups 1 to 4.
  more: "More",
  disable: "Disable",
  enable: "Enable",
  remove: "Delete",
  // Proposed: the tag of an account whose delete has started.
  deletingTag: "Deleting",
  // Proposed (migration 0047), not yet approved.
  removingContentTag: "Removing content",
  removingContent: "The billing sweep is removing this account's content. The account is kept and is active again when that is done.",
  staysDisabled: "The billing sweep is removing this account's content. The account is kept and stays disabled when that is done.",
  sending: "Sending…",
  invitedBefore: "An invite is on its way to ",
  invitedMiddle: ". The link works once and until ",
  invitedAfter: ".",
  hasAccount: "That address already has an account.",
  badEmail: "That does not look like an email address.",
  // Proposed in the brief, pinned here.
  mailOff: "This site cannot send mail, so nobody can be invited from here.",
  mailFailed: "The invite was saved, but the mail could not be sent. Press Resend to try again.",
  tooManyInvites: "There are 100 open invites already. Cancel one you no longer need first.",
  // Proposed: the rest after a 429, as the Connections page's.
  restBefore: "Too many invites in a short time. Try again in ",
  oneMinute: "1 minute.",
  minutes: " minutes.",
  // Proposed: a send whose answer was lost, when the list then shows the invite.
  lostSendAfter: " has an invite now, but the answer was lost on the way, so it is not known whether its mail went out. If it does not arrive, press Resend.",
  // Proposed: the phone's line under an invite's address.
  sentInLine: "sent ",
  untilInLine: "works until ",
  ranOut: "Ran out ",
  resend: "Resend",
  cancel: "Cancel",
  // Proposed wording, not in the mockup (its caption only describes Resend), pinned here.
  resentBefore: "A new invite is on its way to ",
  resentAfter: ". The earlier link no longer works.",
  // Proposed: a resend whose answer was lost, when the list then shows new dates; and an invite that is gone.
  lostResendAfter: " has a new link, so the earlier one no longer works, but the answer was lost on the way, so it is not known whether its mail went out. If it does not arrive, press Resend again.",
  inviteGone: "That invite is no longer open: it was used or cancelled meanwhile.",
  cancelBefore: "Cancel the invite to ",
  cancelAfter: "?",
  cancelling: "Cancelling…",
  disableBefore: 'Disable "',
  quoteAfter: '"?',
  fromNowOn: "From now on ",
  disableMiddle: " cannot sign in, Mythicshot on their computers cannot publish, and their ",
  // Proposed in the brief, pinned here: "their 1 tour", "their 3 tours", and "their tours" for none.
  oneTour: "1 tour",
  manyTours: " tours",
  allTours: "tours",
  disableEnd: " and every image and clip they shared stop being available to anyone. Nothing is deleted: enabling the account brings everything back.",
  disabling: "Disabling…",
  // Proposed: More's label while an enable runs.
  enabling: "Enabling…",
  enabledAfter: " is enabled again. Their tours and shared links work as before; they sign in again to use the dashboard.",
  // Proposed in the brief, pinned here; the enable's own_account is proposed.
  ownDisable: "You cannot disable your own account.",
  lastAdminDisable: "This is the last admin, so it cannot be disabled.",
  ownEnable: "You cannot enable your own account.",
  beingDeleted: "This account is being deleted and cannot be enabled.",
  deleteBefore: 'Delete "',
  deleteAfter: '" for good?',
  removeWarnBefore: "This cannot be undone. Their links stop working for everyone, and ",
  removeWarnAfter: " can be invited again as a new account.",
  typeUsername: "Type the username to confirm",
  // Proposed: the label for an account without a username.
  typeEmail: "Type the email address to confirm",
  deletingBefore: 'Deleting "',
  deletingAfter: '"…',
  filesBefore: "Removing files, ",
  filesOf: " of ",
  filesAfter: ". Keep this page open. If it is interrupted, open Delete again to finish.",
  // Proposed: the note after a delete, and the delete's refusals (not_disabled's and site_owner's are the brief's).
  deletedAfter: " was deleted.",
  mismatch: "That does not match. Type it exactly as it is shown in the list.",
  notDisabled: "Disable the account first.",
  siteOwner: "This account set the site up and cannot be deleted.",
  sharedWorkspace: "Another account belongs to this workspace, so it cannot be deleted.",
  lastAdminDelete: "This is the last admin, so it cannot be deleted.",
  ownDelete: "You cannot delete your own account.",
  // Proposed in the review: the loop reached its call limit.
  tooLong: "This is taking longer than expected. Open Delete again to carry on.",
  // The invites set's mockup 1: the day the account was made.
  joined: "Joined",
  terms: "Terms",
  notYet: "Not yet",
  // New (review L5): an agreement to an older version, under "Not yet".
  agreedToBefore: "Agreed to ",
  agreedToMiddle: " on ",
  // Plan 7c's approved mockup: the scheduled jobs card, its notes, its list and its Change dialog, in parts.
  jobMonitor: "Monitor",
  jobBilling: "Billing sweep",
  jobStorage: "Storage sweep",
  jobTrim: "Audit trim",
  jobDirect: "Upload clean-up",
  theBilling: "The billing sweep",
  theStorage: "The storage sweep",
  theTrim: "The audit trim",
  whatMonitor: "Checks the service and mails you when something is wrong",
  whatBilling: "Warnings and removals after a subscription ends",
  whatStorage: "Mails a workspace when its storage is nearly full",
  whatTrim: "Removes audit records past their keeping time",
  whatDirect: "Removes parts of uploads that were never finished",
  offBilling: "While it is off, no warnings go out and nothing is removed.",
  pausedTrim: ", so old audit records are not being removed.",
  allRunning: "All running",
  late: " late",
  failed: " failed",
  paused: " paused",
  lateMiddle: " should have run at ",
  lateEnd: " and has not. It is tried again every 15 minutes. If it stays late, the next monitor mail says so.",
  failedMiddle: " stopped with an error at ",
  failedEnd: ", or you can run it now.",
  tomorrowWord: "tomorrow",
  isPaused: " is paused",
  pausedEnd: " The monitor mail reminds you once a week while a job is paused.",
  everyFifteen: "Every 15 minutes",
  everyHour: "Every hour",
  everySix: "Every 6 hours",
  everyTwelve: "Every 12 hours",
  everyDay: "Every day",
  dayAt: " at ",
  pausedTag: "Paused",
  sinceBefore: "Since ",
  byMiddle: ", by ",
  failedTag: "Failed",
  lateBy: "Late by ",
  minutesAgo: " minutes ago",
  inBefore: "In ",
  inAfter: " minutes",
  hoursWord: " hours",
  today: "Today, ",
  yesterday: "Yesterday, ",
  tomorrow: "Tomorrow, ",
  comma: ", ",
  tryingAgainIn: "Trying again in ",
  notWhilePaused: "Not while paused",
  change: "Change",
  turnOn: "Turn on",
  runNow: "Run now",
  hidePast: "Hide past runs",
  on: "On",
  allChecksPassed: "All checks passed",
  nothingToDo: "Nothing to do",
  warningSent: "1 warning sent",
  warningsSent: " warnings sent",
  nothingRemoved: ", nothing removed",
  filesRemoved: "1 workspace's files removed",
  recordsRemoved: " records removed",
  partsRemoved: " parts removed",
  // Proposed (Plan 7c), not in the mockup: the notes and off sentences of the jobs it shows no example of, the other
  // choices' names, the run summaries it has no example of, Running, Trial run and Did not finish, what Run now and a
  // trial run say, the failed note without its second sentence, and the start and stopped-timer lines (rework round).
  theMonitor: "The monitor",
  theDirect: "The upload clean-up",
  offStorage: "While it is off, no low storage mails go out.",
  offTrim: "While it is off, old audit records are not removed.",
  offDirect: "While it is off, unfinished parts of uploads are not removed.",
  pausedBilling: ", so no warnings go out and nothing is removed.",
  pausedStorage: ", so no low storage mails go out.",
  pausedDirect: ", so unfinished parts of uploads are not being removed.",
  failedAgain: ". It runs again ",
  atWord: "at ",
  everyThirty: "Every 30 minutes",
  everyThree: "Every 3 hours",
  fromTime: " from ",
  runningTag: "Running",
  trialTag: "Trial run",
  minuteAgo: "1 minute ago",
  inMinute: "In 1 minute",
  spanOneMinute: "1 minute",
  minutesWord: " minutes",
  oneHour: "1 hour",
  runningNow: "Running now",
  noRuns: "No runs yet.",
  off: "Off",
  asking: "Asking…",
  queuedRunBefore: "Run now is queued: it starts at the next tick, ",
  queuedTrialBefore: "The trial run is queued: it runs at the next tick, ",
  queuedEnd: ", within 15 minutes. Its result shows under Past runs.",
  checkFailed: "1 check failed",
  checksFailed: " checks failed",
  checkWarns: "1 check needs a look",
  checksWarn: " checks need a look",
  alreadyRunning: "Already running",
  filesRemovedMany: " workspaces' files removed",
  billingOff: "Billing is off",
  runMailOff: "Mail is off",
  wouldWarn: "Would send 1 warning",
  wouldWarnMany: " warnings would be sent",
  wouldRemoveOne: "1 workspace's files would be removed",
  wouldRemoveMany: " workspaces' files would be removed",
  mailSent: "1 mail sent",
  mailsSent: " mails sent",
  wouldMail: "Would send 1 mail",
  wouldMails: " mails would be sent",
  recordRemoved: "1 record removed",
  wouldRecord: "Would remove 1 record",
  wouldRecords: " records would be removed",
  trimOff: "Off in the settings, so nothing was removed",
  trimRefused: "Stopped by a safety limit; see the audit-trim lines in the log",
  partRemoved: "1 part removed",
  wouldPart: "Would remove 1 part",
  wouldParts: " parts would be removed",
  notSentWarnOne: "1 warning not sent, tried again next time",
  notSentWarnMany: " warnings not sent, tried again next time",
  waitWarnOne: "1 warning waits for the next run",
  waitWarnMany: " warnings wait for the next run",
  removalStartedOne: "1 removal started",
  removalStartedMany: " removals started",
  inProgressOne: "1 removal still in progress",
  inProgressMany: " removals still in progress",
  stoppedOne: "1 removal stopped for you to look at",
  stoppedMany: " removals stopped for you to look at",
  removalOffOne: "1 removal waits: removal is switched off",
  removalOffMany: " removals wait: removal is switched off",
  warnUnconfirmedOne: "1 warning never confirmed",
  warnUnconfirmedMany: " warnings never confirmed",
  heldOne: "1 removal held back",
  heldMany: " removals held back",
  cappedOne: "1 left over this run's cap",
  cappedMany: " left over this run's cap",
  mailNotSentOne: "1 mail not sent, tried again next time",
  mailNotSentMany: " mails not sent, tried again next time",
  mailWaitOne: "1 mail waits for the next run",
  mailWaitMany: " mails wait for the next run",
  unconfirmedOne: "1 mail never confirmed",
  unconfirmedMany: " mails never confirmed",
  partFailedOne: "1 part could not be removed, tried again next time",
  partFailedMany: " parts could not be removed, tried again next time",
  monitorNotSentOne: "1 monitor mail not sent",
  monitorNotSentMany: " monitor mails not sent",
  trimBadSetting: "Could not run: AUDIT_KEEP_DAYS cannot be used",
  // UNAPPROVED wording: the same sentence for the admin rows' setting.
  trimBadAdminSetting: "Could not run: AUDIT_ADMIN_KEEP_DAYS cannot be used",
  trimNoRoom: "Could not run: too little of its call budget was left; it goes on at the next tick",
  didNotFinish: "Did not finish",
  noTick: "The timer has not ticked twice yet. Add the timer, wait for two ticks, then start.",
  timerBefore: "The timer has not ticked since ",
  timerAfter: ". Nothing runs until it does.",
  starting: "Starting…",
  moreNext: "; it goes on at the next tick",
  restJobs: "Too many changes in a short time. Try again in ",
};

/** The strings with a space in the script that are not words for a person: class names and lists of ids. */
const CLASS_NAMES = ["accounts", "accounts no-terms", "select, input", "btn danger", "btn sm ", "edit-allowance", "edit-account", "edit-plan", "edit-trial", "edit-name", "edit-username", "btn sm quiet", "btn sm danger", "tag warn", "tag ok", "btn sm", "two left", "n tours", "n used", "n allowance", "mini over", "allow-warn allow-message", "allow-hint allow-message", "d name", "ws name", "t name", "d narrow-only", "note plain", "delete-text delete-warn"];

/** A script's TEXT object, read from the script's own text. */
function scriptText(js: string): Record<string, string> {
  const block = /\n {2}var TEXT = \{\n([\s\S]*?)\n {2}\};\n/.exec(js);
  expect(block, "the script keeps its words in one TEXT object").not.toBeNull();
  const out: Record<string, string> = {};
  for (const line of block![1].split("\n")) {
    const m = /^ {4}([a-zA-Z]+): ("(?:[^"\\]|\\.)*"|'[^'\\]*'),$/.exec(line);
    expect(m, `a line of TEXT: ${line}`).not.toBeNull();
    out[m![1]] = m![2].startsWith("'") ? m![2].slice(1, -1) : JSON.parse(m![2]);
  }
  return out;
}

/** Every quoted string in a script outside its comments, unescaped. */
function scriptStrings(script: string): string[] {
  const js = script
    .split("\n")
    .filter((l) => !l.trim().startsWith("//"))
    .join("\n");
  return [
    ...[...js.matchAll(/"(?:[^"\\\n]|\\.)*"/g)].map((m) => JSON.parse(m[0]) as string),
    ...[...js.matchAll(/'[^'\\\n]*'/g)].map((m) => m[0].slice(1, -1)),
  ];
}

describe("the Admin page and its script", () => {
  it("each answers with the sign-in pages' headers, makes no database or storage call, and is in the dashboard's routes", async () => {
    const one = await makeDeps();
    const two = await makeDeps({ hosts: HOSTS });
    for (const s of ALL) {
      for (const [deps, origin] of [[one.deps, "https://any.example.org"], [one.deps, "http://localhost:3000"], [two.deps, APP]] as const) {
        const r = await send(deps, "GET", s.path, { origin });
        expect(r.status, `${origin} ${s.path}`).toBe(200);
        expect(r.text, s.path).toBe(s.body);
        expect(Object.fromEntries(r.headers.entries()), s.path).toEqual({ ...SECURITY, "content-type": s.type });
        expect(r.calls, `${s.path}: database and storage calls`).toBe(0);
      }
      const head = await send(two.deps, "HEAD", s.path, { origin: APP });
      expect([head.status, head.bytes.length, head.headers.get("content-security-policy"), head.calls], s.path).toEqual([200, 0, POLICY, 0]);
    }
    const entry = DASH_PAGES.find((p) => p.path === "/admin");
    expect(entry && [entry.path, entry.html, entry.script.path, entry.script.body]).toEqual(["/admin", ADMIN_HTML, "/dash/admin.js", ADMIN_JS]);
    expect(DASH_PAGES.filter((p) => p.path === "/admin" || p.script.path === "/dash/admin.js")).toHaveLength(1);
  });

  it("the page is the same for nobody, a member, an admin and a token, and holds nothing about anyone", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const admin = await signedIn(deps, { admin: true, username: "admincheck-owner" });
    const member = await signedIn(deps, { username: "admincheck-member" });
    const secrets = [admin.email, member.email, "admincheck-owner", "admincheck-member", admin.userId, member.userId, admin.workspaceId, member.workspaceId, admin.token, member.token, admin.secret, member.secret, admin.sessionId, admin.csrf, member.csrf];
    for (const s of ALL) {
      const nobody = await send(deps, "GET", s.path, { origin: APP });
      const answers = [
        await send(deps, "GET", s.path, { origin: APP, headers: { cookie: admin.cookie, "user-agent": BROWSER } }),
        await send(deps, "GET", s.path, { origin: APP, headers: { cookie: member.cookie, "user-agent": BROWSER } }),
        await send(deps, "GET", s.path, { origin: APP, token: admin.token }),
      ];
      for (const r of [nobody, ...answers]) {
        expect(seen(r), s.path).toEqual(seen(nobody));
        expect(r.calls, s.path).toBe(0);
        expect(r.headers.get("set-cookie"), s.path).toBeNull();
        for (const secret of secrets) expect(r.text, `${s.path} holds ${secret}`).not.toContain(secret);
      }
    }
    // The admin screen is hidden in the document; only the script shows it, after the session says admin.
    const doc = new FakeDocument(ADMIN_HTML);
    expect(doc.getElementById("admin")!.hidden).toBe(true);
    expect(doc.getElementById("missing")!.hidden).toBe(true);
    expect(doc.getElementById("allow-dialog")!.hidden).toBe(true);
    expect(doc.getElementById("tab-admin")!.hidden).toBe(true);
    expect(doc.getElementById("tab-admin")!.getAttribute("aria-current")).toBe("page");
  });

  it("answers on the app address only: the tours address refuses it, an unknown address is misdirected", async () => {
    const two = await makeDeps({ hosts: HOSTS });
    await seedAccount(two.deps, { admin: true, username: "admincheck-admin" });
    const viewer = await signedIn(two.deps, { admin: false, username: "admincheck-viewer" });
    for (const s of ALL) {
      expect(HOST_RULES[`GET ${s.path}`], s.path).toBe("app");
      for (const headers of [{}, { cookie: viewer.cookie }] as Record<string, string>[]) {
        const onTours = await send(two.deps, "GET", s.path, { origin: TOURS, headers });
        expect([onTours.status, onTours.text, onTours.calls, onTours.headers.get("location")], `tours ${s.path}`).toEqual([404, NOT_FOUND, 0, null]);
      }
      const unknown = await send(two.deps, "GET", s.path, { origin: UNKNOWN });
      expect([unknown.status, unknown.bytes.length, unknown.calls], `unknown ${s.path}`).toEqual([421, 0, 0]);
      expect(UNDOCUMENTED_ROUTES[`GET ${s.path}`]?.length ?? 0, s.path).toBeGreaterThan(10);
    }
  });

  it("the wording is mockups 9 and 10's own, and the invites set's mockups 1 to 4", () => {
    const doc = new FakeDocument(ADMIN_HTML);
    expect(textNodes(doc.body)).toEqual(ADMIN_WORDING);
    expect(textNodes(doc.head)).toEqual(["Admin"]);
    // The one placeholder is the invite field's, mockup 1's example address.
    for (const e of doc.body.all()) for (const name of ["aria-label", "title", "alt"]) expect(e.hasAttribute(name) && !isBrandMarkAlt(e, name), `<${e.tagName} ${name}>`).toBe(false);
    expect(doc.body.all().filter((e) => e.hasAttribute("placeholder")).map((e) => [e.id, e.getAttribute("placeholder")])).toEqual([["invite-email", "name@example.com"]]);
    expect(scriptText(ADMIN_JS)).toEqual(ADMIN_TEXT);
    const words = new Set(Object.values(ADMIN_TEXT));
    const sentences = scriptStrings(ADMIN_JS).filter((t) => /[a-z]/i.test(t) && /\s/.test(t) && t !== "use strict");
    for (const t of sentences) expect(words.has(t) || CLASS_NAMES.includes(t), `a text outside TEXT: ${JSON.stringify(t)}`).toBe(true);
    // The sentences of mockups 9 and 10, put together from their parts.
    const T = ADMIN_TEXT;
    expect("3" + T.accounts + T.dot + "6.6 GB" + T.usedInAll + T.standard + "5 GB").toBe("3 accounts · 6.6 GB used in all · standard allowance 5 GB");
    expect(T.oneAccount + T.dot + "0 bytes" + T.usedInAll + T.noStandard).toBe("1 account · 0 bytes used in all · no standard allowance");
    expect(T.askTitle + "Harbor Studio").toBe("Storage allowance for Harbor Studio");
    expect(T.usesBefore + "5.3 GB" + T.usesAfter).toBe("Uses 5.3 GB now.");
    expect(T.hintSize + T.hintStandardBefore + "5 GB" + T.hintStandardAfter).toBe("Write a size such as 500 MB or 10 GB. Leave it empty to use the standard allowance of 5 GB.");
    expect(T.hintSize + T.hintNone).toBe("Write a size such as 500 MB or 10 GB. Leave it empty for no allowance.");
    expect(T.warnBefore + "2 GB" + T.warnAfter).toBe("That is less than this workspace uses. Nothing is deleted, but its new uploads are refused until it is under 2 GB.");
    // The sentences of the invites set's mockups 1 to 4, put together from their parts.
    expect(T.invitedBefore + "mara@example.com" + T.invitedMiddle + "27 Nov 2026" + T.invitedAfter).toBe("An invite is on its way to mara@example.com. The link works once and until 27 Nov 2026.");
    expect(T.ranOut + "19 Nov").toBe("Ran out 19 Nov");
    expect(T.cancelBefore + "mara@example.com" + T.cancelAfter).toBe("Cancel the invite to mara@example.com?");
    // Proposed wording (not in the mockups), put together from its parts.
    expect(T.resentBefore + "mara@example.com" + T.resentAfter).toBe("A new invite is on its way to mara@example.com. The earlier link no longer works.");
    // Mockups 3 and 4 again.
    expect(T.disableBefore + "tess" + T.quoteAfter).toBe('Disable "tess"?');
    expect(T.fromNowOn + "tess" + T.disableMiddle + "3" + T.manyTours + T.disableEnd).toBe(
      "From now on tess cannot sign in, Mythicshot on their computers cannot publish, and their 3 tours and every image and clip they shared stop being available to anyone. Nothing is deleted: enabling the account brings everything back.",
    );
    expect(T.fromNowOn + "tess" + T.disableMiddle + T.oneTour + T.disableEnd).toContain("and their 1 tour and every image");
    expect(T.fromNowOn + "tess" + T.disableMiddle + T.allTours + T.disableEnd).toContain("and their tours and every image");
    expect("tess" + T.enabledAfter).toBe("tess is enabled again. Their tours and shared links work as before; they sign in again to use the dashboard.");
    expect(T.deleteBefore + "rook" + T.deleteAfter).toBe('Delete "rook" for good?');
    expect(T.removeWarnBefore + "rook@example.com" + T.removeWarnAfter).toBe("This cannot be undone. Their links stop working for everyone, and rook@example.com can be invited again as a new account.");
    expect(T.deletingBefore + "rook" + T.deletingAfter).toBe('Deleting "rook"…');
    expect(T.filesBefore + "240" + T.filesOf + "400" + T.filesAfter).toBe("Removing files, 240 of 400. Keep this page open. If it is interrupted, open Delete again to finish.");
    expect(T.restBefore + "60" + T.minutes).toBe("Too many invites in a short time. Try again in 60 minutes.");
    // The failure sentences are the shared script's approved ones; the page has none of its own.
    expect(ADMIN_JS).toContain("Dash.failure(");
    expect(ADMIN_JS).not.toMatch(/Something went wrong|Too many requests/);
    // Text only through textContent; no confirm().
    for (const api of ["innerHTML", "outerHTML", "insertAdjacentHTML", "document.write", "createContextualFragment", "DOMParser", "srcdoc", "confirm(", "alert(", "prompt("]) expect(ADMIN_JS, api).not.toContain(api);
  });

  it("the page loads nothing from another origin and carries no inline script, style or handler", () => {
    const doc = new FakeDocument(withoutSourceLine(ADMIN_HTML));
    const all = doc.root.all();
    expect(all.filter((e) => e.tagName === "script").map((e) => [e.getAttribute("src"), e.hasAttribute("defer"), e.textContent])).toEqual([
      ["/dash/theme.js", false, ""],
      ["/dash/dash.js", true, ""],
      ["/dash/admin.js", true, ""],
    ]);
    expect(all.filter((e) => e.tagName === "link").map((e) => [e.getAttribute("rel"), e.getAttribute("href")])).toEqual([["icon", "/favicon.ico"], ["icon", "/favicon.svg"], ["stylesheet", "/dash/dash.css"]]);
    expect(all.filter((e) => e.tagName === "style")).toEqual([]);
    for (const e of all) {
      for (const [name, value] of e.attrs) {
        expect(name === "style" || name.startsWith("on"), `<${e.tagName} ${name}>`).toBe(false);
        if (["src", "href", "action", "formaction", "srcset", "poster", "data"].includes(name)) expect(value, name).toMatch(/^\/(?!\/)/);
      }
    }
    expect(withoutSourceLine(ADMIN_HTML)).not.toMatch(/https?:|\/\//i);
    expect(all.filter((e) => e.tagName === "form")).toEqual([]);
    // The script sets no style or handler attribute; the one style it touches is a bar's width, through the CSSOM.
    expect(ADMIN_JS).not.toMatch(/setAttribute\("(?:style|on[a-z]+|src|srcdoc|href)"/);
    expect(ADMIN_JS).not.toMatch(/\.on[a-z]+\s*=/);
    expect([...ADMIN_JS.matchAll(/\.style\b[^;]*/g)].map((m) => m[0])).toEqual(['.style.width = width + "%"', '.style.width = share + "%"']);
    expect(DASH_CSS.replace(MANROPE_FACE, "").replace(CHOSEN_WORDMARK_CSS, "")).not.toMatch(/url\(|@import|https?:|\/\/|expression\(/i);
  });

  it("the script keeps to this site and to the admin routes, and a member's page asks for nothing of them", () => {
    expect(ADMIN_JS).not.toMatch(/\bfetch\(/);
    expect(ADMIN_JS).not.toMatch(/csrf/i);
    // Every request, by method and path.
    const requests = [...ADMIN_JS.matchAll(/\bapi\("([A-Z]+)", ([^,)]*)/g)].map((m) => `${m[1]} ${m[2]}`);
    expect(requests.sort()).toEqual(
      [
        'GET "/api/v1/admin/summary"',
        // One workspace's page (src/dash/admin-workspace.ts): its read, and its edits, each a PUT of its own path.
        "GET WORKSPACES + encodeURIComponent(ws",
        "PUT path",
        "GET path",
        "PATCH WORKSPACES + encodeURIComponent(id",
        "GET INVITES",
        "POST INVITES",
        'POST INVITES + "/" + encodeURIComponent(v.id',
        'DELETE INVITES + "/" + encodeURIComponent(v.id',
        'POST ACCOUNTS + "/" + encodeURIComponent(d.id',
        'POST ACCOUNTS + "/" + encodeURIComponent(a.id',
        'GET ACCOUNTS + "/" + encodeURIComponent(a.id',
        "DELETE path",
        "GET JOBS",
        'PATCH JOBS + "/" + encodeURIComponent(j.job',
        'PATCH JOBS + "/" + encodeURIComponent(j.job',
        'POST JOBS + "/" + encodeURIComponent(j.job',
        'GET JOBS + "/" + encodeURIComponent(j.job',
        'POST JOBS + "/start"',
        // The audit record's read (src/dash/admin-workspace.ts), for both cards; its CSV file is a plain download (Dash.saveFile).
        "GET AUDIT + auditQuery(parts",
        // The plan of a CSV part, from the start or after the part before (rework round 4, I1).
        'GET AUDIT + query + "&csv_part=1" + (after !== null ? "&after=" + encodeURIComponent(after',
      ].sort(),
    );
    expect(ADMIN_JS).toContain('var ACCOUNTS = "/api/v1/admin/accounts";');
    expect(ADMIN_JS).toContain('var WORKSPACES = "/api/v1/admin/workspaces/";');
    expect(ADMIN_JS).toContain('var INVITES = "/api/v1/admin/invites";');
    // The scheduled jobs card: a job's name goes into a path only when it is one of the five.
    expect(ADMIN_JS).toContain('var JOBS = "/api/v1/admin/jobs";');
    expect(ADMIN_JS).toContain('var JOB_NAMES = ["monitor", "billing-sweep", "storage-sweep", "audit-trim", "direct-sweep"];');
    expect(ADMIN_JS).toContain("return j !== null && typeof j === \"object\" && JOB_NAMES.indexOf(j.job) !== -1");
    expect(ADMIN_JS).toContain('var path = after === null ? ACCOUNTS : ACCOUNTS + "?after=" + encodeURIComponent(after);');
    // Each request with its whole path and its body, as written.
    for (const line of [
      'Dash.api("POST", INVITES, { email: v })',
      'Dash.api("POST", INVITES + "/" + encodeURIComponent(v.id) + "/resend")',
      'Dash.api("DELETE", INVITES + "/" + encodeURIComponent(v.id))',
      'Dash.api("POST", ACCOUNTS + "/" + encodeURIComponent(d.id) + "/disable")',
      'Dash.api("POST", ACCOUNTS + "/" + encodeURIComponent(a.id) + "/enable")',
      'Dash.api("GET", ACCOUNTS + "/" + encodeURIComponent(a.id) + "/removal")',
      'var path = ACCOUNTS + "/" + encodeURIComponent(r.id);',
      'Dash.api("DELETE", path, { username: r.expected })',
    ]) expect(ADMIN_JS, line).toContain(line);
    // An address goes only into a body: "email" is never part of a path.
    expect(ADMIN_JS).not.toMatch(/(?:INVITES|ACCOUNTS) \+[^;]*email/);
    // The ids that go into an address are checked first, each against the API's shape.
    expect(ADMIN_JS).toContain("var USER_ID = /^usr_[0-9a-f]{24}$/;");
    expect(ADMIN_JS).toContain("var WORKSPACE_ID = /^ws_[0-9a-f]{24}$/;");
    expect(ADMIN_JS).toContain("var INVITE_ID = /^inv_[0-9a-f]{24}$/;");
    expect(ADMIN_JS).toContain("if (!free() || blocked() || !INVITE_ID.test(v.id)) return;");
    expect(ADMIN_JS).toContain("if (!free() || !INVITE_ID.test(v.id)) return;");
    expect(ADMIN_JS.match(/if \(!free\(\) \|\| !USER_ID\.test\(a\.id\)\) return;/g)).toHaveLength(3);
    expect(ADMIN_JS).toContain("return list.filter(function (a) { return a !== null && typeof a === \"object\" && typeof a.workspace_id === \"string\" && WORKSPACE_ID.test(a.workspace_id)");
    expect(ADMIN_JS).toContain("var own = me === null || a.id === me || !USER_ID.test(a.id);");
    // Nothing is asked of the admin routes before the session says admin.
    expect(ADMIN_JS).toContain("if (who.admin !== true) { notFound(); return; }");
    // Nothing is stored, no cookie is touched, and leaving the page goes only to /signin, through the shared script.
    const forbidden = ["localStorage", "sessionStorage", "indexedDB", "cookie", "cookieStore", "caches", "postMessage", "window.name", "pushState", "replaceState", "location", "sendBeacon", "XMLHttpRequest", "WebSocket", "EventSource", "import(", "eval(", "Function(", "console.", "window.open", "setInterval(", "document.referrer", "navigator."];
    for (const api of forbidden) expect(ADMIN_JS, api).not.toContain(api);
    // The two timers: the pause between a delete's calls, and the end of the rest after a 429.
    expect(ADMIN_JS.match(/setTimeout\(/g)).toHaveLength(2);
    // A delete's loop is bounded twice over: misses in a row, and calls in all (a count too
    // large to run in a test, so pinned by its text; the misses are run in test/node-dash-admin-actions.test.ts).
    for (const line of [
      "var MAX_MISSES = 3;",
      "var MAX_ROUNDS = 5000;",
      "return rounds < MAX_ROUNDS ? pause(PAUSE_MS).then(sendUnlessLeft) : finish(null, false, true);",
      "if (again && rounds >= MAX_ROUNDS) return finish(res, false, true);",
      "if (misses < MAX_MISSES) return pause(MISS_PAUSES_MS[misses - 1]).then(sendUnlessLeft);",
      // Reaching the call limit ends with its own sentence.
      "deleteQ.say(tooLong ? TEXT.tooLong : refusalOf(\"delete\", res));",
      // Leaving the page stops the loop: checked before every send and after every pause.
      'addEventListener("pagehide", function () { pageLeft = true; });',
      "if (pageLeft) return finish(null, false, false);",
      "return pageLeft ? finish(null, false, false) : send();",
    ]) expect(ADMIN_JS, line).toContain(line);
    expect(ADMIN_TEXT.tooLong).toBe("This is taking longer than expected. Open Delete again to carry on.");
    // The one listener on the window, and nothing else of it.
    expect(ADMIN_JS.match(/\baddEventListener\("pagehide"/g)).toHaveLength(1);
    // No other page serves, loads or names the Admin page's script.
    for (const p of DASH_PAGES.filter((x) => x.path !== "/admin")) {
      expect(p.html, p.path).not.toContain("/dash/admin.js");
      expect(p.script.body, p.path).not.toContain("admin.js");
    }
    expect(DASH_JS).not.toContain("admin.js");
    // The one link in the page leads back to Tours (the source line at its foot and the account menu in the bar are the same on every page).
    const links = new FakeDocument(ADMIN_HTML).body.all().filter((e) => e.tagName === "a" && e.parent?.tagName !== "nav" && !inSourceLine(e) && e.getAttribute("role") !== "menuitem");
    expect(links.map((a) => [a.getAttribute("href"), a.textContent])).toEqual([["/tours", "Back to Tours"]]);
  });

  it("the size parser's rule: digits with at most one decimal part, then B, byte(s), KB, MB or GB in any case, 1024 to the next unit", () => {
    expect(ADMIN_JS).toContain(SIZE_JS);
    expect(SIZE_JS).toContain("var SIZE = /^([0-9]+)(?:\\.([0-9]+))?\\s*(b|bytes?|kb|mb|gb)?$/i;");
    expect(SIZE_JS).toContain('var UNITS = { b: 1, byte: 1, bytes: 1, kb: 1024, mb: 1048576, gb: 1073741824 };');
    expect(SIZE_JS).toContain("var MAX_BYTES = 9007199254740991;");
    // Rounded exactly, on whole numbers: no floating point anywhere (review follow-up B6).
    expect(SIZE_JS).toContain("BigInt(");
    expect(SIZE_JS).not.toMatch(/Math\.round|parseFloat|Number\(m\[/);
  });

  it("the page is usable with the keyboard and a screen reader, and its table becomes blocks on a phone", () => {
    const doc = new FakeDocument(ADMIN_HTML);
    const all = doc.root.all();
    for (const b of all.filter((e) => e.tagName === "button")) expect(b.getAttribute("type"), `#${b.id}`).toBe("button");
    const messages = all.filter((e) => /\b(?:message|load)\b/.test(e.className) && e.parent?.tagName !== "noscript");
    expect(messages.map((m) => m.id).sort()).toEqual(["admin-message", "allow-message", "cancel-message", "dash-load", "delete-message", "detail-message", "disable-message", "ed-message", "invite-message", "invites-message", "job-message", "jobs-message", "audit-message", "site-audit-message"].sort());
    for (const m of messages) expect([m.getAttribute("role"), m.getAttribute("aria-live")], `#${m.id}`).toEqual(["status", "polite"]);
    // A message line takes no room until it has a message; nor does a note.
    for (const m of messages.filter((e) => e.id !== "dash-load")) expect(m.hidden, `#${m.id}`).toBe(true);
    const notes = all.filter((e) => /\bnote\b/.test(e.className));
    expect(notes.map((n) => n.id)).toEqual(["invite-note", "invites-note", "admin-note", "detail-note"]);
    for (const n of notes) expect([n.getAttribute("role"), n.getAttribute("aria-live"), n.hidden], `#${n.id}`).toEqual(["status", "polite", true]);
    // The page behind a question, made inert while it is open: the bar and the admin screen.
    expect(ADMIN_JS).toContain('var BEHIND = ["dash-top", "admin"];');
    for (const h of all.filter((e) => e.tagName === "h1" || e.tagName === "h2")) expect(h.getAttribute("tabindex"), `#${h.id}`).toBe("-1");
    const dialogs = all.filter((e) => e.getAttribute("role") === "dialog" || e.getAttribute("role") === "alertdialog");
    expect(dialogs.map((d) => [d.id, d.getAttribute("role"), d.getAttribute("aria-modal"), d.getAttribute("aria-labelledby"), d.getAttribute("aria-describedby")])).toEqual([
      ["allow-box", "dialog", "true", "allow-title", "allow-uses"],
      ["cancel-box", "alertdialog", "true", "cancel-title", "cancel-text"],
      ["disable-box", "alertdialog", "true", "disable-title", "disable-text disable-warn"],
      ["delete-box", "alertdialog", "true", "delete-title", "delete-text delete-warn"],
      ["edit-box", "dialog", "true", "ed-title", "ed-body"],
      ["job-box", "dialog", "true", "job-title", "job-what"],
    ]);
    const input = doc.getElementById("allow-input")!;
    expect([input.tagName, input.getAttribute("type"), input.getAttribute("autocomplete"), input.getAttribute("spellcheck"), input.getAttribute("aria-describedby")]).toEqual(["input", "text", "off", "false", "allow-hint allow-message"]);
    // The invite field: an email field the browser offers nothing for, named for a screen reader.
    const email = doc.getElementById("invite-email")!;
    expect([email.getAttribute("type"), email.getAttribute("autocomplete"), email.getAttribute("spellcheck"), email.getAttribute("maxlength"), email.getAttribute("aria-describedby")]).toEqual(["email", "off", "false", "254", "invite-text invite-message"]);
    const typed = doc.getElementById("delete-input")!;
    expect([typed.getAttribute("type"), typed.getAttribute("autocomplete"), typed.getAttribute("autocapitalize"), typed.getAttribute("spellcheck")]).toEqual(["text", "off", "off", "false"]);
    // The empty headers have names a screen reader reads and the eye does not see.
    expect(all.filter((e) => e.tagName === "th").map((th) => th.textContent)).toEqual(["Address", "Sent", "Works until", "Actions", "Account", "Workspace", "Plan", "Tours", "Share", "Used", "Allowance", "Joined", "Terms", "Actions", "When", "Who", "What", "Before", "After", "Job", "Runs", "Last run", "Next run", "Actions", "When", "Who", "What", "Before", "After"]);
    for (const name of ["Share", "Actions", "Email address"]) for (const e of all.filter((x) => (x.tagName === "span" || x.tagName === "label") && x.textContent === name)) expect(e.className, name).toBe("vh");
    expect(all.filter((e) => e.tagName === "label").map((l) => l.getAttribute("for"))).toEqual(["invite-email", "site-audit-filter", "audit-filter", "allow-input", "delete-input", "job-on", "job-often", "job-at"]);
    // The scheduled job's On and Off: a real checkbox announced as a switch, inside its label.
    const on = doc.getElementById("job-on")!;
    expect([on.tagName, on.getAttribute("type"), on.getAttribute("role"), on.parent?.tagName]).toEqual(["input", "checkbox", "switch", "label"]);
    // Every element the script looks up by id is on the page.
    const ids = new Set(all.map((e) => e.id));
    const asked = [...ADMIN_JS.matchAll(/\$\("([a-z-]+)"\)/g)].map((m) => m[1]);
    expect(asked.length).toBeGreaterThan(10);
    for (const id of asked) expect(ids.has(id), `#${id}`).toBe(true);
    // The Admin page's own styles, after the shared ones: the small bar, the warning, and blocks on a phone.
    const own = DASH_CSS.slice(DASH_CSS.indexOf("/* The Admin page. */"));
    expect(DASH_CSS.indexOf("/* The Admin page. */")).toBeGreaterThan(DASH_CSS.indexOf("/* The Tours page. */"));
    expect(own).toContain(".accounts .mini { min-width: 80px; }");
    expect(own).toContain(".accounts .mini.over i { background: var(--caution-border); }");
    // A caution: an orange box with an edge and a warning sign, shared by every page.
    expect(DASH_CSS).toContain(".warn-box, .over-box { position: relative; padding: 10px 12px 10px 40px; border: 1px solid var(--caution-border); border-radius: var(--radius-md); background: var(--caution-tint); color: var(--caution-text);");
    const phone = [...own.matchAll(/@media \(max-width: 720px\) \{\n([\s\S]*?)\n\}/g)].map((m) => m[1]).join("\n");
    expect(phone).toContain(".accounts, .accounts tbody, .accounts tr, .accounts td { display: block; }");
    expect(phone).toContain(".accounts thead { display: none; }");
    expect(phone).toContain(".accounts td[data-label]::before { content: attr(data-label); ");
    // Invites become cards on a phone: the address, the line with the dates (or the tag), the buttons under them.
    expect(phone).toContain(".invites, .invites tbody, .invites tr, .invites td { display: block; }");
    expect(phone).toContain(".invites thead, .invites td.when { display: none; }");
    expect(phone).toContain(".invites td.acts-cell { margin-top: 8px; }");
    // A long question scrolls inside the screen.
    expect(own).toContain("#cancel-box, #disable-box, #delete-box { max-height: 100%; overflow-y: auto; }");
    expect(own).toContain("#job-box { max-height: 100%; overflow-y: auto; }");
    // The jobs table keeps to the screen on a phone: its Next run column goes, and its buttons wrap.
    expect(phone).toContain(".jobs th:nth-child(4), .jobs td:nth-child(4) { display: none; }");
    expect(DASH_CSS).not.toMatch(/overflow-x|100vw/);
  });
});
