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
// On a site that also sells the yearly price (STRIPE_PRICE_ID_YEARLY, 0.1.76) the Subscribe page,
// its script and the billing script are their yearly variants (SUBSCRIBE_YEARLY_HTML,
// SUBSCRIBE_YEARLY_JS, BILLING_YEARLY_JS): the summary names both prices, a choice of the two
// plans (yearly first and chosen) stands above the box, the trial card names both prices, and
// the plan's title names the subscription's own price. Every new sentence is the owner's
// approved wording. Without the setting the pages and the Subscribe script are the ones of before;
// the billing script differs in one thing only: a subscription stored on a yearly price (the
// setting removed since) keeps its own title, "..., $70 a year". The shared stylesheet holds the
// choice's .plan-* rules on every site, used only where the choice is shown.
//
// On a site that also sells the Personal plan (STRIPE_PRICE_ID_PERSONAL) the Subscribe page is
// the approved Personal mockup's (SUBSCRIBE_PERSONAL_HTML: three options, Personal first, the
// yearly one chosen; without the yearly price, SUBSCRIBE_PERSONAL_NO_YEARLY_HTML: Personal and
// monthly, monthly chosen), with its script (SUBSCRIBE_PERSONAL_JS, the yearly variant's with a
// third option), the return page's script tells a Personal subscriber its own 1 GB
// (RETURN_PERSONAL_JS), and the billing script's trial card names every plan on sale. On every
// site the billing script gives a subscription stored on the Personal plan its own title,
// "Mythicshot Personal, $36 a year", which no other workspace is shown. Every sentence beyond the
// mockup's and the plan's constants is marked UNAPPROVED wording.
import { BOTH_PRICES_WORDS, MONTHLY_PRICE_WORDS, PERSONAL_PLAN_NAME, PERSONAL_PRICE_WORDS, PLAN_NAME, RETURN_PATH, SUBSCRIBE_PATH, YEARLY_PRICE_WORDS, personalOfferWords } from "../billing-rules.ts";
import { DOWNLOAD_ALL_BUILT } from "../removal-rules.ts";
import { STRIPE_JS_URL } from "../stripe.ts";
import { dashHtml } from "./shell.ts";

/** The Subscribe page's wording (approved by the owner), one sentence each. */
export const SUBSCRIBE_WORDS = {
  heading: "Subscribe to Mythicshot Essentials",
  summary: "$7 a month, plus tax where it applies. 5 GB for tours, images and clips. Cancel any time.",
  seller: "The payment form below is run by Stripe. The seller is Link, a Stripe company, so your receipt and card statement show Link, not Mythicshot. We never see your card.",
  back: "Back to your account",
} as const;

/**
 * The Subscribe page's wording on a site that sells the yearly price too (approved by the owner,
 * 0.1.76): the summary in place of SUBSCRIBE_WORDS.summary, and the two options of the choice,
 * each a name and a price, the yearly one with its note.
 */
export const SUBSCRIBE_YEARLY_WORDS = {
  summary: `${BOTH_PRICES_WORDS}, plus tax where it applies. 5 GB for tours, images and clips. Cancel any time.`,
  yearly: "Yearly",
  yearlyPrice: YEARLY_PRICE_WORDS,
  yearlyNote: "2 months free",
  monthly: "Monthly",
  monthlyPrice: MONTHLY_PRICE_WORDS,
} as const;

/**
 * The Subscribe page's wording on a site that sells the Personal plan too (the approved mockup,
 * .personal-subscribe-mockup.html): the heading and the summary in place of SUBSCRIBE_WORDS', and
 * each option's name, price and notes.
 */
