// The dashboard's billing screens (0.1.57, Plan 2l), served only on a site with billing switched
// on (src/dash/routes.ts registers them only then; without the settings each is the app's own
// 404 and no page, script or request of billing exists). Every sentence is from the approved
// mockups (Files/Mythicshot billing/billing-mockups.html), sections 2, 3 and 5; the Subscribe
// page's three sentences are the owner's approved embedded-checkout wording, and the run-out
// trial's two (TRIAL_OVER_WORDS) the owner approved on 2026-11-23, each one constant.
//
// - BILLING_JS, /dash/billing.js: loaded by the shared script (src/dash/script.ts) on every
//   dashboard page when the session answer says `billing: true`. It asks GET /api/v1/billing
//   once and draws, through createElement and textContent only, the one notice strip at the
//   top of the page where one applies (section 2) and, on the Account page, the Billing card
//   under the account's details in one of its four states (section 3). Subscribe is a link to
//   the Subscribe page; Manage subscription asks POST /api/v1/billing/portal and sends the
//   browser to the address Stripe answered (a top-level navigation), only when it is on
//   billing.stripe.com.
// - The Subscribe page, /billing/subscribe: the plan's summary, then the box Stripe's own
//   embedded checkout mounts in. Its script asks POST /api/v1/billing/checkout for the
//   checkout's client secret and the site's publishable key (no key is written in any script),
//   and mounts Stripe's form with Stripe's script, the one page that loads one (STRIPE_JS_URL)
//   under the one loosened policy (SUBSCRIBE_CSP, src/dash/routes.ts).
// - The return page, /billing/return: where Stripe sends a person back, with the checkout's id.
//   It grants nothing: it asks GET /api/v1/billing (with that id) until the workspace's own
//   record says it is subscribed, which only Stripe's signed notice makes so.
// A failure shows the dashboard's one failure sentence (Dash.failure) and nothing new.
//
// No amount is written here. Every price on these screens is the one Stripe gives for the plan
// (src/billing-prices.ts), in words (priceWordsOf), handed in as an Offer: the Subscribe page and
// the billing script are made per request from it (subscribeHtml, billingScript). With prices not
// known right now (Stripe could not be asked, or has no monthly Essentials price) the Subscribe
// page says so in one plain sentence (PRICES_UNKNOWN) with no checkout box, its script stops, and
// the billing script's trial sentence names no amount.
//
// The Subscribe page's variant follows the plans on sale: the monthly price alone (the page of
// before), with the yearly one (a choice of the two, yearly first and chosen, its note saying how
// many months it saves when that is a whole number), or with the Personal plan (the approved
// Personal mockup: Personal first, then yearly, chosen, and monthly; without the yearly price
// Personal and monthly, monthly chosen). Each option (or, on a page of one plan, the checkout box)
// carries the id of the price it states, and one script serves every page, working from what the
// page carries: the checkout names the plan and that price, and is refused (409 prices_changed) when
// the price sold now is another, so the amount shown is always the amount charged. The return page's script tells a
// Personal subscriber its own 1 GB (RETURN_PERSONAL_JS). The Billing card's title of a
// subscription names its plan and what that subscriber pays, as Stripe's read-back said it (the
// state's `price`, migration 0045); before a read-back stored it, its plan and period. Every sentence beyond the mockup's and the plan's constants is
// marked UNAPPROVED wording.
import { PERSONAL_PLAN_NAME, PLAN_NAME, RETURN_PATH, SUBSCRIBE_PATH, essentialsPriceWords, personalOfferWords, type Offer } from "../billing-rules.ts";
import { PLAN_CHANGE_MORE_WORDS, PLAN_CHANGE_WORDS, TARGET_NAMES } from "../plan-change-rules.ts";
import { DOWN_WORDS } from "../plan-change-down.ts";
import { DOWNLOAD_ALL_BUILT } from "../removal-rules.ts";
import { STRIPE_JS_URL } from "../stripe.ts";
import { dashHtml } from "./shell.ts";

/** The Subscribe page's wording (approved by the owner), one sentence each; its summary names the prices on sale (subscribeSummary). */
export const SUBSCRIBE_WORDS = {
  heading: "Subscribe to Mythicshot Essentials",
  seller: "The payment form below is run by Stripe. The seller is Link, a Stripe company, so your receipt and card statement show Link, not Mythicshot. We never see your card.",
  back: "Back to your account",
} as const;

/** The Subscribe page's summary (the owner's approved sentence), with the Essentials prices Stripe gives: "<monthly>[ or <yearly>], plus tax where it applies. ..." */
export function subscribeSummary(offer: Offer): string {
  return `${essentialsPriceWords(offer)}, plus tax where it applies. 5 GB for tours, images and clips. Cancel any time.`;
}

/**
 * The note beside the yearly choice: how many months of the monthly price the yearly one saves
 * ("2 months free", the owner's approved words for two), shown only when that is a whole number.
 */
export function monthsFreeWords(months: number): string {
  // UNAPPROVED wording for any number but 2
  return months === 1 ? "1 month free" : `${months} months free`;
}

/** The two options of the choice on a site that sells the yearly price too (approved by the owner, 0.1.76): each a name, with its price beside it. */
export const SUBSCRIBE_YEARLY_WORDS = {
  yearly: "Yearly",
  monthly: "Monthly",
} as const;

/**
 * The Subscribe page's wording on a site that sells the Personal plan too (the approved mockup,
 * .personal-subscribe-mockup.html): the heading and the summary in place of SUBSCRIBE_WORDS', and
 * each option's name and notes, with its price beside it.
 */
export const SUBSCRIBE_PERSONAL_WORDS = {
  heading: "Subscribe to Mythicshot",
  summary: "Choose a plan. Tax is added where it applies. Cancel any time.",
  personal: "Personal",
  personalNote: "1 GB",
  yearly: "Essentials, yearly",
  essentialsNote: "5 GB",
  monthly: "Essentials, monthly",
} as const;

/**
 * The one plain sentence while the plans' prices are not known (Stripe could not be asked, or has
 * no monthly Essentials price): on the Subscribe page in place of the plans and the checkout, and
 * from its script when the checkout is refused for it (503 prices_unknown).
 */
// UNAPPROVED wording
export const PRICES_UNKNOWN = "Prices can't be loaded right now. Try again in a few minutes.";

/**
 * The plain sentence on the Subscribe page after a checkout was refused because the price had
 * changed since the page was opened (409 prices_changed): the page is opened again, with the
 * prices of now and this sentence above them.
 */
// UNAPPROVED wording
export const PRICES_CHANGED = "The price changed since this page was opened. Check the price below, then choose again.";

/**
 * On the page opened again after a price changed, when the checkout is refused once more (the price
 * changed again, or the page is older than its script): this sentence and a "Try again" button that
 * opens the page again once, on a click; never a loop of reloads.
 */
// UNAPPROVED wording
export const PRICES_AGAIN = "The price changed again while this page was open. Try again to see the price now.";
// UNAPPROVED wording
export const TRY_AGAIN = "Try again";

/**
 * A trial that has run out (wording approved by the owner on 2026-11-23): the notice strip's sentences
 * (the first in bold, as every notice's lead) and the Billing card's row in place of "Trial ends".
 */
export const TRIAL_OVER_WORDS = {
  strip: "Your trial has ended. You can view, download and delete, but not publish. Subscribe to keep your tours, images and clips.",
  row: "Trial ended",
} as const;

/** Section 7's sentence, added to the trial-ending and ended notices once the download exists. */
export const DOWNLOAD_SENTENCE = "You can download everything from your Account page.";

/**
 * The line of the notice script that adds DOWNLOAD_SENTENCE to the notice of a trial ending within
 * 7 days, a trial that has ended and an ended subscription: only in a build with the download
 * (DOWNLOAD_ALL_BUILT, src/removal-rules.ts); without it the script is the one before, byte for byte.
 */
const DOWNLOAD_LINE = DOWNLOAD_ALL_BUILT
  ? `    if (num(s.content_removed_at) === null && (s.state === "ended" || s.state === "trial_over" || (s.state === "trial" && kind === "warn"))) text = text.concat(downloadParts());
`
  : "";

/** Where "Account page" in DOWNLOAD_SENTENCE leads: the "Download all my data" card (src/dash/account.ts). */
export const DOWNLOAD_PLACE = "/account#h-data";

/**
 * The trial notice's sentence about the removal (approved by the owner), around the removal day:
 * "On <date> your content is permanently removed unless you subscribe." Always shown with the
 * policy's removal day, as the other notices and the mails state it; BILLING_REMOVAL only delays
 * the removal itself (the warnings are its precondition).
 */
// UNAPPROVED wording (" Your account is kept." added on 2026-12-01: the removal keeps the account, migration 0047)
export const TRIAL_REMOVAL_WORDS = { on: " On ", rest: " your content is permanently removed unless you subscribe. Your account is kept." } as const;

/**
 * The words of a workspace whose content was removed (migration 0047), for the notice and the Billing
 * card, and the sentence the other notices add about the account. UNAPPROVED wording, all of it (2026-12-01).
 */
export const CONTENT_REMOVED_WORDS = {
  /** Bold, then the rest, around the two dates. */
  lead: "Your tours, images and clips were removed on ",
  keptUntil: " Your account is kept until ",
  rest: ". Subscribe to keep it and use Mythicshot again; signing in alone does not keep it.",
  accountKept: " Your account is kept.",
  rowContent: "Content removed",
  rowAccount: "Account removed",
  hint: "Subscribe before then to keep your account and use Mythicshot again.",
  afterThat: "Your content is removed, your account is kept",
} as const;

/**
 * A plan the admin gave for free (migration 0050), as the holder sees it: the Billing card and, from 14
 * days before an end date, the notice and Subscribe (new-wording.md, approved with the design). Never
 * who gave it.
 */
