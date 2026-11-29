// The Settings page of the dashboard, /settings, as in the approved Settings mockup: how the
// workspace's shared pages look to the people it sends them to. Its one card, "Shared pages",
// holds the credit line's switch (src/credit.ts), which was the Account page's until this
// version: one checkbox, on while the workspace's tours, images and clips show "Made with
// Mythicshot". The mockup's other cards are planned and not built here.
//
// The page asks GET /api/v1/workspace/credit-line once it knows who is signed in. When the
// answer says may_hide, the box can be changed: a change asks PUT /api/v1/workspace/credit-line
// at once; while that runs the box is disabled, and a request that fails puts the box back and
// says the dashboard's own failure sentence (Dash.failure) in the status line under it.
//
// When the workspace may not switch the line off, the card still shows: the box is disabled,
// ticked while the line shows (unticked while the site's CREDIT_LINE setting has the line off
// everywhere), and one lock line under it says why, from the answer's `locked` ("trial",
// "personal", "lapsed" or "site_off"), with a link "See the plans" to the Subscribe page for a
// trial and a lapsed subscription (not for Personal: the Subscribe page refuses a live
// subscription). Those locks exist only on a site with billing (creditRuleOf), so the link shows
// only where the Subscribe page is served. The lock line is in the box's aria-describedby. A PUT
// answered 409 (the plan changed since the page asked) asks the switch again and shows that.
//
// The body is fixed text; the script fills the lock line through textContent and shows or hides
// the fixed link, so nothing the server answers can become markup or an address. A first request
// that fails says the failure sentence where the page loads, and the card stays hidden.
import { SUBSCRIBE_PATH } from "../billing-rules.ts";
import { escapeHtml } from "../signin/invite.ts";
import { dashHtml } from "./shell.ts";

/** The switch's words, approved by the owner on 2026-11-29. They are the only words of the switch, set here and nowhere else. */
export const CREDIT_SWITCH_WORDS = {
  label: "Show \"Made with Mythicshot\" on shared pages",
  help: "A small line under your tours, images and clips that links to Mythicshot.",
} as const;

/** The page's heading and the line under it, and the card's title, as the mockup has them. */
export const SETTINGS_WORDS = {
  title: "Settings",
  sub: "How your workspace's shared pages look to the people you send them to.",
  card: "Shared pages",
  plans: "See the plans",
} as const;

/** The lock line's approved sentences, by the answer's `locked`. */
export const CREDIT_LOCK_WORDS = {
  personal: "Mythicshot Personal always shows this line. Mythicshot Essentials can switch it off.",
  trial: "A trial always shows this line and a small Mythicshot stamp on the picture. Both rules end when you subscribe to Mythicshot Essentials.",
} as const;

/**
 * UNAPPROVED wording: the lock line for the two locks the mockup has no sentence for, proposed
 * for the owner's approval; swap these two strings once approved. `lapsed`: a canceled or unpaid
 * subscription, which always shows the line. `site_off`: the site's CREDIT_LINE=off, which shows
 * no line anywhere.
 */
export const CREDIT_LOCK_UNAPPROVED = {
  lapsed: "Your subscription has ended, so this line always shows. Subscribe to Mythicshot Essentials again to switch it off.",
  site_off: "This site shows no \"Made with Mythicshot\" line on any shared page, so there is nothing to switch.",
} as const;

/** Every lock line, by the answer's `locked`; the locks with "See the plans" are the plan's. */
const LOCK_LINES = { ...CREDIT_LOCK_WORDS, ...CREDIT_LOCK_UNAPPROVED };
// Not "personal": the Subscribe page refuses a workspace with a live subscription (409
// already_subscribed) and sends it back to the Account page, so a link would lead nowhere. A trial
// (running or past its days) and a lapsed subscription get a checkout there.
const PLAN_LOCKS = ["trial", "lapsed"];