export const SUBSCRIBE_PERSONAL_WORDS = {
  heading: "Subscribe to Mythicshot",
  summary: "Choose a plan. Tax is added where it applies. Cancel any time.",
  personal: "Personal",
  personalPrice: PERSONAL_PRICE_WORDS,
  personalNote: "1 GB",
  yearly: "Essentials, yearly",
  yearlyPrice: YEARLY_PRICE_WORDS,
  essentialsNote: "5 GB",
  yearlyNote: "2 months free",
  monthly: "Essentials, monthly",
  monthlyPrice: MONTHLY_PRICE_WORDS,
} as const;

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
  ? `    if (s.state === "ended" || s.state === "trial_over" || (s.state === "trial" && kind === "warn")) text = text.concat(downloadParts());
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
export const TRIAL_REMOVAL_WORDS = { on: " On ", rest: " your content is permanently removed unless you subscribe." } as const;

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
  removed: " they are removed.",
  lastPayment: "Your last payment didn't go through.",
  tryAgain: " We'll try again. Update your card to keep your subscription.",
  ended: "Your subscription has ended.",
  endedRest: " You can view, download and delete, but not publish. Your links stay up until ",
  endedAnd: ", and everything is removed on ",
  subscribe: "Subscribe",
  subscribeAgain: "Subscribe again",
  manage: "Manage subscription",
  trial: "Trial",
  used: " used",
  trialEnds: "Trial ends",
  afterThat: "After that",
  contentRemovedAfter: "Your content is removed",
  trialText: "Subscribe for $7 a month to get 5 GB and keep everything.",
  planTitle: "Mythicshot Essentials, $7 a month",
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
 * The Billing card's words on a site that sells the yearly price too (approved by the owner,
 * 0.1.76): the trial's sentence names both prices, and a yearly subscription's title its own.
 */
export const YEARLY_CARD_WORDS = {
  trialText: `Subscribe for ${BOTH_PRICES_WORDS} to get 5 GB and keep everything.`,
  planTitleYearly: `${PLAN_NAME}, ${YEARLY_PRICE_WORDS}`,
} as const;

/**
 * The Billing card's words for the Personal plan: a Personal subscription's title (the plan's name
 * and price, on every site), and on a site that sells it the trial's sentence naming every plan on
 * sale, with and without the yearly price.
 */
export const PERSONAL_CARD_WORDS = {
  // UNAPPROVED wording (the title, parallel to the approved "Mythicshot Essentials, $70 a year")
  planTitlePersonal: `${PERSONAL_PLAN_NAME}, ${PERSONAL_PRICE_WORDS}`,
  // UNAPPROVED wording (both trial sentences, parallel to the approved "Subscribe for ... to get 5 GB and keep everything.")
  trialText: `Subscribe to ${personalOfferWords(true)} and keep everything.`,
  trialTextNoYearly: `Subscribe to ${personalOfferWords(false)} and keep everything.`,
} as const;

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
 * The billing script. The plan's title follows the answer's `plan` and `interval` on every site,
 * so a Personal or yearly subscription keeps its own title also once its setting is removed.
 * `yearly`: the site sells the yearly price too, and the trial's sentence names both prices.
 * `personal`: the site sells the Personal plan too, and the trial's sentence names every plan.
 */
function billingJs(yearly: boolean, personal = false): string {
  const words = {
    ...WORDS,
    ...(yearly ? { trialText: YEARLY_CARD_WORDS.trialText } : {}),
    ...(personal ? { trialText: yearly ? PERSONAL_CARD_WORDS.trialText : PERSONAL_CARD_WORDS.trialTextNoYearly } : {}),
    planTitleYearly: YEARLY_CARD_WORDS.planTitleYearly,
    personalName: PERSONAL_PLAN_NAME,
    planTitlePersonal: PERSONAL_CARD_WORDS.planTitlePersonal,
  };
  const planTitle = 's.plan === W.personalName ? W.planTitlePersonal : s.interval === "year" ? W.planTitleYearly : W.planTitle';
  return `(function () {
  "use strict";
  var W = ${JSON.stringify(words)};
  var OVER = ${JSON.stringify(TRIAL_OVER_WORDS)};
  var REMOVAL = ${JSON.stringify(TRIAL_REMOVAL_WORDS)};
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
    if (s.state === "trial" && days !== null && days > 7) {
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
    } else if (s.state === "past_due") {
      kind = "warn";
      text = [[W.lastPayment, true], [W.tryAgain, false]];
      action = s.manage === true ? manageButton(line) : null;
    } else if (s.state === "ended") {
      kind = "bad";
      // An ended workspace on no removal clock (an allowance set by hand) has no dates: the
      // sentence ends before them (0.1.62), in the same approved words.
      text = num(s.links_until) !== null && num(s.removed_at) !== null
        ? [[W.ended, true], [W.endedRest + dateOf(s.links_until) + W.endedAnd + dateOf(s.removed_at) + W.stop, false]]
        : [[W.ended, true], [W.endedRest.slice(0, W.endedRest.indexOf(" Your links")), false]];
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
  function row(label, value) {
    var r = el("div", "row");
    r.appendChild(el("span", "", label));
    r.appendChild(el("span", "r", value));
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
    var c = el("div", "card billing-card");
    c.id = "billing-card";
    var line = message();
    var acts = el("div", "two");
    var title = el("h2", "card-title");
    title.id = "h-billing";
    c.appendChild(title);
    if (s.state === "trial" || s.state === "trial_over") {
      title.textContent = W.trial;
      meter(c, s);
      c.appendChild(row(s.state === "trial_over" ? OVER.row : W.trialEnds, dateOf(s.trial_ends_at)));
      c.appendChild(row(W.afterThat, W.contentRemovedAfter));
      c.appendChild(el("p", "hint", W.trialText));
      acts.appendChild(subscribeLink(W.subscribe));
    } else if (s.state === "subscribed" || s.state === "past_due") {
      title.textContent = ${planTitle};
      meter(c, s);
      c.appendChild(row(W.nextPayment, dateOf(s.next_payment_at)));
      c.appendChild(row(W.soldBy, W.link));
      c.appendChild(el("p", "hint", W.subscribedText));
      if (s.manage === true) acts.appendChild(manageButton(line));
    } else if (s.state === "ending") {
      title.textContent = ${planTitle};
      c.appendChild(row(W.ends, dateOf(s.ends_at)));
      c.appendChild(row(W.linksUntil, dateOf(s.links_until)));
      c.appendChild(row(W.contentRemoved, dateOf(s.removed_at)));
      c.appendChild(el("p", "hint", W.endingText));
      if (s.manage === true) acts.appendChild(manageButton(line));
    } else if (s.state === "ended") {
      title.textContent = W.noSubscription;
      c.appendChild(row(W.endedRow, dateOf(s.ended_at)));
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
  }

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

export const BILLING_JS = billingJs(false);
/** The billing script of a site that sells the yearly price too: the trial's sentence names both prices. */
export const BILLING_YEARLY_JS = billingJs(true);
/** The billing script of a site that sells the Personal plan too, with and without the yearly price: the trial's sentence names every plan on sale. */
export const BILLING_PERSONAL_JS = billingJs(true, true);
export const BILLING_PERSONAL_NO_YEARLY_JS = billingJs(false, true);

/**
 * The choice of plan above the box (0.1.76), on a site that sells the yearly price: two real
 * radio inputs in a group named by the page's heading, each inside its label (name, price, and
 * for the yearly one its note), yearly first and chosen. Arrow keys move between them as in any
 * radio group; the page's own stylesheet draws them (no style attribute, no script of its own).
 */
const PLAN_CHOICE = `  <fieldset class="plan-choice" id="plan-choice" aria-labelledby="h-page">
  <label class="plan-option"><input type="radio" name="plan" id="plan-yearly" value="yearly" checked><span class="plan-text"><span class="plan-name">${SUBSCRIBE_YEARLY_WORDS.yearly}</span><span class="plan-price">${SUBSCRIBE_YEARLY_WORDS.yearlyPrice}</span><span class="tag ok plan-note">${SUBSCRIBE_YEARLY_WORDS.yearlyNote}</span></span></label>
  <label class="plan-option"><input type="radio" name="plan" id="plan-monthly" value="monthly"><span class="plan-text"><span class="plan-name">${SUBSCRIBE_YEARLY_WORDS.monthly}</span><span class="plan-price">${SUBSCRIBE_YEARLY_WORDS.monthlyPrice}</span></span></label>
  </fieldset>
`;

/**
 * The choice of plan on a site that sells the Personal plan too, as the approved mockup draws it:
 * Personal first, then the yearly price (chosen) and the monthly one, each with its allowance; the
 * yearly one also with its note. Without the yearly price: Personal and the monthly one, which is
 * then chosen. The same radio group as PLAN_CHOICE, drawn by the same rules.
 */
function personalChoice(yearly: boolean): string {
  const w = SUBSCRIBE_PERSONAL_WORDS;
  return `  <fieldset class="plan-choice" id="plan-choice" aria-labelledby="h-page">
  <label class="plan-option"><input type="radio" name="plan" id="plan-personal" value="personal"><span class="plan-text"><span class="plan-name">${w.personal}</span><span class="plan-price">${w.personalPrice}</span><span class="tag ok plan-note">${w.personalNote}</span></span></label>
${
  yearly
    ? `  <label class="plan-option"><input type="radio" name="plan" id="plan-yearly" value="yearly" checked><span class="plan-text"><span class="plan-name">${w.yearly}</span><span class="plan-price">${w.yearlyPrice}</span><span class="tag ok plan-note">${w.essentialsNote}</span> <span class="tag ok plan-note">${w.yearlyNote}</span></span></label>
`
    : ""
}  <label class="plan-option"><input type="radio" name="plan" id="plan-monthly" value="monthly"${yearly ? "" : " checked"}><span class="plan-text"><span class="plan-name">${w.monthly}</span><span class="plan-price">${w.monthlyPrice}</span><span class="tag ok plan-note">${w.essentialsNote}</span></span></label>
  </fieldset>
`;
}

/** Which Subscribe page: the monthly price alone, with the yearly one, or with the Personal plan (with or without the yearly price). */
type SubscribeKind = "monthly" | "yearly" | "personal" | "personal_no_yearly";

function subscribeMain(kind: SubscribeKind): string {
  const personal = kind === "personal" || kind === "personal_no_yearly";
  const heading = personal ? SUBSCRIBE_PERSONAL_WORDS.heading : SUBSCRIBE_WORDS.heading;
  const summary = personal ? SUBSCRIBE_PERSONAL_WORDS.summary : kind === "yearly" ? SUBSCRIBE_YEARLY_WORDS.summary : SUBSCRIBE_WORDS.summary;
  const choice = personal ? personalChoice(kind === "personal") : kind === "yearly" ? PLAN_CHOICE : "";
  return `  <section class="billing-page" aria-labelledby="h-page">
  <h1 id="h-page" tabindex="-1">${heading}</h1>
  <p class="sub" id="subscribe-summary">${summary}</p>
  <p class="hint" id="subscribe-seller">${SUBSCRIBE_WORDS.seller}</p>
  <p class="message" id="subscribe-message" role="status" aria-live="polite" hidden></p>
${choice}  <div class="checkout" id="checkout"></div>
  <p><a href="/account" id="subscribe-back">${SUBSCRIBE_WORDS.back}</a></p>
  </section>`;
}

/**
 * The Subscribe page: the shell with Stripe's script loaded before the page's own (both
 * deferred, so in order), and nothing else of Stripe's in the document.
 */
function subscribeHtml(kind: SubscribeKind): string {
  return dashHtml({ title: "Account", active: "account", main: subscribeMain(kind), script: "/dash/billing-subscribe.js" }).replace(
    '<script src="/dash/dash.js" defer></script>',
    `<script src="${STRIPE_JS_URL}" defer></script>\n<script src="/dash/dash.js" defer></script>`,
  );
}

export const SUBSCRIBE_HTML = subscribeHtml("monthly");
/** The Subscribe page of a site that sells the yearly price too: the summary naming both, and the choice above the box. */
export const SUBSCRIBE_YEARLY_HTML = subscribeHtml("yearly");
/** The Subscribe page of a site that sells the Personal plan too (the approved mockup): its heading and summary, and the choice of three above the box. */
export const SUBSCRIBE_PERSONAL_HTML = subscribeHtml("personal");
/** The same without the yearly price: the choice of Personal and the monthly price, the monthly one chosen. */
export const SUBSCRIBE_PERSONAL_NO_YEARLY_HTML = subscribeHtml("personal_no_yearly");

export const SUBSCRIBE_JS = `(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  // The box is framed as a light card (class "mounted", src/dash/style.ts) only while Stripe's
  // form is in it: never while the page waits, and never around the failure sentence.
  function framed(on) {
    var box = $("checkout");
    if (box !== null) box.classList[on ? "add" : "remove"]("mounted");
  }
  function failed(res) {
    framed(false);
    var line = $("subscribe-message");
    line.textContent = Dash.failure(res);
    line.hidden = false;
  }
  Dash.start(function () {
    // Stripe's script did not load: nothing is asked of the server.
    if (typeof window.Stripe !== "function") {
      failed(null);
      return;
    }
    Dash.api("POST", "/api/v1/billing/checkout").then(function (res) {
      var d = res.data;
      if (res.status !== 200 || d === null || typeof d !== "object" || typeof d.client_secret !== "string" || typeof d.publishable_key !== "string") {
        failed(res);
        return;
      }
      var secret = d.client_secret;
      try {
        var stripe = window.Stripe(d.publishable_key);
        Promise.resolve(stripe.createEmbeddedCheckoutPage({ clientSecret: secret })).then(function (checkout) {
          checkout.mount("#checkout");
          framed(true);
        }, function () { failed(null); });
      } catch (e) {
        failed(null);
      }
    }, function () { failed(null); });
  });
})();
`;

/**
 * The Subscribe page's script with the choice of plan (0.1.76). It asks for the checkout of the
 * plan chosen, `{ plan: "yearly" }` or `{ plan: "monthly" }`, never a price: the server charges
 * only its own price for that plan. At the start the plan is the one chosen in the page (yearly).
 * A change of the choice takes the form out of the box and asks for the other plan's checkout
 * (the server closes the one before at Stripe). A change is asked for once the choice has rested
 * for SETTLE_MS, so moving through the options with the arrow keys makes one checkout, not one per
 * key. One request at a time: a change made meanwhile is asked for once it is answered, and a form
 * for a plan no longer chosen is never mounted. When the server says the workspace is subscribed
 * already (409 already_subscribed: a payment completed just before a change), the page goes to the
 * Account page, which shows the subscription, instead of the failure sentence, in place of this
 * page in the history; come back to from the browser's cache, the page loads again. A change takes
 * the form out of the box at once: only the request waits for the choice to rest.
 */
/** How long the choice must rest before the other plan's checkout is asked for, in milliseconds. */
const SETTLE_MS = 400;

export const SUBSCRIBE_YEARLY_JS = `(function () {
  "use strict";
  var $ = function (id) { return document.getElementById(id); };
  // The box is framed as a light card (class "mounted", src/dash/style.ts) only while Stripe's
  // form is in it: never while the page waits, and never around the failure sentence.
  function framed(on) {
    var box = $("checkout");
    if (box !== null) box.classList[on ? "add" : "remove"]("mounted");
  }
  function failed(res) {
    framed(false);
    var line = $("subscribe-message");
    line.textContent = Dash.failure(res);
    line.hidden = false;
  }
  // The plan chosen in the page: the monthly one only when its input is checked.
  function chosen() {
    var monthly = $("plan-monthly");
    return monthly !== null && monthly.checked ? "monthly" : "yearly";
  }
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
  function done(plan) {
    busy = false;
    if (chosen() !== plan) later();
  }
  // A change takes the form of the other plan out of the box at once, so nothing payable stands
  // beside a choice it is not for; its checkout is asked for once the choice has rested.
  function changed() {
    if (chosen() !== shown) clear();
    later();
  }
  var timer = null;
  function later() {
    if (timer !== null) clearTimeout(timer);
    timer = setTimeout(function () { timer = null; load(); }, ${SETTLE_MS});
  }
  function load() {
    var plan = chosen();
    if (busy || plan === shown) return;
    busy = true;
    clear();
    $("subscribe-message").hidden = true;
    Dash.api("POST", "/api/v1/billing/checkout", { plan: plan }).then(function (res) {
      var d = res.data;
      if (res.status === 409 && d !== null && typeof d === "object" && d.error === "already_subscribed") {
        busy = false;
        location.replace("/account");
        return;
      }
      if (res.status !== 200 || d === null || typeof d !== "object" || typeof d.client_secret !== "string" || typeof d.publishable_key !== "string") {
        failed(res);
        done(plan);
        return;
      }
      // Chosen otherwise meanwhile: this form is never shown.
      if (chosen() !== plan) {
        done(plan);
        return;
      }
      var secret = d.client_secret;
      try {
        if (stripe === null) stripe = window.Stripe(d.publishable_key);
        Promise.resolve(stripe.createEmbeddedCheckoutPage({ clientSecret: secret })).then(function (checkout) {
          if (chosen() !== plan) {
            try { if (typeof checkout.destroy === "function") checkout.destroy(); } catch (e) {}
            done(plan);
            return;
          }
          checkout.mount("#checkout");
          current = checkout;
          shown = plan;
          framed(true);
          done(plan);
        }, function () { failed(null); done(plan); });
      } catch (e) {
        failed(null);
        done(plan);
      }
    }, function () { failed(null); done(plan); });
  }
  // Come back to from the browser's cache (Back after the Account page): asked again from the start.
  window.addEventListener("pageshow", function (e) {
    if (e.persisted) location.reload();
  });
  Dash.start(function () {
    // Stripe's script did not load: nothing is asked of the server.
    if (typeof window.Stripe !== "function") {
      failed(null);
      return;
    }
    ["plan-yearly", "plan-monthly"].forEach(function (id) {
      var input = $(id);
      if (input !== null) input.addEventListener("change", changed);
    });
    load();
  });
})();
`;

/**
 * The Subscribe page's script on a site that sells the Personal plan too: the yearly variant's,
 * with the plan read from whichever of the page's options is checked (by its id, never its value)
 * and `fallback` (the option the page chose) when none is. It asks for the checkout of that plan by
 * name, as the yearly variant does.
 */
function subscribePersonalJs(fallback: "yearly" | "monthly"): string {
  const swaps: [string, string][] = [
    [
      `  // The plan chosen in the page: the monthly one only when its input is checked.
  function chosen() {
    var monthly = $("plan-monthly");
    return monthly !== null && monthly.checked ? "monthly" : "yearly";
  }`,
      `  // The plan chosen in the page: the one whose input is checked, else the one the page chose.
  var PLANS = [["plan-personal", "personal"], ["plan-yearly", "yearly"], ["plan-monthly", "monthly"]];
  function chosen() {
    for (var i = 0; i < PLANS.length; i++) {
      var input = $(PLANS[i][0]);
      if (input !== null && input.checked) return PLANS[i][1];
    }
    return ${JSON.stringify(fallback)};
  }`,
    ],
    [
      `    ["plan-yearly", "plan-monthly"].forEach(function (id) {
      var input = $(id);`,
      `    PLANS.forEach(function (p) {
      var input = $(p[0]);`,
    ],
  ];
  let js = SUBSCRIBE_YEARLY_JS;
  for (const [from, to] of swaps) {
    if (js.split(from).length !== 2) throw new Error("the Subscribe script's choice is not where it was");
    js = js.replace(from, to);
  }
  return js;
}

export const SUBSCRIBE_PERSONAL_JS = subscribePersonalJs("yearly");
export const SUBSCRIBE_PERSONAL_NO_YEARLY_JS = subscribePersonalJs("monthly");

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