export const FREE_PLAN_WORDS = {
  free: ", free",
  price: "Price",
  priceFree: "Free",
  freeUntil: "Free until",
  noEnd: "No end date",
  noEndText: "This plan is free for you. There is nothing to pay.",
  untilBefore: "This plan is free for you until ",
  untilAfter: ". There is nothing to pay before then.",
  soonBefore: "Your free plan ends in ",
  days: " days.",
  day: " day.",
  soonRest1: " After ",
  soonRest2: " you can view, download and delete, but not publish, unless you subscribe. Nothing is removed that day.",
  soonTrial: " your trial continues until ",
  stop: ".",
  ended: "Your free plan has ended.",
  endedRow: "Free plan ended",
  afterThat: "After that",
  until: ", free, until ",
} as const;

/** How many days before a free plan's end the notice and Subscribe appear (decision 4). */
export const FREE_PLAN_NOTICE_DAYS = 14;

/** The approved words of the notices and the Billing card (mockup sections 2 and 3). */
const WORDS = {
  trialLead: "Trial:",
  daysLeft: " days left. You're using ",
  dayLeft: " day left. You're using ",
  of: " of ",
  stop: ".",
  endsIn: "Your trial ends in ",
  endsInDays: " days.",
  endsInDay: " day.",
  keep: " Subscribe to keep your tours, images and clips. On ",
  removed: " they are removed. Your account is kept.",
  lastPayment: "Your last payment didn't go through.",
  tryAgain: " We'll try again. Update your card to keep your subscription.",
  ended: "Your subscription has ended.",
  endedRest: " You can view, download and delete, but not publish. Your links stay up until ",
  endedAnd: ", and your tours, images and clips are removed on ",
  subscribe: "Subscribe",
  subscribeAgain: "Subscribe again",
  manage: "Manage subscription",
  trial: "Trial",
  used: " used",
  trialEnds: "Trial ends",
  afterThat: "After that",
  // UNAPPROVED wording (the three titles: the plan and its period, no amount; see the top of this file)
  planTitle: "Mythicshot Essentials, monthly",
  planTitleYearly: "Mythicshot Essentials, yearly",
  planTitlePersonal: "Mythicshot Personal, yearly",
  nextPayment: "Next payment",
  soldBy: "Sold by",
  link: "Link, a Stripe company",
  subscribedText: "Receipts come from Link by email. Change your card or cancel on Stripe's page.",
  ends: "Ends",
  linksUntil: "Links stay up until",
  contentRemoved: "Content removed",
  endingText: "You cancelled. Nothing changes until the end date, and you can keep the subscription from Stripe's page.",
  noSubscription: "No subscription",
  endedRow: "Ended",
  endedText: "Subscribe again before then and everything comes back as it was.",
} as const;

/**
 * The Billing card's trial sentence, with the prices Stripe gives (the owner's approved sentence,
 * "Subscribe for <prices> to get 5 GB and keep everything."); with the Personal plan on sale it
 * names every plan with its prices and allowance; with prices not known right now, no amount.
 */
export function trialTextOf(offer: Offer | null): string {
  // UNAPPROVED wording (the sentence with no amount)
  if (offer === null) return "Subscribe to keep everything.";
  // UNAPPROVED wording (the sentence with the Personal plan, parallel to the approved one)
  if (offer.personal !== undefined) return `Subscribe to ${personalOfferWords(offer)} and keep everything.`;
  return `Subscribe for ${essentialsPriceWords(offer)} to get 5 GB and keep everything.`;
}

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/**
 * The shared part of the billing scripts: dates as "21 February 2027", and making elements. A
 * date is the UTC day (0.1.62), as the warning mails write it and the removal sweep counts it, so
 * the day shown is the day acted on wherever the person is.
 */
const COMMON = `  var MONTHS = ${JSON.stringify(MONTHS)};
  var $ = function (id) { return document.getElementById(id); };
  function dateOf(ms) {
    if (typeof ms !== "number" || !isFinite(ms)) return "";
    var d = new Date(ms);
    return d.getUTCDate() + " " + MONTHS[d.getUTCMonth()] + " " + d.getUTCFullYear();
  }
  function el(tag, cls, text) {
    var e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text !== undefined) e.textContent = text;
    return e;
  }
  function num(v) { return typeof v === "number" && isFinite(v) ? v : null; }`;

/**
 * The box of plans' words for the plans on sale (Plan 14): each plan's name, and its note with the price Stripe gives
 * ("$36 a year. 1 GB."); the yearly plan's note says its free months (the approved ", two months free" for two).
 */
/**
 * The Billing card's own words for a plan change in hand (round 5 O1): the scheduled move and its undo, its refusals,
 * and the held, checking and dropped lines. Built whenever the billing script is (a site with billing), whatever the
 * prices kept: only the offer of moves (the Change plan button and its box, changeBoxWords) needs the prices.
 */
function cardChangeWords() {
  return {
    stuck: PLAN_CHANGE_MORE_WORDS.stuck,
    // Plan 14 step 3: the Billing card's scheduled move and its undo (the mockup's #bc-sched), word for word.
    down: { changesTo: DOWN_WORDS.changesTo, on: DOWN_WORDS.on, stop: DOWN_WORDS.stop, undo: DOWN_WORDS.undo, kept: DOWN_WORDS.kept, dropped: DOWN_WORDS.dropped, checking: DOWN_WORDS.checking, footBefore: DOWN_WORDS.footBefore, goBefore: DOWN_WORDS.goBefore, personal: PERSONAL_PLAN_NAME, refused: { plan_change_too_late: DOWN_WORDS.tooLate, plan_change_not_scheduled: DOWN_WORDS.notScheduled, plan_change_undo_unavailable: DOWN_WORDS.undoUnavailable, plan_change_no_answer: DOWN_WORDS.noAnswer, plan_change_busy: DOWN_WORDS.busy } },
  };
}

function changeBoxWords(offer: Offer) {
  const w = PLAN_CHANGE_WORDS;
  const free = offer.monthsFree === undefined ? "" : offer.monthsFree === 2 ? w.twoMonthsFree : PLAN_CHANGE_MORE_WORDS.monthsFree(offer.monthsFree);
  return {
    w,
    essentials: PLAN_NAME,
    waiting: PLAN_CHANGE_MORE_WORDS.waiting,
    amountChanged: PLAN_CHANGE_MORE_WORDS.amountChanged,
    processing: PLAN_CHANGE_MORE_WORDS.processing,
    blocked: PLAN_CHANGE_MORE_WORDS.blocked,
    cardNeeded: PLAN_CHANGE_MORE_WORDS.cardNeeded,
    failedOpen: PLAN_CHANGE_MORE_WORDS.failedOpen,
    paidUnapplied: PLAN_CHANGE_MORE_WORDS.paidUnapplied,
    paidTitle: PLAN_CHANGE_MORE_WORDS.paidTitle,
    stuck: PLAN_CHANGE_MORE_WORDS.stuck,
    noAnswer: PLAN_CHANGE_MORE_WORDS.noAnswer,
    names: { personal: w.personal, monthly: TARGET_NAMES.monthly, yearly: TARGET_NAMES.yearly },
    notes: { personal: `${offer.personal}${w.personalNote}`, monthly: `${offer.monthly}${w.essentialsNote}`, yearly: offer.yearly === undefined ? null : `${offer.yearly}${free}${w.essentialsNote}` },
  };
}

/**
 * Change plan (Plan 14, the approved mockup): the Billing card's button for the moves the state answer offers
 * (`change_plan`), and its box, made with createElement and textContent only. The box of plans with the current one
 * marked; Continue asks POST /api/v1/billing/plan-change/preview and shows Stripe's figures in the confirmation step;
 * its button asks POST /api/v1/billing/plan-change with the preview's token. Changed: the card says so once Stripe's
 * notice moved the plan (GET /api/v1/billing, a few times); the bank: the step for finishing the payment on Stripe's
 * page (only an https://invoice.stripe.com/ address); the card refused: the failed payment. A preview out of date or
 * whose amount changed is asked again and shown with a note. Only the moves of this build exist: the scheduled change
 * and its undo are later steps (the mockup's #bc-sched), added beside these.
 */