const SETTINGS_MAIN = `  <div id="settings-page">
  <h1 id="h-page" tabindex="-1">${escapeHtml(SETTINGS_WORDS.title)}</h1>
  <p class="sub">${escapeHtml(SETTINGS_WORDS.sub)}</p>
  <section id="settings" aria-labelledby="h-page" hidden>
    <div class="card" id="card-credit">
      <h2 class="card-title" id="h-shared" tabindex="-1">${escapeHtml(SETTINGS_WORDS.card)}</h2>
      <div class="row" id="row-credit"><label for="credit-line">${escapeHtml(CREDIT_SWITCH_WORDS.label)}</label><span class="r"><input type="checkbox" class="pick" id="credit-line" aria-describedby="credit-hint credit-lock credit-message"></span></div>
      <p class="hint" id="credit-hint">${escapeHtml(CREDIT_SWITCH_WORDS.help)}</p>
      <p class="hint lock" id="credit-lock" hidden><span id="credit-lock-text"></span><a href="${escapeHtml(SUBSCRIBE_PATH)}" id="credit-plans" hidden>${escapeHtml(SETTINGS_WORDS.plans)}</a></p>
      <p class="message" id="credit-message" role="status" aria-live="polite" hidden></p>
    </div>
  </section>
  </div>`;

/** The Settings page: the shell with the page's body and its own script. */
export const SETTINGS_HTML = dashHtml({ title: SETTINGS_WORDS.title, active: "settings", main: SETTINGS_MAIN, script: "/dash/settings.js" });

export const SETTINGS_JS = `(function () {
  "use strict";
  // The lock line's sentence for each lock the answer may name, and the locks a plan makes (with the link to the plans).
  var LOCKS = ${JSON.stringify(LOCK_LINES)};
  var PLAN_LOCKS = ${JSON.stringify(PLAN_LOCKS)};
  var CREDIT_PATH = "/api/v1/workspace/credit-line";

  var $ = function (id) { return document.getElementById(id); };
  // Whether the box may be changed: only when the server said so.
  var canChange = false;

  // A message line is hidden while it has nothing to say.
  function sayIn(line, text) {
    line.textContent = text;
    line.hidden = text === "";
  }

  function answered(res) {
    return res !== null && res.status === 200 && res.data !== null && typeof res.data === "object";
  }

  // The switch as the answer says: the box on while the line shows; locked, with the line that says why, unless the workspace may use it.
  function showCredit(d) {
    var box = $("credit-line");
    var locked = typeof d.locked === "string" && Object.prototype.hasOwnProperty.call(LOCKS, d.locked) ? d.locked : null;
    canChange = d.may_hide === true && d.locked === null;
    if (canChange) {
      box.checked = d.hidden !== true;
      box.disabled = false;
      $("credit-lock-text").textContent = "";
      $("credit-plans").hidden = true;
      $("credit-lock").hidden = true;
      return;
    }
    box.checked = d.shown === true;
    box.disabled = true;
    $("credit-lock-text").textContent = locked === null ? "" : LOCKS[locked];
    $("credit-plans").hidden = PLAN_LOCKS.indexOf(locked) === -1;
    $("credit-lock").hidden = locked === null;
  }

  function switchCredit() {
    var box = $("credit-line");
    var message = $("credit-message");
    if (!canChange) return;
    var wanted = box.checked;
    sayIn(message, "");
    box.disabled = true;
    box.setAttribute("aria-busy", "true");
    function back(res) {
      box.checked = !wanted;
      box.removeAttribute("aria-busy");
      box.disabled = false;
      sayIn(message, Dash.failure(res));
      box.focus();
    }
    // A 409: the workspace's plan or the site's setting changed since the page asked. The box is
    // put back and locked, and the switch asked again, so the card shows why; it stays locked when
    // that ask fails too.
    function changedMeanwhile(res) {
      back(res);
      canChange = false;
      box.disabled = true;
      $("h-shared").focus();
      return Dash.api("GET", CREDIT_PATH).then(function (again) {
        if (again.status === 401) { Dash.signedOut(); return; }
        if (answered(again)) showCredit(again.data);
      }, function () {});
    }
    Dash.api("PUT", CREDIT_PATH, { hidden: !wanted }).then(function (res) {
      if (res.status === 401) { Dash.signedOut(); return; }
      if (res.status === 409) return changedMeanwhile(res);
      if (!answered(res)) { back(res); return; }
      box.checked = res.data.hidden !== true;
      box.removeAttribute("aria-busy");
      box.disabled = false;
    }, function () { back(null); });
  }

  $("credit-line").addEventListener("change", switchCredit);
  Dash.start(function () {
    return Dash.api("GET", CREDIT_PATH).then(function (res) { return res; }, function () { return null; }).then(function (res) {
      if (res !== null && res.status === 401) { Dash.signedOut(); return; }
      if (!answered(res)) { $("dash-load").textContent = Dash.failure(res); return; }
      showCredit(res.data);
      $("settings").hidden = false;
    });
  });
})();
`;