const PLAN_CHANGE_PART = `
  // ---- Change plan (Plan 14) ----
  var ORDER = ["personal", "monthly", "yearly"];
  // The moves this page offers: the server's that the box can state, for a subscriber to Mythicshot Personal.
  // Set once a change was made on this page: the card is never offered it again before the page is loaded anew.
  var changeDone = false;
  function changeMoves(s) {
    if (changeDone || CHANGE === null || !Array.isArray(s.change_plan)) return [];
    // A Personal subscriber moves up (step 2); an Essentials subscriber moves down to Personal, scheduled (step 3).
    var up = s.plan === W.personalName;
    if (!up && s.plan !== CHANGE.essentials) return [];
    return s.change_plan.filter(function (p) { return (up ? p === "monthly" || p === "yearly" : p === "personal") && typeof CHANGE.notes[p] === "string"; });
  }
  // The plan the box marks as current: Personal, or Essentials by its period.
  function currentOf(s) {
    return s.plan === W.personalName ? "personal" : s.interval === "year" ? "yearly" : "monthly";
  }
  // The Billing card's scheduled move (step 3, the mockup's #bc-sched): "Changes to Mythicshot Personal on <date>." and
  // "Keep my current plan", which releases it (POST /api/v1/billing/plan-change/undo) and draws the card again.
  // A day in the viewer's own time (rework M1): the move's day as the person's calendar has it.
  function localDay(ms) {
    var d = new Date(ms);
    return d.getDate() + " " + MONTHS[d.getMonth()] + " " + d.getFullYear();
  }
  // The undo's last day (rework 3 item 20), a promise always kept: the viewer's day of the moment a day before the move,
  // or today when less than a day is left.
  function undoUntil(ms) {
    // Never later than the move's own day, also with a viewer's clock ahead (rework 4 item 15).
    return localDay(Math.min(ms, Math.max(ms - 86400000, Date.now())));
  }
  // A line on the card, shown and focused, as step 2's message line is (rework 2 P2).
  function sayOn(line, said) {
    line.textContent = said;
    line.hidden = false;
    line.tabIndex = -1;
    line.focus();
  }
  // A move down's confirmation step, its days written in the viewer's own time from the moment the server gives (ends).
  function localDown(d) {
    if (d.plan !== "personal" || typeof d.ends !== "number" || !isFinite(d.ends) || d.lines.length === 0) return d;
    var lines = d.lines.slice();
    lines[0] = [lines[0][0], localDay(d.ends)];
    return { token: d.token, plan: d.plan, ends: d.ends, title: d.title, lines: lines, total: d.total, foot: CARD.down.footBefore + undoUntil(d.ends) + CARD.down.stop, go: CARD.down.goBefore + localDay(d.ends), warn: d.warn };
  }
  function schedLine(s, line) {
    var sc = s.scheduled_change;
    if (sc === null || typeof sc !== "object" || typeof sc.plan !== "string" || typeof sc.at !== "number") return null;
    var p = el("p", "pc-sched");
    p.id = "bc-sched";
    var t = el("span", "", CARD.down.changesTo + sc.plan + CARD.down.on + localDay(sc.at) + CARD.down.stop);
    t.id = "bc-sched-text";
    p.appendChild(t);
    // Held: the undo could not be done and a person was told; said under the line on every load (rework 3 item 15).
    if (sc.held === true) {
      var h = el("span", "hint", CARD.down.refused.plan_change_undo_unavailable);
      h.id = "bc-held";
      p.appendChild(document.createTextNode(" "));
      p.appendChild(h);
      return p;
    }
    // No undo while a confirmation or an undo is still in hand (the server says when it may be pressed).
    if (sc.undo !== true) return p;
    var u = button("btn sm quiet", CARD.down.undo, "bc-undo");
    var giveBack = function (said) {
      u.disabled = false;
      sayOn(line, said);
    };
    u.addEventListener("click", function () {
      u.disabled = true;
      Dash.api("POST", "/api/v1/billing/plan-change/undo", {}).then(function (res) {
        if (Dash.staleSession(res)) { Dash.reload(); return; }
        var d = res.data;
        if (res.status === 200 && d !== null && typeof d === "object" && d.outcome === "kept") { redraw(CARD.down.kept, function () { giveBack(CARD.down.kept); }); return; }
        // A refusal of the undo: its own line, on the card drawn again from the state (or on this one if that cannot be read).
        var said = d !== null && typeof d === "object" && typeof d.error === "string" && Object.prototype.hasOwnProperty.call(CARD.down.refused, d.error) ? CARD.down.refused[d.error] : null;
        if (said !== null && d.error !== "plan_change_no_answer" && d.error !== "plan_change_busy") { redraw(said, function () { giveBack(said); }); return; }
        giveBack(said !== null ? said : Dash.failure(res));
      }, function () {
        giveBack(Dash.failure(null));
      });
    });
    p.appendChild(document.createTextNode(" "));
    p.appendChild(u);
    return p;
  }
  // The card drawn again from the state now, with the words given in its message line (focused, so the focus never falls
  // to the page's body); when the state cannot be read, \`failed\` says so on the card of before (rework 14).
  function redraw(said, failed) {
    var fail = function () { if (typeof failed === "function") failed(); };
    Dash.api("GET", "/api/v1/billing").then(function (res) {
      var s = res.data;
      if (res.status !== 200 || s === null || typeof s !== "object" || typeof s.state !== "string") { fail(); return; }
      var l = card(s);
      // One message at a time (rework 3 item 16): a line said now takes the dropped hint's place.
      var hint = $("bc-dropped");
      if (said !== null && hint !== null && hint.parentNode !== null) hint.parentNode.removeChild(hint);
      // The held line already says it (an undo refused as unavailable): focused, nothing said twice (rework 4 item 12).
      var heldLine = $("bc-held");
      if (said !== null && heldLine !== null && heldLine.textContent === said) { heldLine.tabIndex = -1; heldLine.focus(); return; }
      if (said !== null && l) { sayOn(l, said); return; }
      var focus = $("bc-sched-text") || l;
      if (focus) { focus.tabIndex = -1; focus.focus(); }
    }, fail);
  }
  function two() {
    var d = el("div", "two");
    for (var i = 0; i < arguments.length; i++) d.appendChild(arguments[i]);
    return d;
  }
  function button(cls, text, id) {
    var b = el("button", cls, text);
    b.type = "button";
    if (id) b.id = id;
    return b;
  }
  function screenOk(d) {
    if (d === null || typeof d !== "object" || typeof d.token !== "string" || typeof d.title !== "string" || typeof d.foot !== "string" || typeof d.go !== "string") return false;
    if (!Array.isArray(d.lines) || !Array.isArray(d.total) || typeof d.total[0] !== "string" || typeof d.total[1] !== "string") return false;
    return d.lines.every(function (l) { return Array.isArray(l) && typeof l[0] === "string" && typeof l[1] === "string"; });
  }
  var box = null;
  // The dashboard's modal rules, as Dash.question keeps them: the page behind is inert and hidden from assistive
  // technology while the box is open, Tab and Shift+Tab go round the box's own enabled controls, and Escape closes it.
  function setBehind(on, keep) {
    Array.prototype.forEach.call(document.body.children, function (e) {
      if (e === keep) return;
      if (on) {
        e.setAttribute("inert", "");
        e.setAttribute("aria-hidden", "true");
      } else {
        e.removeAttribute("inert");
        e.removeAttribute("aria-hidden");
      }
    });
  }
  function closeBox() {
    if (box === null) return;
    var b = box;
    box = null;
    document.removeEventListener("keydown", b.keys, true);
    setBehind(false, b.el);
    if (b.el.parentNode !== null) b.el.parentNode.removeChild(b.el);
    if (b.opener !== null && b.opener.isConnected && typeof b.opener.focus === "function") b.opener.focus();
  }
  function changeButton(moves, line, current) {
    var b = button("btn", CHANGE.w.change, "bc-change");
    b.addEventListener("click", function () { openBox(moves, line, b, current); });
    return b;
  }
  // After Stripe changed the price: the plan moves when its notice comes; the card is drawn again then.
  function waitForPlan(plan, line, first) {
    changeDone = true;
    // The card of before keeps no working Change plan while Stripe's notice is awaited (P9).
    var old = $("bc-change");
    if (old !== null) old.disabled = true;
    var interval = plan === "yearly" ? "year" : "month";
    var tries = 0;
    var waiting = first || CHANGE.waiting;
    // The message, focused, so the focus never falls to the page's body when the card is drawn again.
    function say(l, t) {
      if (l === null || l === undefined) return;
      l.textContent = t;
      l.hidden = false;
      l.tabIndex = -1;
      l.focus();
    }
    say(line, waiting);
    function look() {
      tries += 1;
      Dash.api("GET", "/api/v1/billing").then(function (res) {
        var s = res.data;
        var ok = res.status === 200 && s !== null && typeof s === "object" && typeof s.state === "string";
        if (ok && s.plan === CHANGE.essentials && s.interval === interval && (s.state === "subscribed" || s.state === "past_due")) {
          say(card(s), CHANGE.w.nowIs + CHANGE.names[plan] + CHANGE.w.stop);
          return;
        }
        if (tries < 15) setTimeout(look, 2000);
        // Stripe's notice not here yet: the card drawn again without Change plan, still saying it is on its way.
        else if (ok) say(card(s), waiting);
      }, function () {
        if (tries < 15) setTimeout(look, 2000);
      });
    }
    setTimeout(look, 1000);
  }
  // The card drawn again from the state now; "Your plan is now …" when it says the plan is Essentials (G1).
  function refreshCard(line) {
    Dash.api("GET", "/api/v1/billing").then(function (res) {
      var s = res.data;
      if (res.status !== 200 || s === null || typeof s !== "object" || typeof s.state !== "string") return;
      var l = card(s);
      var plan = s.interval === "year" ? "yearly" : s.interval === "month" ? "monthly" : null;
      if (l && s.plan === CHANGE.essentials && plan !== null) {
        l.textContent = CHANGE.w.nowIs + CHANGE.names[plan] + CHANGE.w.stop;
        l.hidden = false;
        l.tabIndex = -1;
        l.focus();
      }
    }, function () {});
  }
  function openBox(moves, line, opener, current) {
    closeBox();
    var chosen = null;
    var token = null;
    var busy = false;
    var bankUrl = null;
    var back = el("div", "backdrop");
    back.id = "pc-dialog";
    var dlg = el("div", "dialog pc-box");
    dlg.setAttribute("role", "dialog");
    dlg.setAttribute("aria-modal", "true");
    dlg.setAttribute("aria-labelledby", "pc-title");
    back.appendChild(dlg);
    // The box of plans, the current one marked.
    var pick = el("div");
    pick.id = "pc-pick";
    var h = el("h2", "", CHANGE.w.title);
    h.id = "pc-title";
    h.tabIndex = -1;
    pick.appendChild(h);
    var fs = el("fieldset", "opts pc-opts");
    fs.appendChild(el("legend", "field-label", CHANGE.w.legend));
    var next = button("btn", CHANGE.w.next, "pc-next");
    next.disabled = true;
    ORDER.forEach(function (p) {
      if (p !== current && moves.indexOf(p) < 0) return;
      var label = el("label", "opt");
      var input = el("input");
      input.type = "radio";
      input.name = "plan";
      input.value = p;
      input.checked = p === current;
      input.addEventListener("change", function () {
        chosen = p;
        next.disabled = p === current;
      });
      var text = el("span", "opt-text");
      var name = el("span", "opt-name", CHANGE.names[p]);
      if (p === current) {
        name.appendChild(document.createTextNode(" "));
        name.appendChild(el("span", "tag", CHANGE.w.current));
      }
      text.appendChild(name);
      text.appendChild(el("span", "opt-d", CHANGE.notes[p]));
      label.appendChild(input);
      label.appendChild(text);
      fs.appendChild(label);
    });
    pick.appendChild(fs);
    pick.appendChild(el("p", "hint", CHANGE.w.hint));
    var cancel = button("btn quiet", CHANGE.w.cancel);
    cancel.addEventListener("click", dismiss);
    pick.appendChild(two(cancel, next));
    // The confirmation step: Stripe's figures, as the server words them.
    var conf = el("div");
    conf.id = "pc-confirm";
    var ct = el("h2");
    ct.id = "pc-c-title";
    ct.tabIndex = -1;
    var dl = el("dl", "pc-lines");
    dl.id = "pc-lines";
    var warn = el("p", "pc-note");
    warn.id = "pc-warn";
    warn.hidden = true;
    var foot = el("p", "hint");
    foot.id = "pc-foot";
    var backButton = button("btn quiet", CHANGE.w.back, "pc-back");
    var go = button("btn", "", "pc-go");
    conf.appendChild(ct);
    conf.appendChild(dl);
    conf.appendChild(warn);
    conf.appendChild(foot);
    conf.appendChild(two(backButton, go));
    // Finishing the payment at Stripe.
    var bank = el("div");
    bank.id = "pc-bank";
    var bh = el("h2", "", CHANGE.w.bankTitle);
    bh.tabIndex = -1;
    bank.appendChild(bh);
    bank.appendChild(el("p", "sub", CHANGE.w.bankText));
    var notNow = button("btn quiet", CHANGE.w.notNow);
    notNow.addEventListener("click", dismiss);
    var toStripe = button("btn", CHANGE.w.goToStripe, "pc-stripe");
    toStripe.addEventListener("click", function () {
      if (typeof bankUrl === "string" && bankUrl.indexOf("https://invoice.stripe.com/") === 0) location.assign(bankUrl);
    });
    bank.appendChild(two(notNow, toStripe));
    // The failed payment.
    var failed = el("div");
    failed.id = "pc-failed";
    var fh = el("h2", "", CHANGE.w.failedTitle);
    fh.tabIndex = -1;
    failed.appendChild(fh);
    var failedText = el("p", "sub", CHANGE.w.failedText);
    failed.appendChild(failedText);
    var closeButton = button("btn quiet", CHANGE.w.close);
    closeButton.addEventListener("click", dismiss);
    failed.appendChild(two(closeButton));
    // Money taken without the change (D1, D2): its own step and heading, never the failed payment's.
    var paid = el("div");
    paid.id = "pc-paid";
    var ph = el("h2", "", CHANGE.paidTitle);
    ph.tabIndex = -1;
    paid.appendChild(ph);
    paid.appendChild(el("p", "sub", CHANGE.paidUnapplied));
    var paidClose = button("btn quiet", CHANGE.w.close);
    paidClose.addEventListener("click", dismiss);
    paid.appendChild(two(paidClose));
    var panes = [pick, conf, bank, failed, paid];
    panes.forEach(function (x) { dlg.appendChild(x); });
    var said = message();
    said.id = "pc-message";
    dlg.appendChild(said);
    var shown = pick;
    var heading = h;
    function pane(p, focus) {
      panes.forEach(function (x) { x.hidden = x !== p; });
      said.hidden = true;
      shown = p;
      heading = focus;
      focus.focus();
    }
    // Escape, Cancel, Not now and Close: nothing while a request runs, so its outcome is never lost.
    function dismiss() {
      if (busy) return;
      closeBox();
    }
    function fail(res) {
      var d = res !== null && typeof res === "object" ? res.data : null;
      var error = d !== null && typeof d === "object" ? d.error : null;
      said.textContent = error === "plan_change_blocked" ? CHANGE.blocked : error === "payment_processing" ? CHANGE.processing : error === "plan_change_card_needed" ? CHANGE.cardNeeded : error === "plan_change_stuck" ? CHANGE.stuck : error === "plan_change_no_answer" ? CHANGE.noAnswer : Dash.failure(res);
      said.hidden = false;
    }
    function toBank(url) {
      bankUrl = url;
      pane(bank, bh);
    }
    // What the confirmation step showed last: a new preview is said to have changed only when these differ (P7).
    var shownTotal = null;
    var shownGo = null;
    function show(d, again) {
      var changed = again && shownTotal !== null && (d.total[1] !== shownTotal || d.go !== shownGo);
      shownTotal = d.total[1];
      shownGo = d.go;
      token = d.token;
      ct.textContent = d.title;
      dl.textContent = "";
      d.lines.concat([d.total]).forEach(function (l, i, all) {
        var div = el("div", i === all.length - 1 ? "total" : "");
        div.appendChild(el("dt", "", l[0]));
        div.appendChild(el("dd", "", l[1]));
        dl.appendChild(div);
      });
      // The amount changed since the last preview, or (a move down) the workspace holds more than Personal's allowance.
      var note = changed ? CHANGE.amountChanged : typeof d.warn === "string" ? d.warn : "";
      warn.textContent = note;
      warn.hidden = note === "";
      foot.textContent = d.foot;
      go.textContent = d.go;
      go.disabled = false;
      backButton.disabled = false;
      pane(conf, ct);
    }
    function preview(changed) {
      if (busy || chosen === null) return;
      busy = true;
      next.disabled = true;
      go.disabled = true;
      Dash.api("POST", "/api/v1/billing/plan-change/preview", { plan: chosen }).then(function (res) {
        busy = false;
        if (Dash.staleSession(res)) { Dash.reload(); return; }
        next.disabled = chosen === null || chosen === current;
        var d = res.data;
        if (res.status === 200 && screenOk(d)) { show(localDown(d), changed); return; }
        // A move to Personal scheduled (another tab): the card drawn again with it (rework 15).
        if (res.status === 409 && d !== null && typeof d === "object" && d.error === "plan_change_scheduled") { closeBox(); redraw(null, function () { line.textContent = Dash.failure(res); line.hidden = false; }); return; }
        if (res.status === 409 && d !== null && typeof d === "object" && d.error === "payment_pending" && typeof d.url === "string") { toBank(d.url); return; }
        if (res.status === 409 && d !== null && typeof d === "object" && d.error === "plan_change_paid_unapplied") { pane(paid, ph); return; }
        // Not offered (any more): the card drawn again from the state, which says "Your plan is now …" when the change
        // went through after all (G1).
        // Not offered (any more): for a Personal subscriber the card drawn again, which says "Your plan is now …" if the move
        // up went through after all (G1); for anyone else the card drawn again with no such claim (rework 2 P4).
        if (res.status === 409 && d !== null && typeof d === "object" && d.error === "plan_change_not_offered") { closeBox(); if (current === "personal") refreshCard(line); else redraw(Dash.failure(res), function () { sayOn(line, Dash.failure(res)); }); return; }
        // A preview that failed leaves no figures to pay against (D8): back to the plans, never a step with no way out (G1).
        token = null;
        pane(pick, h);
        fail(res);
      }, function () {
        busy = false;
        next.disabled = false;
        token = null;
        pane(pick, h);
        fail(null);
      });
    }
    next.addEventListener("click", function () { if (chosen !== current) preview(false); });
    backButton.addEventListener("click", function () { pane(pick, h); });
    go.addEventListener("click", function () {
      if (busy || token === null) return;
      busy = true;
      go.disabled = true;
      backButton.disabled = true;
      Dash.api("POST", "/api/v1/billing/plan-change", { token: token }).then(function (res) {
        busy = false;
        var d = res.data;
        var error = d !== null && typeof d === "object" ? d.error : null;
        var outcome = res.status === 200 && d !== null && typeof d === "object" ? d.outcome : null;
        if (Dash.staleSession(res)) { Dash.reload(); return; }
        if ((outcome === "changed" || outcome === "processing") && (d.plan === "monthly" || d.plan === "yearly")) { closeBox(); waitForPlan(d.plan, line, outcome === "processing" ? CHANGE.processing : null); return; }
        // A move down scheduled (step 3): the card drawn again with its date and "Keep my current plan".
        // Scheduled: the card drawn again with it; if the state cannot be read, the move said from this answer (rework 2 P5).
        if (outcome === "scheduled") {
          closeBox();
          var at = typeof d.at === "number" ? d.at : null;
          redraw(null, function () {
            var old = $("bc-change");
            if (old !== null) old.disabled = true;
            // The Next payment row of the card of before written in the same day (rework 3 item 18).
            var next = $("bc-next");
            if (at !== null && next !== null) next.textContent = localDay(at);
            sayOn(line, at === null ? Dash.failure(res) : CARD.down.changesTo + CARD.down.personal + CARD.down.on + localDay(at) + CARD.down.stop);
          });
          return;
        }
        if (res.status === 409 && error === "plan_change_scheduled") { closeBox(); redraw(null, function () { line.textContent = Dash.failure(res); line.hidden = false; }); return; }
        // Money taken without the change (P1, D2): its own step, never "Nothing was charged".
        if (outcome === "paid_unapplied") { pane(paid, ph); return; }
        if (outcome === "bank" && typeof d.url === "string") { toBank(d.url); return; }
        // A refused card; while Stripe has not confirmed the attempt closed, never "Nothing was charged".
        if (outcome === "failed") { failedText.textContent = d.closed === false ? CHANGE.failedOpen : CHANGE.w.failedText; pane(failed, fh); return; }
        // Out of date, or the amount changed: the new figures; the note only when what is shown changed (P7).
        if (res.status === 409 && (error === "plan_change_changed" || error === "plan_change_stale")) { preview(true); return; }
        // The request refused, or the payment service not answering: this preview is spent; back to the plans (P9).
        if (error === "stripe_unavailable") { token = null; pane(pick, h); fail(res); return; }
        // Stripe's answer lost (D5): the token kept, the button on again, to send the same confirmation (never made twice).
        if (error === "plan_change_no_answer") { go.disabled = false; backButton.disabled = false; said.textContent = CHANGE.noAnswer; said.hidden = false; return; }
        go.disabled = false;
        backButton.disabled = false;
        fail(res);
      }, function () {
        busy = false;
        go.disabled = false;
        backButton.disabled = false;
        fail(null);
      });
    });
    function keys(e) {
      if (e.key === "Escape") {
        e.preventDefault();
        dismiss();
        return;
      }
      if (e.key === "Tab") {
        e.preventDefault();
        // While a request runs the focus stays on the step's heading; otherwise it goes round the step's enabled controls.
        var all = busy ? [] : Array.prototype.filter.call(shown.querySelectorAll("button, input"), function (x) { return !x.disabled; });
        if (all.length === 0) { heading.focus(); return; }
        var at = all.indexOf(document.activeElement);
        var to = e.shiftKey ? (at <= 0 ? all.length - 1 : at - 1) : (at < 0 || at === all.length - 1 ? 0 : at + 1);
        all[to].focus();
      }
    }
    box = { el: back, opener: opener, keys: keys };
    pane(pick, h);
    document.body.appendChild(back);
    setBehind(true, back);
    document.addEventListener("keydown", keys, true);
    h.focus();
  }
`;

/**
 * The billing script, made per request from the plans on sale (`offer`, null when the prices are
 * not known right now): the trial's sentence names their prices (trialTextOf). The plan's title
 * follows the answer's `plan` and `interval` on every site, so a Personal or yearly subscription
 * keeps its own title also once its plan is sold no more.
 */
export function billingScript(offer: Offer | null): string {
  const words = { ...WORDS, trialText: trialTextOf(offer), personalName: PERSONAL_PLAN_NAME };
  // Plan 14: the box of plans, with each plan's price as Stripe gives it (none while the prices are not known: no box).
  const change = offer === null || offer.personal === undefined ? null : changeBoxWords(offer);
  // A subscription's title names its plan and what it pays (the state's `price`, from Stripe's read-back: "Mythicshot Essentials, $70 a year"); before a read-back stored it, its plan and period.
  const planTitle = 'typeof s.price === "string" && typeof s.plan === "string" ? s.plan + ", " + s.price : s.plan === W.personalName ? W.planTitlePersonal : s.interval === "year" ? W.planTitleYearly : W.planTitle';
  return `(function () {
  "use strict";
  var W = ${JSON.stringify(words)};
  var OVER = ${JSON.stringify(TRIAL_OVER_WORDS)};
  var REMOVAL = ${JSON.stringify(TRIAL_REMOVAL_WORDS)};
  var GONE = ${JSON.stringify(CONTENT_REMOVED_WORDS)};
  var FREE = ${JSON.stringify(FREE_PLAN_WORDS)};
  var FREE_NOTICE_DAYS = ${FREE_PLAN_NOTICE_DAYS};
  var CHANGE = ${JSON.stringify(change)};
  // The card's own words for a plan change in hand, whatever the prices kept (round 5 O1).
  var CARD = ${JSON.stringify(cardChangeWords())};
  // A free plan's last free day from its stored end, the one convention the card uses while it runs and once it
  // ended, as the warning mail does (Alex's approved wording): the day of the moment just before the end.
  function lastFree(end) { return end - 1; }
  // A free plan that ends within the notice's days: its last free day, and the days left; else null.
  function freeSoon(s) {
    var until = num(s.granted_until);
    var days = num(s.days_left);
    if (s.state !== "granted" || until === null || days === null || days > FREE_NOTICE_DAYS || s.then === "same") return null;
    return { last: lastFree(until), days: days };
  }
  var CUT = ${JSON.stringify(DOWNLOAD_SENTENCE.split("Account page"))};
  // "You can download everything from your Account page.", its "Account page" a link to the download card.
  function downloadParts() {
    return [[" " + CUT[0], false], ["Account page", false, ${JSON.stringify(DOWNLOAD_PLACE)}], [CUT[1], false]];
  }
${COMMON}

  // A link to the Subscribe page, as a button.
  function subscribeLink(text) {
    var a = el("a", "btn", text);
    a.setAttribute("href", "${SUBSCRIBE_PATH}");
    return a;
  }

  // Manage subscription: Stripe's own page for the customer on record, in this tab.
  function manageButton(line) {
    var b = el("button", "btn quiet", W.manage);
    b.type = "button";
    b.addEventListener("click", function () {
      b.disabled = true;
      Dash.api("POST", "/api/v1/billing/portal").then(function (res) {
        var url = res.status === 200 && res.data !== null && typeof res.data === "object" ? res.data.url : null;
        if (typeof url === "string" && url.indexOf("https://billing.stripe.com/") === 0) {
          location.assign(url);
          return;
        }
        b.disabled = false;
        line.textContent = Dash.failure(res);
        line.hidden = false;
      }, function () {
        b.disabled = false;
        line.textContent = Dash.failure(null);
        line.hidden = false;
      });
    });
    return b;
  }

  function message() {
    var line = el("p", "message");
    line.setAttribute("role", "status");
    line.setAttribute("aria-live", "polite");
    line.hidden = true;
    return line;
  }

  // ---- The notice at the top of every page (section 2) ----
  function strip(s) {
    var kind = "";
    var text = [];
    var action = null;
    var line = message();
    var days = num(s.days_left);
    if (num(s.content_removed_at) !== null && (s.state === "trial_over" || s.state === "ended")) {
      // Its content was removed and its account kept (migration 0047): the two dates, and Subscribe.
      kind = "bad";
      text = [[GONE.lead + dateOf(s.content_removed_at) + ".", true], [GONE.keptUntil + dateOf(s.account_removed_at) + GONE.rest, false]];
      action = subscribeLink(s.state === "ended" ? W.subscribeAgain : W.subscribe);
    } else if (s.state === "trial" && days !== null && days > 7) {
      text = [[W.trialLead, true], [" " + days + (days === 1 ? W.dayLeft : W.daysLeft) + Dash.formatBytes(s.used_bytes) + W.of + Dash.formatBytes(s.allowance_bytes) + W.stop, false]];
      // The policy's removal day and where to download everything (owner's wording), as every notice states it.
      if (num(s.removed_at) !== null) text = text.concat([[REMOVAL.on + dateOf(s.removed_at) + REMOVAL.rest, false]], downloadParts());
      action = subscribeLink(W.subscribe);
    } else if (s.state === "trial" && days !== null) {
      kind = "warn";
      text = [[W.endsIn + days + (days === 1 ? W.endsInDay : W.endsInDays), true], [W.keep + dateOf(s.removed_at) + W.removed, false]];
      action = subscribeLink(W.subscribe);
    } else if (s.state === "trial_over") {
      kind = "bad";
      var cut = OVER.strip.indexOf(". ") + 1;
      text = [[OVER.strip.slice(0, cut), true], [OVER.strip.slice(cut), false]];
      action = subscribeLink(W.subscribe);
    } else if (freeSoon(s) !== null) {
      // A free plan that ends within 14 days: what comes after it, and Subscribe.
      var soon = freeSoon(s);
      kind = "warn";
      text = [[FREE.soonBefore + soon.days + (soon.days === 1 ? FREE.day : FREE.days), true], [s.then === "trial" && num(s.trial_ends_at) !== null ? FREE.soonRest1 + dateOf(soon.last) + FREE.soonTrial + dateOf(s.trial_ends_at) + FREE.stop : FREE.soonRest1 + dateOf(soon.last) + FREE.soonRest2, false]];
      action = subscribeLink(W.subscribe);
    } else if (s.state === "past_due") {
      kind = "warn";
      text = [[W.lastPayment, true], [W.tryAgain, false]];
      action = s.manage === true ? manageButton(line) : null;
    } else if (s.state === "ended") {
      kind = "bad";
      // An ended workspace on no removal clock (an allowance set by hand) has no dates: the
      // sentence ends before them (0.1.62), in the same approved words.
      // A free plan that ended, not a subscription: its own lead, then the same words.
      var lead = num(s.free_plan_ended_at) !== null ? FREE.ended : W.ended;
      text = num(s.links_until) !== null && num(s.removed_at) !== null
        ? [[lead, true], [W.endedRest + dateOf(s.links_until) + W.endedAnd + dateOf(s.removed_at) + W.stop + GONE.accountKept, false]]
        : [[lead, true], [W.endedRest.slice(0, W.endedRest.indexOf(" Your links")), false]];
      action = subscribeLink(W.subscribeAgain);
    } else {
      return;
    }
${DOWNLOAD_LINE}    var bar = el("div", kind === "" ? "billing-strip" : "billing-strip " + kind);
    bar.id = "billing-strip";
    var span = el("span", "billing-strip-text");
    text.forEach(function (part) {
      if (part[2]) {
        var a = el("a", "", part[0]);
        a.setAttribute("href", part[2]);
        span.appendChild(a);
      } else {
        span.appendChild(part[1] ? el("b", "", part[0]) : document.createTextNode(part[0]));
      }
    });
    bar.appendChild(span);
    if (action !== null) bar.appendChild(action);
    bar.appendChild(line);
    var main = document.querySelector("main.page");
    if (main !== null) main.insertBefore(bar, main.firstChild);
  }

  // ---- The Billing card on the Account page (section 3) ----
  function row(label, value, valueId) {
    var r = el("div", "row");
    r.appendChild(el("span", "", label));
    var v = el("span", "r", value);
    if (valueId) v.id = valueId;
    r.appendChild(v);
    return r;
  }

  function meter(card, s) {
    var used = num(s.used_bytes);
    var allowance = num(s.allowance_bytes);
    if (used === null || allowance === null || allowance <= 0) return;
    var bar = el("div", "meter");
    bar.setAttribute("aria-hidden", "true");
    var fill = el("div", "meter-fill");
    fill.style.width = Math.min(100, Math.max(0, Math.round(used / allowance * 100))) + "%";
    bar.appendChild(fill);
    card.appendChild(bar);
    card.appendChild(el("p", "hint", Dash.formatBytes(used) + W.of + Dash.formatBytes(allowance) + W.used));
  }

  function card(s) {
    var details = $("h-details");
    var after = details !== null ? details.parentNode : null;
    if (after === null || after.parentNode === null) return;
    // Drawn again after a plan change: the card of before goes.
    var was = $("billing-card");
    if (was !== null && was.parentNode !== null) was.parentNode.removeChild(was);
    var c = el("div", "card billing-card");
    c.id = "billing-card";
    var line = message();
    var acts = el("div", "two");
    var title = el("h2", "card-title");
    title.id = "h-billing";
    c.appendChild(title);
    if (num(s.content_removed_at) !== null && (s.state === "trial_over" || s.state === "ended")) {
      title.textContent = s.state === "ended" ? W.noSubscription : W.trial;
      c.appendChild(row(GONE.rowContent, dateOf(s.content_removed_at)));
      c.appendChild(row(GONE.rowAccount, dateOf(s.account_removed_at)));
      c.appendChild(el("p", "hint", GONE.hint));
      acts.appendChild(subscribeLink(s.state === "ended" ? W.subscribeAgain : W.subscribe));
    } else if (s.state === "trial" || s.state === "trial_over") {
      title.textContent = W.trial;
      meter(c, s);
      c.appendChild(row(s.state === "trial_over" ? OVER.row : W.trialEnds, dateOf(s.trial_ends_at)));
      c.appendChild(row(W.afterThat, GONE.afterThat));
      c.appendChild(el("p", "hint", W.trialText));
      acts.appendChild(subscribeLink(W.subscribe));
    } else if (s.state === "subscribed" || s.state === "past_due") {
      title.textContent = ${planTitle};
      meter(c, s);
      // While a move is scheduled its moment is written in the viewer's own time, so one card never shows two days for it (rework 2 P3).
      var schedAt = s.scheduled_change !== null && typeof s.scheduled_change === "object" && typeof s.scheduled_change.at === "number" ? s.scheduled_change.at : null;
      c.appendChild(row(W.nextPayment, schedAt !== null && schedAt === num(s.next_payment_at) ? localDay(schedAt) : dateOf(s.next_payment_at), "bc-next"));
      c.appendChild(row(W.soldBy, W.link));
      c.appendChild(el("p", "hint", W.subscribedText));
      // Plan 14: Change plan, only for the moves the server offers this workspace now and the box can state.
      // A move down scheduled: its line and undo, and no other move until it is undone (step 3); a move dropped without
      // the customer's undo, said (rework 17).
      var sched = schedLine(s, line);
      if (sched !== null) c.appendChild(sched);
      if (sched === null && s.plan_change_dropped === true) {
        var dh = el("p", "hint", CARD.down.dropped);
        dh.id = "bc-dropped";
        c.appendChild(dh);
      }
      // A move-down record waiting for a person for another reason: step 2's approved line (rework 3 item 15).
      if (s.plan_change_held === true) c.appendChild(el("p", "hint", CARD.stuck));
      // A move whose schedule was edited in Stripe: being checked (round 5 R5).
      if (s.plan_change_checking === true) c.appendChild(el("p", "hint", CARD.down.checking));
      var moves = sched !== null ? [] : changeMoves(s);
      if (moves.length > 0) acts.appendChild(changeButton(moves, line, currentOf(s)));
      if (s.manage === true) acts.appendChild(manageButton(line));
    } else if (s.state === "granted") {
      // A plan given for free: nothing to pay, never who gave it; Subscribe only from 14 days before its end.
      title.textContent = s.plan + FREE.free;
      meter(c, s);
      var until = num(s.granted_until);
      c.appendChild(row(FREE.price, FREE.priceFree));
      c.appendChild(row(FREE.freeUntil, until === null ? FREE.noEnd : dateOf(lastFree(until))));
      c.appendChild(el("p", "hint", until === null ? FREE.noEndText : FREE.untilBefore + dateOf(lastFree(until)) + FREE.untilAfter));
      // A move down scheduled before the plan was given still acts at Stripe on its day: its line and undo stay; a move
      // dropped, or a record held for a person, is said here too (rework 4 item 17).
      var gsched = schedLine(s, line);
      if (gsched !== null) c.appendChild(gsched);
      if (gsched === null && s.plan_change_dropped === true) {
        var gdh = el("p", "hint", CARD.down.dropped);
        gdh.id = "bc-dropped";
        c.appendChild(gdh);
      }
      if (s.plan_change_held === true) c.appendChild(el("p", "hint", CARD.stuck));
      // A move whose schedule was edited in Stripe: being checked (round 5 R5).
      if (s.plan_change_checking === true) c.appendChild(el("p", "hint", CARD.down.checking));
      if (freeSoon(s) !== null) acts.appendChild(subscribeLink(W.subscribe));
    } else if (s.state === "ending") {
      title.textContent = ${planTitle};
      c.appendChild(row(W.ends, dateOf(s.ends_at)));
      // A free plan that waits under the subscription follows it (migration 0050).
      var freeAfter = s.granted_after !== null && typeof s.granted_after === "object" && typeof s.granted_after.plan === "string" ? s.granted_after : null;
      if (freeAfter !== null) c.appendChild(row(FREE.afterThat, num(freeAfter.until) !== null ? freeAfter.plan + FREE.until + dateOf(lastFree(freeAfter.until)) : freeAfter.plan + FREE.free));
      else {
        c.appendChild(row(W.linksUntil, dateOf(s.links_until)));
        c.appendChild(row(W.contentRemoved, dateOf(s.removed_at)));
      }
      c.appendChild(el("p", "hint", W.endingText));
      if (s.manage === true) acts.appendChild(manageButton(line));
    } else if (s.state === "ended") {
      title.textContent = W.noSubscription;
      c.appendChild(num(s.free_plan_ended_at) !== null ? row(FREE.endedRow, dateOf(lastFree(s.free_plan_ended_at))) : row(W.endedRow, dateOf(s.ended_at)));
      // Without the removal's dates (no clock: an allowance set by hand) the two rows are left out.
      if (num(s.links_until) !== null) c.appendChild(row(W.linksUntil, dateOf(s.links_until)));
      if (num(s.removed_at) !== null) c.appendChild(row(W.contentRemoved, dateOf(s.removed_at)));
      c.appendChild(el("p", "hint", W.endedText));
      acts.appendChild(subscribeLink(W.subscribeAgain));
    } else {
      return;
    }
    c.appendChild(line);
    c.appendChild(acts);
    after.parentNode.insertBefore(c, after.nextSibling);
    return line;
  }
${PLAN_CHANGE_PART}
  // The two billing pages draw their own content.
  if (location.pathname === "${SUBSCRIBE_PATH}" || location.pathname === "${RETURN_PATH}") return;
  Dash.api("GET", "/api/v1/billing").then(function (res) {
    var s = res.data;
    if (res.status !== 200 || s === null || typeof s !== "object" || typeof s.state !== "string") return;
    strip(s);
    if (document.body.getAttribute("data-page") === "account") card(s);
  }, function () {});
})();
`;
}


/** The attribute that carries the price id a plan's option (or the box of a page of one plan) shows. */
const priceAttr = (offer: Offer, plan: "monthly" | "yearly" | "personal") => ` data-price="${offer.ids?.[plan] ?? ""}"`;

/**
 * The choice of plan above the box (0.1.76), on a site that sells the yearly price: two real
 * radio inputs in a group named by the page's heading, each inside its label (name, price, and
 * for the yearly one its note when it saves whole months), yearly first and chosen. Each input
 * carries the price id stated beside it, which the checkout must name. Arrow keys move between them
 * as in any radio group; the page's own stylesheet draws them (no style attribute).
 */
function yearlyChoice(offer: Offer): string {
  const w = SUBSCRIBE_YEARLY_WORDS;
  const note = offer.monthsFree !== undefined ? `<span class="tag ok plan-note">${monthsFreeWords(offer.monthsFree)}</span>` : "";
  return `  <fieldset class="plan-choice" id="plan-choice" aria-labelledby="h-page">
  <label class="plan-option"><input type="radio" name="plan" id="plan-yearly" value="yearly"${priceAttr(offer, "yearly")} checked><span class="plan-text"><span class="plan-name">${w.yearly}</span><span class="plan-price">${offer.yearly}</span>${note}</span></label>
  <label class="plan-option"><input type="radio" name="plan" id="plan-monthly" value="monthly"${priceAttr(offer, "monthly")}><span class="plan-text"><span class="plan-name">${w.monthly}</span><span class="plan-price">${offer.monthly}</span></span></label>
  </fieldset>
`;
}

/**
 * The choice of plan on a site that sells the Personal plan too, as the approved mockup draws it:
 * Personal first, then the yearly price (chosen) and the monthly one, each with its allowance; the
 * yearly one also with its note when it saves whole months. Without the yearly price: Personal and
 * the monthly one, which is then chosen. The same radio group as yearlyChoice, drawn by the same rules.
 */
function personalChoice(offer: Offer): string {
  const w = SUBSCRIBE_PERSONAL_WORDS;
  const yearly = offer.yearly !== undefined;
  const note = offer.monthsFree !== undefined ? ` <span class="tag ok plan-note">${monthsFreeWords(offer.monthsFree)}</span>` : "";
  return `  <fieldset class="plan-choice" id="plan-choice" aria-labelledby="h-page">
  <label class="plan-option"><input type="radio" name="plan" id="plan-personal" value="personal"${priceAttr(offer, "personal")}><span class="plan-text"><span class="plan-name">${w.personal}</span><span class="plan-price">${offer.personal}</span><span class="tag ok plan-note">${w.personalNote}</span></span></label>
${
  yearly
    ? `  <label class="plan-option"><input type="radio" name="plan" id="plan-yearly" value="yearly"${priceAttr(offer, "yearly")} checked><span class="plan-text"><span class="plan-name">${w.yearly}</span><span class="plan-price">${offer.yearly}</span><span class="tag ok plan-note">${w.essentialsNote}</span>${note}</span></label>
`
    : ""
}  <label class="plan-option"><input type="radio" name="plan" id="plan-monthly" value="monthly"${priceAttr(offer, "monthly")}${yearly ? "" : " checked"}><span class="plan-text"><span class="plan-name">${w.monthly}</span><span class="plan-price">${offer.monthly}</span><span class="tag ok plan-note">${w.essentialsNote}</span></span></label>
  </fieldset>
`;
}

function subscribeMain(offer: Offer | null, changed: boolean): string {
  // Prices not known right now: the plain sentence and the way back, no plan and no checkout box.
  if (offer === null) {
    return `  <section class="billing-page" aria-labelledby="h-page">
  <h1 id="h-page" tabindex="-1">${SUBSCRIBE_PERSONAL_WORDS.heading}</h1>
  <p class="message" id="subscribe-message" role="status" aria-live="polite">${PRICES_UNKNOWN}</p>
  <p><a href="/account" id="subscribe-back">${SUBSCRIBE_WORDS.back}</a></p>
  </section>`;
  }
  const personal = offer.personal !== undefined;
  const heading = personal ? SUBSCRIBE_PERSONAL_WORDS.heading : SUBSCRIBE_WORDS.heading;
  const summary = personal ? SUBSCRIBE_PERSONAL_WORDS.summary : subscribeSummary(offer);
  const choice = personal ? personalChoice(offer) : offer.yearly !== undefined ? yearlyChoice(offer) : "";
  // A page of one plan carries its plan and price on the box itself.
  const box = choice === "" ? ` data-plan="monthly"${priceAttr(offer, "monthly")}` : "";
  const notice = changed ? `  <p class="message" id="subscribe-changed" role="status" aria-live="polite">${PRICES_CHANGED}</p>\n` : "";
  return `  <section class="billing-page" aria-labelledby="h-page">
  <h1 id="h-page" tabindex="-1">${heading}</h1>
${notice}  <p class="sub" id="subscribe-summary">${summary}</p>
  <p class="hint" id="subscribe-seller">${SUBSCRIBE_WORDS.seller}</p>
  <p class="message" id="subscribe-message" role="status" aria-live="polite" hidden></p>
${choice}  <p class="checkout-loading" id="checkout-loading" role="status" aria-live="polite" hidden></p>
  <div class="checkout" id="checkout"${box}></div>
  <p><a href="/account" id="subscribe-back">${SUBSCRIBE_WORDS.back}</a></p>
  </section>`;
}

/**
 * The Subscribe page for the plans on sale (`offer`, null when the prices are not known right
 * now), made per request: the shell with Stripe's script loaded before the page's own (both
 * deferred, so in order), and nothing else of Stripe's in the document; with the prices not known,
 * no Stripe script at all (there is nothing to pay). `changed`: opened again after a checkout was
 * refused for a price that changed, with its sentence (PRICES_CHANGED).
 */
export function subscribeHtml(offer: Offer | null, changed = false): string {
  const html = dashHtml({ title: "Account", active: "account", main: subscribeMain(offer, changed), script: "/dash/billing-subscribe.js" });
  if (offer === null) return html;
  return html.replace('<script src="/dash/dash.js" defer></script>', `<script src="${STRIPE_JS_URL}" defer></script>\n<script src="/dash/dash.js" defer></script>`);
}

/**
 * The part both Subscribe scripts share for a refusal: the checkout refused while the prices are
 * not known (503 prices_unknown) shows the page's plain sentence; any other the dashboard's one
 * failure sentence.
 */
const UNKNOWN_PART = `  var PRICES_UNKNOWN = ${JSON.stringify(PRICES_UNKNOWN)};
  function sentenceOf(res) {
    var d = res !== null && typeof res === "object" ? res.data : null;
    return res !== null && typeof res === "object" && res.status === 503 && d !== null && typeof d === "object" && d.error === "prices_unknown" ? PRICES_UNKNOWN : Dash.failure(res);
  }`;

/** How long the choice must rest before the other plan's checkout is asked for, in milliseconds. */
const SETTLE_MS = 400;

/**
 * The payment box's line from the moment a plan is chosen until Stripe's form is mounted (p5), the
 * owner's approved words, word for word (2026-12-14). Shown at the top of the box (#checkout-loading,
 * just above the box Stripe mounts in, which must stay empty for Stripe), never beside the failure
 * sentence or the form.
 */
export const CHECKOUT_LOADING = "Loading the payment form…";

/**
 * The Subscribe page's one script, for every page it serves: it works from the page itself. The plan
 * and the price are those of the checked option (by its id, never its value), or, on a page of one
 * plan, those the box carries; it asks for that plan's checkout naming the price the page showed and
 * the page's colour scheme, `{ plan, price, scheme }` (d1: "dark" or "light", from /dash/theme.js),
 * and the server charges exactly that price or refuses, and makes Stripe's form dark for a dark page.
 * A change of the page's scheme is followed as a change of plan is (the form taken out at once, the
 * loading line, then the checkout of the new scheme) while a form is on its way, whatever changed it;
 * a mounted form only for this page's own Appearance switch, never for the system's scheme or another
 * tab; while nothing was started, or after a failure, it starts nothing. A change of the choice
 * takes the form out of the box at once and asks for the other plan's checkout once the choice has
 * rested SETTLE_MS (moving with the arrow keys makes one checkout, not one per key). One request at
 * a time: a change made meanwhile is asked for once it is answered, and a form for a plan no longer
 * chosen is never mounted. The server's answers it acts on: 409 already_subscribed (a payment
 * completed just before) goes to the Account page; 409 prices_changed opens the page again, with the
 * prices of now and PRICES_CHANGED; 503 prices_unknown shows PRICES_UNKNOWN; anything else the
 * dashboard's one failure sentence. A page with no checkout box (prices not known) asks nothing.
 * Come back to from the browser's cache, the page loads again.
 */
export const SUBSCRIBE_JS = `(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
${UNKNOWN_PART}
  var CHANGED = ${JSON.stringify(`${SUBSCRIBE_PATH}?changed=1`)};
  var AGAIN = ${JSON.stringify(PRICES_AGAIN)};
  var TRY_AGAIN = ${JSON.stringify(TRY_AGAIN)};
  var LOADING = ${JSON.stringify(CHECKOUT_LOADING)};
  // Refused again on the page opened again: the sentence, and a button that reloads once, on a click.
  var tried = false;
  function stuck() {
    framed(false);
    loading(false);
    var line = $("subscribe-message");
    line.textContent = AGAIN;
    line.hidden = false;
    if ($("subscribe-again") !== null) return;
    var b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.id = "subscribe-again";
    b.textContent = TRY_AGAIN;
    b.addEventListener("click", function () {
      if (tried) return;
      tried = true;
      b.disabled = true;
      location.reload();
    });
    line.parentNode.insertBefore(b, line.nextSibling);
  }
  // The box is framed as a light card (class "mounted", src/dash/style.ts) only while Stripe's
  // form is in it: never while the page waits, and never around the failure sentence.
  function framed(on) {
    var box = $("checkout");
    if (box !== null) box.classList[on ? "add" : "remove"]("mounted");
  }
  // The box's loading line (p5): shown from the moment a plan is chosen until Stripe's form is
  // mounted, and taken away on every other outcome. What is promised: never beside the failure
  // sentence (subscribe-message, hidden when the line shows) and never beside a mounted form.
  // Other parts of the page stay as they were and may show with it: the notice of a page opened
  // again for a changed price (subscribe-changed), and a Try again button stuck() left. Its words are
  // set as the failure sentence's are (textContent, then shown), so it is announced politely.
  function loading(on) {
    var l = $("checkout-loading");
    if (l === null) return;
    if (!on) {
      l.hidden = true;
      return;
    }
    $("subscribe-message").hidden = true;
    if (!l.hidden) return;
    l.textContent = LOADING;
    l.hidden = false;
  }
  function failed(res) {
    framed(false);
    loading(false);
    var line = $("subscribe-message");
    line.textContent = sentenceOf(res);
    line.hidden = false;
  }
  // The colour scheme the page is in now (d1): "dark" or "light", as /dash/theme.js says (the
  // account menu's Appearance, or the system's scheme under System); without it, light.
  function scheme() {
    try {
      return typeof DashTheme === "object" && DashTheme !== null && typeof DashTheme.scheme === "function" && DashTheme.scheme() === "dark" ? "dark" : "light";
    } catch (e) {
      return "light";
    }
  }
  // The plan chosen and the price the page shows for it: the checked option's, else the box's own.
  var OPTIONS = [["plan-personal", "personal"], ["plan-yearly", "yearly"], ["plan-monthly", "monthly"]];
  function chosen() {
    for (var i = 0; i < OPTIONS.length; i++) {
      var input = $(OPTIONS[i][0]);
      if (input !== null && input.checked) return { plan: OPTIONS[i][1], price: input.getAttribute("data-price") };
    }
    var box = $("checkout");
    var plan = box === null ? null : box.getAttribute("data-plan");
    return plan === null || plan === "" ? null : { plan: plan, price: box.getAttribute("data-price") };
  }
  // What the page wants now: the plan chosen, its price, and the page's scheme (d1).
  function wanted() {
    var c = chosen();
    if (c !== null) c.scheme = scheme();
    return c;
  }
  function keyOf(c) { return c === null ? null : c.plan + " " + c.price + " " + c.scheme; }
  var stripe = null;
  var current = null;
  var shown = null;
  var busy = false;
  // Takes Stripe's form out of the box, if one is in it.
  function clear() {
    var was = current;
    current = null;
    shown = null;
    framed(false);
    if (was === null) return;
    try {
      if (typeof was.destroy === "function") was.destroy();
      else if (typeof was.unmount === "function") was.unmount();
    } catch (e) {}
  }
  function done(key) {
    busy = false;
    if (keyOf(wanted()) !== key) later();
  }
  function changed() {
    if (keyOf(wanted()) !== shown) {
      clear();
      loading(true);
    }
    later();
  }
  // The page's scheme changed (d1). A form mounted, which someone may be typing in, is replaced only
  // when the change is this page's own Appearance switch (cause "choice", told on every use of it),
  // and only when its scheme is not the page's now (changed() compares): the system's scheme under
  // System and a choice from another tab leave it as it is, in its colours until the next checkout
  // request. A form on its way (nothing mounted) follows every change, as a change of plan does (taken
  // out at once, asked again once it rests). With none started, or after a failure, nothing starts.
  function schemeChanged(now, cause) {
    if (shown === null && !busy && timer === null) return;
    // A pick that leaves the mounted form right starts nothing, not even the settle timer, which a
    // system or storage change could otherwise turn into a replacement.
    if (shown !== null && (cause !== "choice" || keyOf(wanted()) === shown)) return;
    changed();
  }
  var timer = null;
  function later() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; load(); }, ${SETTLE_MS});
  }
  function load() {
    var c = wanted();
    var key = keyOf(c);
    if (busy || c === null || key === shown) return;
    busy = true;
    clear();
    $("subscribe-message").hidden = true;
    loading(true);
    Dash.api("POST", "/api/v1/billing/checkout", { plan: c.plan, price: c.price, scheme: c.scheme }).then(function (res) {
      var d = res.data;
      var error = d !== null && typeof d === "object" ? d.error : null;
      if (res.status === 409 && error === "already_subscribed") {
        busy = false;
        loading(false);
        location.replace("/account");
        return;
      }
      // The price changed (409), or the page is older than this script (400): the page again, once;
      // on the page opened again (it holds the sentence), the sentence and the button instead.
      if ((res.status === 409 && error === "prices_changed") || (res.status === 400 && error === "bad_request")) {
        busy = false;
        loading(false);
        if ($("subscribe-changed") === null) location.replace(CHANGED);
        else stuck();
        return;
      }
      if (res.status !== 200 || d === null || typeof d !== "object" || typeof d.client_secret !== "string" || typeof d.publishable_key !== "string") {
        failed(res);
        done(key);
        return;
      }
      // Chosen otherwise meanwhile: this form is never shown.
      if (keyOf(wanted()) !== key) {
        done(key);
        return;
      }
      var secret = d.client_secret;
      try {
        if (stripe === null) stripe = window.Stripe(d.publishable_key);
        Promise.resolve(stripe.createEmbeddedCheckoutPage({ clientSecret: secret })).then(function (checkout) {
          if (keyOf(wanted()) !== key) {
            try { if (typeof checkout.destroy === "function") checkout.destroy(); } catch (e) {}
            done(key);
            return;
          }
          // A form that cannot be mounted is a failure like any other (p5): the sentence, never the line left.
          try {
            checkout.mount("#checkout");
          } catch (e) {
            try { if (typeof checkout.destroy === "function") checkout.destroy(); } catch (e2) {}
            failed(null);
            done(key);
            return;
          }
          current = checkout;
          shown = key;
          // Mounted for what the page wants now (checked just above): a settle timer still pending is
          // spent, so it can never replace this form after a change of the system's scheme or another
          // tab's choice. A plan or a switch used after this schedules its own.
          if (timer !== null) {
            clearTimeout(timer);
            timer = null;
          }
          loading(false);
          framed(true);
          done(key);
        }, function () { failed(null); done(key); });
      } catch (e) {
        failed(null);
        done(key);
      }
    }, function () { failed(null); done(key); });
  }
  // Come back to from the browser's cache (Back after the Account page): asked again from the start.
  window.addEventListener("pageshow", function (e) {
    if (e.persisted) location.reload();
  });
  Dash.start(function () {
    // Prices not known right now: the page holds no checkout box and nothing is asked.
    if ($("checkout") === null) return;
    // Stripe's script did not load: nothing is asked of the server.
    if (typeof window.Stripe !== "function") {
      failed(null);
      return;
    }
    OPTIONS.forEach(function (o) {
      var input = $(o[0]);
      if (input !== null) input.addEventListener("change", changed);
    });
    try {
      if (typeof DashTheme === "object" && DashTheme !== null && typeof DashTheme.onChange === "function") DashTheme.onChange(schemeChanged);
    } catch (e) {}
    load();
  });
})();
`;

/** The return page's sentence for a Personal subscriber, in place of the one that names 5 GB. */
// UNAPPROVED wording (parallel to the approved "You now have 5 GB. Your receipt is on its way by email from Link.")
export const RETURN_PERSONAL_DONE = "You now have 1 GB. Your receipt is on its way by email from Link.";

const RETURN_MAIN = `  <section class="billing-page" aria-live="polite">
  <div class="card" id="return-waiting" hidden>
    <h1 class="card-title">Confirming your payment</h1>
    <p class="sub">This usually takes a few seconds. You can leave this page; your account updates by itself.</p>
  </div>
  <div class="card" id="return-done" hidden>
    <h1 class="card-title">You're subscribed</h1>
    <p class="sub">You now have 5 GB. Your receipt is on its way by email from Link.</p>
    <div class="two"><a class="btn" href="/tours">Go to your tours</a></div>
  </div>
  <div class="card" id="return-left" hidden>
    <h1 class="card-title">No payment was made</h1>
    <p class="sub">Nothing has changed. You can subscribe whenever you're ready.</p>
    <div class="two"><a class="btn quiet" href="/account">Back to your account</a></div>
  </div>
  </section>`;

export const RETURN_HTML = dashHtml({ title: "Account", active: "account", main: RETURN_MAIN, script: "/dash/billing-return.js" });

/**
 * How the return page waits, within LIMITS_BILLING.checkoutState: it asks Stripe about the
 * checkout (with session_id) at most CHECKOUT_ASKS times, and otherwise reads the workspace's
 * own stored state, which asks Stripe nothing, with a wait that grows from POLL_FIRST_MS to
 * POLL_MOST_MS, at most POLLS times in all.
 */
const CHECKOUT_ASKS = 3;
const POLL_FIRST_MS = 2000;
const POLL_MOST_MS = 15000;
const POLLS = 60;

export const RETURN_JS = returnJs();

/** The return page's script on a site that sells the Personal plan: a Personal subscriber is told its own 1 GB. */
export const RETURN_PERSONAL_JS = (() => {
  const from = `      if (SUBSCRIBED.indexOf(s.state) >= 0) {
        show("return-done");`;
  if (RETURN_JS.split(from).length !== 2) throw new Error("the return script's subscribed state is not where it was");
  return RETURN_JS.replace(
    '  var SUBSCRIBED = ["subscribed", "past_due", "ending"];',
    `  var SUBSCRIBED = ["subscribed", "past_due", "ending"];
  var PERSONAL = ${JSON.stringify(PERSONAL_PLAN_NAME)};
  var DONE_PERSONAL = ${JSON.stringify(RETURN_PERSONAL_DONE)};`,
  ).replace(
    from,
    `      if (SUBSCRIBED.indexOf(s.state) >= 0) {
        // A Personal subscriber is told its own allowance.
        var done = s.plan === PERSONAL ? $("return-done").querySelector("p.sub") : null;
        if (done !== null) done.textContent = DONE_PERSONAL;
        show("return-done");`,
  );
})();

function returnJs(): string {
  return `(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  var SUBSCRIBED = ["subscribed", "past_due", "ending"];
  function show(id) {
    ["return-waiting", "return-done", "return-left"].forEach(function (x) { $(x).hidden = x !== id; });
  }
  // The checkout's id Stripe put in the address, when it is of a checkout's shape; else none.
  var match = /(?:^|&)session_id=(cs_[A-Za-z0-9_]{1,250})(?:&|$)/.exec(location.search.slice(1));
  var CHECKOUT_ASKS = ${CHECKOUT_ASKS};
  var asks = 0;
  var tries = 0;
  var wait = ${POLL_FIRST_MS};
  // The checkout's state is asked only while it may tell something new: first, and after Stripe could not be asked.
  var askCheckout = match !== null;
  function later() {
    if (tries >= ${POLLS}) return;
    setTimeout(look, wait);
    wait = Math.min(Math.round(wait * 1.5), ${POLL_MOST_MS});
  }
  function look() {
    tries += 1;
    var withCheckout = askCheckout && asks < CHECKOUT_ASKS;
    if (withCheckout) asks += 1;
    Dash.api("GET", "/api/v1/billing" + (withCheckout ? "?session_id=" + match[1] : "")).then(function (res) {
      var s = res.data;
      if (res.status === 429) { show("return-waiting"); askCheckout = false; later(); return; }
      if (res.status !== 200 || s === null || typeof s !== "object") {
        $("dash-load").textContent = Dash.failure(res);
        return;
      }
      if (SUBSCRIBED.indexOf(s.state) >= 0) {
        show("return-done");
        return;
      }
      // Stripe is still confirming the payment: wait for its notice.
      if (s.confirming === true) {
        show("return-waiting");
        askCheckout = false;
        later();
        return;
      }
      if (withCheckout) {
        // Paid at Stripe and the notice not taken yet, or Stripe could not be asked: wait.
        if (s.checkout === "complete" || s.checkout === "unknown") {
          show("return-waiting");
          askCheckout = s.checkout === "unknown";
          later();
          return;
        }
        // Still open, expired, or no checkout of this workspace: nothing was paid.
        show("return-left");
        return;
      }
      // Waiting on the workspace's own state only.
      if (!$("return-waiting").hidden) { later(); return; }
      show("return-left");
    }, function () {
      $("dash-load").textContent = Dash.failure(null);
    });
  }
  Dash.start(function () { look(); });
})();
`;
}
