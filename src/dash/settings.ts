// The Settings page of the dashboard, /settings, as in the approved Settings mockups: how the
// workspace's shared pages look to the people it sends them to. Its first card, "Shared pages",
// holds the credit line's switch (src/credit.ts): one checkbox, on while the workspace's tours,
// images and clips show "Made with Mythicshot". Its second, "Your brand on shared pages" (Plan 15,
// src/workspace-brand.ts), holds the workspace's logo, where the logo leads and the colour
// choice, with a preview beside the cards that follows them.
//
// The page asks GET /api/v1/workspace/credit-line and GET /api/v1/workspace/brand once it knows
// who is signed in, and shows the cards when both answered. When the credit answer says may_hide,
// the box can be changed: a change asks PUT /api/v1/workspace/credit-line at once; while that runs
// the box is disabled, and a request that fails puts the box back and says the dashboard's own
// failure sentence (Dash.failure) in the status line under it.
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
// The brand card: "Choose a picture" opens a real file input (PNG or JPG); the file chosen is sent
// at once (PUT /api/v1/workspace/brand/logo, its bytes through Dash.api), and "Remove" removes it
// at once (DELETE). "Save" sends the link and the colour choice (PUT /api/v1/workspace/brand). The
// colour picker and its code field follow each other. Every success says "Saved."; a failure says
// the dashboard's failure sentence, and for a refused picture one sentence more (BRAND_PICTURE_WORDS,
// approved on 2026-11-30). A workspace whose plan shows no brand sees the card's fields made inert, and
// a lock line with "See the plans" for a trial and a lapsed subscription (not for Personal). The
// stored brand is shown all the same: nothing is lost. The preview's logo is the session's own
// logo address; its colour is set through the CSSOM, never as markup.
//
// The own stamp card, "Your own stamp" (Plan 16): "No stamp" or "Your logo" and one of four
// corners, read from the brand's answer and saved at once on every change (PUT
// /api/v1/workspace/brand/stamp), "Saved." after it. Without a logo "Your logo" is disabled with
// the line that says so; a logo sent or removed in the brand card updates this card at once (every
// brand answer carries the stamp). A plan without a brand sees its fields inert and a lock line, a
// trial's saying it shows the Mythicshot stamp; "See the plans" as for the brand card; a stamp stored as
// on can still be switched off there ("No stamp" stays usable), as the request allows. The preview
// shows the stamp in the chosen corner with the session's own logo address, and the Mythicshot
// stamp for a trial. "Shape" (migration 0035), directly after the corners: "Pill" or "Rectangle",
// the same kind of choice, saved by the same request, inert exactly when the corners are; the
// preview's stamp takes the chosen shape at once (the trial's Mythicshot stamp stays a pill).
//
// The body is fixed text; the script fills the lock lines and the status lines through textContent,
// shows or hides the fixed links, and sets only checked values, form values and the preview's
// logo address (the fixed path with a 32-hex-digit version), so nothing the server answers can
// become markup or another address. A first request that fails says the failure sentence where
// the page loads, and the cards stay hidden.
import { SUBSCRIBE_PATH } from "../billing-rules.ts";
import { escapeHtml } from "../signin/invite.ts";
import { STAMP_CORNERS, STAMP_SHAPES, STAMP_WORDMARK_PATH } from "../stamp.ts";
import { BRAND_LOGO_PATH, BRAND_LOGO_RULE, BRAND_PATH, BRAND_STAMP_PATH } from "../workspace-brand.ts";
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
 * The lock line for the two locks the mockup had no sentence for, approved by the owner on
 * 2026-11-30. `lapsed`: a canceled or unpaid
 * subscription, which always shows the line. `site_off`: the site's CREDIT_LINE=off, which shows
 * no line anywhere.
 */
export const CREDIT_LOCK_MORE_WORDS = {
  lapsed: "Your subscription has ended, so this line always shows. Subscribe to Mythicshot Essentials again to switch it off.",
  site_off: "This site shows no \"Made with Mythicshot\" line on any shared page, so there is nothing to switch.",
} as const;

/** Every lock line, by the answer's `locked`; the locks with "See the plans" are the plan's. */
const LOCK_LINES = { ...CREDIT_LOCK_WORDS, ...CREDIT_LOCK_MORE_WORDS };
// Not "personal": the Subscribe page refuses a workspace with a live subscription (409
// already_subscribed) and sends it back to the Account page, so a link would lead nowhere. A trial
// (running or past its days) and a lapsed subscription get a checkout there.
const PLAN_LOCKS = ["trial", "lapsed"];

/** The brand card's words, verbatim from the mockup approved by the owner on 2026-11-30. */
export const BRAND_WORDS = {
  card: "Your brand on shared pages",
  sub: "Your own logo, and one colour if you want it, on the pages your viewers see.",
  logo: "Logo",
  choose: "Choose a picture",
  remove: "Remove",
  logoHint: "PNG or JPG, up to 200 KB. A PNG can have a transparent background; a JPG shows its own background colour. Check it on light and dark in the preview.",
  link: "Where the logo leads",
  linkHint: "Your own website. It opens in a new tab.",
  colour: "Colour",
  ownName: "Leave each tour's colour as it is",
  ownText: "Each tour keeps the colour chosen for it in Mythicshot for Windows.",
  oneName: "One colour for every tour",
  oneText: "Used for the hotspot, the buttons and the progress dots of all your tours, and the links on image and clip pages.",
  colourLabel: "Colour",
  hexLabel: "Colour as a code",
  save: "Save",
  saved: "Saved.",
  lock: "Your own logo and colour come with Mythicshot Essentials.",
  preview: "Preview",
  previewGroup: "Preview background",
  dark: "Dark tour",
  light: "Light tour",
  previewTitle: "Setting up your first board",
  next: "Next",
  made: "Made with ",
  madeBrand: "Mythicshot",
  caption: "A sketch of a tour page as a viewer sees it.",
} as const;

/**
 * Approved wording (2026-11-30): the one sentence said after the failure sentence for a picture the server
 * refused, by its answer's `error`: not a PNG or JPG by its bytes (bad_image), over 200,000 bytes
 * (too_large), or more than the workspace's storage has room for (storage_full).
 */
export const BRAND_PICTURE_WORDS = {
  bad_image: "That file is not a PNG or JPG picture.",
  too_large: "That picture is over 200 KB. Make it smaller and choose it again.",
  storage_full: "Your workspace's storage has no room for this picture. Delete something you no longer need, then try again.",
} as const;

/** The own stamp card's words, verbatim from the mockup approved by the owner on 2026-11-30 (Plan 16). */
export const STAMP_WORDS = {
  card: "Your own stamp",
  sub: "Your logo in a corner of the picture on your tours, images and clips. The page draws it; your files and downloads stay clean.",
  stamp: "Stamp",
  noneName: "No stamp",
  noneText: "Nothing over the picture.",
  logoName: "Your logo",
  logoText: "The logo above, on a small dark chip. It links where the logo leads.",
  needLogo: "Add a logo above first.",
  corner: "Corner",
  corners: { tl: "Top left", tr: "Top right", bl: "Bottom left", br: "Bottom right" },
  hint: "The stamp moves aside when a step points at that corner.",
  // The shape's legend and its two choices, approved by the owner's standing yes (2026-11-30).
  shape: "Shape",
  shapes: { pill: "Pill", rectangle: "Rectangle" },
  saved: "Saved.",
  lock: "Your own stamp comes with Mythicshot Essentials.",
  trialLock: "A trial shows the Mythicshot stamp. Your own stamp comes with Mythicshot Essentials.",
} as const;

/**
 * Approved wording (2026-11-30): the line under "Your logo" while it is stored as chosen but no logo is set
 * (removing the logo keeps the choice).
 */
export const STAMP_KEPT_WORDS = "Your logo stays chosen, and the stamp comes back when you add a logo.";

/** The colour the preview's sketch uses while each tour keeps its own, and the picker's first colour, as the mockup has them. */
const SKETCH_ACCENT = "#7b5cff";
const FIRST_COLOUR = "#0f766e";

const w = (s: string) => escapeHtml(s);

const BRAND_CARD = `    <div class="card" id="card-brand">
      <h2 class="card-title" id="h-brand" tabindex="-1">${w(BRAND_WORDS.card)}</h2>
      <p class="sub">${w(BRAND_WORDS.sub)}</p>
      <div class="lockable" id="brand-fields">
        <span class="field-label" id="logo-label">${w(BRAND_WORDS.logo)}</span>
        <div class="logo-row" role="group" aria-labelledby="logo-label">
          <span class="logo-box empty" id="logo-box"><img id="logo-img" alt="" hidden></span>
          <input type="file" id="logo-file" accept="image/png,image/jpeg" tabindex="-1" hidden>
          <button type="button" class="btn sm quiet" id="logo-choose" aria-describedby="logo-hint brand-message">${w(BRAND_WORDS.choose)}</button>
          <button type="button" class="btn sm quiet" id="logo-remove" disabled>${w(BRAND_WORDS.remove)}</button>
        </div>
        <p class="hint" id="logo-hint">${w(BRAND_WORDS.logoHint)}</p>
        <label class="field-label" for="brand-link">${w(BRAND_WORDS.link)}</label>
        <input class="field" id="brand-link" type="url" maxlength="2000" autocomplete="off" spellcheck="false" aria-describedby="link-hint">
        <p class="hint" id="link-hint">${w(BRAND_WORDS.linkHint)}</p>
        <fieldset class="opts"><legend class="field-label">${w(BRAND_WORDS.colour)}</legend>
          <label class="opt"><input type="radio" name="colour" id="colour-own" value="own" checked><span class="opt-text"><span class="opt-name">${w(BRAND_WORDS.ownName)}</span><span class="opt-d">${w(BRAND_WORDS.ownText)}</span></span></label>
          <label class="opt"><input type="radio" name="colour" id="colour-one" value="one"><span class="opt-text"><span class="opt-name">${w(BRAND_WORDS.oneName)}</span><span class="opt-d">${w(BRAND_WORDS.oneText)}</span></span></label>
        </fieldset>
        <div class="colour-row" id="colour-row" hidden><input type="color" id="brand-colour" value="${FIRST_COLOUR}" aria-label="${w(BRAND_WORDS.colourLabel)}"><input class="field colour-hex" id="brand-hex" value="${FIRST_COLOUR}" maxlength="7" autocomplete="off" spellcheck="false" aria-label="${w(BRAND_WORDS.hexLabel)}"></div>
        <p class="message" id="brand-message" role="status" aria-live="polite" hidden></p>
        <div class="two"><button type="button" class="btn" id="brand-save">${w(BRAND_WORDS.save)}</button></div>
      </div>
      <p class="hint lock" id="brand-lock" hidden><span id="brand-lock-text"></span><a href="${w(SUBSCRIBE_PATH)}" id="brand-plans" hidden>${w(SETTINGS_WORDS.plans)}</a></p>
    </div>`;

const STAMP_CARD = `    <div class="card" id="card-stamp">
      <h2 class="card-title" id="h-stamp" tabindex="-1">${w(STAMP_WORDS.card)}</h2>
      <p class="sub">${w(STAMP_WORDS.sub)}</p>
      <div class="lockable" id="stamp-fields">
        <fieldset class="opts"><legend class="field-label">${w(STAMP_WORDS.stamp)}</legend>
          <label class="opt"><input type="radio" name="stamp" id="stamp-none" value="none" checked><span class="opt-text"><span class="opt-name">${w(STAMP_WORDS.noneName)}</span><span class="opt-d">${w(STAMP_WORDS.noneText)}</span></span></label>
          <label class="opt"><input type="radio" name="stamp" id="stamp-logo" value="logo" aria-describedby="need-logo"><span class="opt-text"><span class="opt-name">${w(STAMP_WORDS.logoName)}</span><span class="opt-d">${w(STAMP_WORDS.logoText)}</span><span class="opt-no" id="need-logo" hidden>${w(STAMP_WORDS.needLogo)}</span><span class="opt-d" id="stamp-kept" hidden>${w(STAMP_KEPT_WORDS)}</span></span></label>
        </fieldset>
        <fieldset class="opts" aria-describedby="corner-hint"><legend class="field-label">${w(STAMP_WORDS.corner)}</legend>
        <div class="corners" id="corners">
${STAMP_CORNERS.map((c) => `          <label><input type="radio" name="corner" id="corner-${c}" value="${c}"${c === "br" ? " checked" : ""}><span>${w(STAMP_WORDS.corners[c])}</span></label>`).join("\n")}
        </div>
        </fieldset>
        <p class="hint" id="corner-hint">${w(STAMP_WORDS.hint)}</p>
        <fieldset class="opts"><legend class="field-label">${w(STAMP_WORDS.shape)}</legend>
        <div class="corners" id="shapes">
${STAMP_SHAPES.map((s) => `          <label><input type="radio" name="shape" id="shape-${s}" value="${s}"${s === "pill" ? " checked" : ""}><span>${w(STAMP_WORDS.shapes[s])}</span></label>`).join("\n")}
        </div>
        </fieldset>
        <p class="message" id="stamp-message" role="status" aria-live="polite" hidden></p>
      </div>
      <p class="hint lock" id="stamp-lock" hidden><span id="stamp-lock-text"></span><a href="${w(SUBSCRIBE_PATH)}" id="stamp-plans" hidden>${w(SETTINGS_WORDS.plans)}</a></p>
    </div>`;

/** The Mythicshot stamp in the preview, for a trial: the small mark and the wordmark, as the trial stamp draws them. */
const PREVIEW_TRIAL_STAMP = `<span class="pv-ms" id="pv-ms" hidden><img id="pv-ms-mark" src="/favicon.svg" alt="" width="14" height="14"><img id="pv-ms-word" src="${STAMP_WORDMARK_PATH}" alt="" width="77" height="12"></span>`;

const PREVIEW = `  <aside class="set-side" aria-label="${w(BRAND_WORDS.preview)}">
    <div class="card">
      <h2 class="card-title" id="h-preview" tabindex="-1">${w(BRAND_WORDS.preview)}</h2>
      <div class="pv-toggle" role="group" aria-label="${w(BRAND_WORDS.previewGroup)}"><button type="button" id="pv-dark" aria-pressed="true">${w(BRAND_WORDS.dark)}</button><button type="button" id="pv-light" aria-pressed="false">${w(BRAND_WORDS.light)}</button></div>
      <div class="pv dark" id="pv">
        <div class="pv-head"><span class="pv-logo" id="pv-logo" hidden><img id="pv-logo-img" alt=""></span><span class="pv-title">${w(BRAND_WORDS.previewTitle)}</span></div>
        <div class="pv-shot" aria-hidden="true"><span class="pv-bar"></span><span class="pv-side"></span><span class="pv-block a"></span><span class="pv-block b"></span><span class="pv-block c"></span><span class="pv-hot"></span><span class="pv-stamp br" id="pv-stamp" hidden><img id="pv-own" alt="" hidden>${PREVIEW_TRIAL_STAMP}</span></div>
        <div class="pv-foot" aria-hidden="true"><span class="pv-dots"><i></i><i></i><i></i></span><span class="pv-next">${w(BRAND_WORDS.next)}</span></div>
        <p class="pv-made" id="pv-made">${w(BRAND_WORDS.made)}<span>${w(BRAND_WORDS.madeBrand)}</span></p>
      </div>
      <p class="hint">${w(BRAND_WORDS.caption)}</p>
    </div>
  </aside>`;

const SETTINGS_MAIN = `  <div id="settings-page">
  <h1 id="h-page" tabindex="-1">${escapeHtml(SETTINGS_WORDS.title)}</h1>
  <p class="sub">${escapeHtml(SETTINGS_WORDS.sub)}</p>
  <section id="settings" aria-labelledby="h-page" hidden>
  <div class="set-grid">
  <div class="set-main">
    <div class="card" id="card-credit">
      <h2 class="card-title" id="h-shared" tabindex="-1">${escapeHtml(SETTINGS_WORDS.card)}</h2>
      <div class="row" id="row-credit"><label for="credit-line">${escapeHtml(CREDIT_SWITCH_WORDS.label)}</label><span class="r"><input type="checkbox" class="pick" id="credit-line" aria-describedby="credit-hint credit-lock credit-message"></span></div>
      <p class="hint" id="credit-hint">${escapeHtml(CREDIT_SWITCH_WORDS.help)}</p>
      <p class="hint lock" id="credit-lock" hidden><span id="credit-lock-text"></span><a href="${escapeHtml(SUBSCRIBE_PATH)}" id="credit-plans" hidden>${escapeHtml(SETTINGS_WORDS.plans)}</a></p>
      <p class="message" id="credit-message" role="status" aria-live="polite" hidden></p>
    </div>
${BRAND_CARD}
${STAMP_CARD}
  </div>
${PREVIEW}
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
  // The brand card's requests, its lock line, its status line's word and the sentences after a refused picture.
  var BRAND_PATH = ${JSON.stringify(BRAND_PATH)};
  var LOGO_PATH = ${JSON.stringify(BRAND_LOGO_PATH)};
  var BRAND_LOCK = ${JSON.stringify(BRAND_WORDS.lock)};
  var BRAND_LOCKS = ["trial", "personal", "lapsed"];
  var SAVED = ${JSON.stringify(BRAND_WORDS.saved)};
  var PICTURE = ${JSON.stringify(BRAND_PICTURE_WORDS)};
  var MAX_BYTES = ${BRAND_LOGO_RULE.maxBytes};
  var SKETCH_ACCENT = ${JSON.stringify(SKETCH_ACCENT)};
  var FIRST_COLOUR = ${JSON.stringify(FIRST_COLOUR)};
  var HEX = /^#[0-9a-fA-F]{6}$/;
  var VERSION = /^[0-9a-f]{32}$/;
  // The own stamp card's request, its corners and shapes, its lock lines and its status line's word.
  var STAMP_PATH = ${JSON.stringify(BRAND_STAMP_PATH)};
  var CORNERS = ${JSON.stringify(STAMP_CORNERS)};
  var SHAPES = ${JSON.stringify(STAMP_SHAPES)};
  var STAMP_LOCK = ${JSON.stringify(STAMP_WORDS.lock)};
  var STAMP_TRIAL_LOCK = ${JSON.stringify(STAMP_WORDS.trialLock)};
  var STAMP_SAVED = ${JSON.stringify(STAMP_WORDS.saved)};
  // The own stamp as the server last said: whether the plan allows it, the stored choice, corner and shape, the logo's version, and whether the workspace is on its trial.
  var stamp = { allowed: false, on: false, corner: "br", shape: "pill", version: null, trial: false };
  var stampBusy = false;
  // The last brand answer the card was shown from, to put it back after a failed change.
  var lastStamp = {};

  var $ = function (id) { return document.getElementById(id); };
  // Whether the box may be changed: only when the server said so.
  var canChange = false;
  // Whether the brand card's fields may be used, and whether a logo is stored: only as the server said.
  var brandOn = false;
  var hasLogo = false;
  var brandBusy = false;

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
      sketch();
      return;
    }
    box.checked = d.shown === true;
    box.disabled = true;
    $("credit-lock-text").textContent = locked === null ? "" : LOCKS[locked];
    $("credit-plans").hidden = PLAN_LOCKS.indexOf(locked) === -1;
    $("credit-lock").hidden = locked === null;
    sketch();
  }

  function switchCredit() {
    var box = $("credit-line");
    var message = $("credit-message");
    if (!canChange) return;
    var wanted = box.checked;
    sayIn(message, "");
    box.disabled = true;
    box.setAttribute("aria-busy", "true");
    sketch();
    function back(res) {
      box.checked = !wanted;
      box.removeAttribute("aria-busy");
      box.disabled = false;
      sayIn(message, Dash.failure(res));
      sketch();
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
      sketch();
    }, function () { back(null); });
  }

  // ---- The brand card ----

  // The colour the card holds now: the code field's when it is a colour, else none.
  function chosenColour() {
    var v = $("brand-hex").value.trim();
    return HEX.test(v) ? v.toLowerCase() : null;
  }
  function oneColour() {
    return $("colour-one").checked;
  }

  // The preview follows the card: the logo while one is stored and the plan shows it, the colour
  // while "One colour for every tour" is chosen, and the credit line while its box is ticked.
  function sketch() {
    var colour = chosenColour();
    var accent = brandOn && oneColour() && colour !== null ? colour : SKETCH_ACCENT;
    $("pv").style.setProperty("--pv-accent", accent);
    $("pv-logo").hidden = !(brandOn && hasLogo);
    $("pv-made").hidden = !$("credit-line").checked;
    $("colour-row").hidden = !oneColour();
    sketchStamp();
  }

  // The preview's stamp: the Mythicshot stamp bottom right for a trial, a pill; the workspace's logo,
  // by the session's own logo address, in the chosen corner and shape while the plan allows it, a
  // logo is set and "Your logo" is chosen; else none.
  function sketchStamp() {
    var box = $("pv-stamp");
    var own = $("pv-own");
    var on = stamp.allowed && stamp.version !== null && $("stamp-logo").checked;
    if (stamp.trial) {
      box.className = "pv-stamp br";
      own.hidden = true;
      own.src = "";
      $("pv-ms").hidden = false;
      box.hidden = false;
    } else if (on) {
      var corner = chosenCorner();
      box.className = "pv-stamp " + corner + (chosenShape() === "rectangle" ? " rect" : "");
      own.src = LOGO_PATH + "?v=" + stamp.version;
      own.hidden = false;
      $("pv-ms").hidden = true;
      box.hidden = false;
    } else {
      box.hidden = true;
      own.hidden = true;
      own.src = "";
    }
  }

  function chosenCorner() {
    for (var i = 0; i < CORNERS.length; i++) if ($("corner-" + CORNERS[i]).checked) return CORNERS[i];
    return "br";
  }

  function chosenShape() {
    for (var i = 0; i < SHAPES.length; i++) if ($("shape-" + SHAPES[i]).checked) return SHAPES[i];
    return "pill";
  }

  // The own stamp as the answer says (every brand answer carries it): the stored choice and corner
  // as they are. "Your logo" is disabled while no logo is set (with the line that says why, and
  // one more while it stays chosen) or while the plan shows no brand; the fields are inert with the
  // lock line while the plan shows no brand, except that a stamp stored as on can always be
  // switched off ("No stamp" stays usable); the corners and the shapes can be changed only while the stamp can show.
  function showStamp(d) {
    lastStamp = d;
    var locked = typeof d.locked === "string" && BRAND_LOCKS.indexOf(d.locked) !== -1 ? d.locked : null;
    var version = d.logo !== null && typeof d.logo === "object" && typeof d.logo.version === "string" && VERSION.test(d.logo.version) ? d.logo.version : null;
    stamp = { allowed: d.allowed === true && d.locked === null, on: d.stamp === true, corner: CORNERS.indexOf(d.corner) !== -1 ? d.corner : "br", shape: SHAPES.indexOf(d.shape) !== -1 ? d.shape : "pill", version: version, trial: locked === "trial" };
    $("stamp-fields").inert = !stamp.allowed && !stamp.on;
    $("stamp-lock-text").textContent = stamp.allowed || locked === null ? "" : locked === "trial" ? STAMP_TRIAL_LOCK : STAMP_LOCK;
    $("stamp-plans").hidden = stamp.allowed || PLAN_LOCKS.indexOf(locked) === -1;
    $("stamp-lock").hidden = stamp.allowed || locked === null;
    $("stamp-logo").disabled = version === null || !stamp.allowed;
    $("need-logo").hidden = version !== null;
    $("stamp-kept").hidden = !(stamp.on && version === null);
    if (stamp.on) $("stamp-logo").checked = true;
    else $("stamp-none").checked = true;
    for (var i = 0; i < CORNERS.length; i++) $("corner-" + CORNERS[i]).checked = CORNERS[i] === stamp.corner;
    for (var j = 0; j < SHAPES.length; j++) $("shape-" + SHAPES[j]).checked = SHAPES[j] === stamp.shape;
    $("corners").inert = !(stamp.allowed && version !== null && stamp.on);
    $("shapes").inert = !(stamp.allowed && version !== null && stamp.on);
    sketchStamp();
  }

  // A change of any choice (the stamp, its corner, its shape) is saved at once; a change while one runs is put back by its answer. A failure puts the card
  // back as the server last said and says the failure sentence; a 409 asks the brand again.
  // Switching the stamp off is always sent; switching it on only while the plan shows it.
  function saveStamp() {
    var on = $("stamp-logo").checked;
    if (stampBusy || (on && !stamp.allowed)) return;
    var message = $("stamp-message");
    sayIn(message, "");
    $("corners").inert = !(on && stamp.allowed && stamp.version !== null);
    $("shapes").inert = !(on && stamp.allowed && stamp.version !== null);
    sketchStamp();
    stampBusy = true;
    $("stamp-fields").setAttribute("aria-busy", "true");
    function done(res) {
      stampBusy = false;
      $("stamp-fields").removeAttribute("aria-busy");
      if (res !== null && res.status === 401) { Dash.signedOut(); return; }
      if (answered(res)) {
        showStamp(res.data);
        sayIn(message, STAMP_SAVED);
        return;
      }
      showStamp(lastStamp);
      sayIn(message, Dash.failure(res));
      if (res !== null && res.status === 409) {
        return Dash.api("GET", BRAND_PATH).then(function (again) {
          if (again.status === 401) { Dash.signedOut(); return; }
          if (answered(again)) showBrand(again.data);
        }, function () {});
      }
    }
    var corner = chosenCorner();
    var shape = chosenShape();
    Dash.api("PUT", STAMP_PATH, { stamp: on, corner: corner, shape: shape }).then(done, function () { done(null); });
  }

  // The brand as the answer says: the stored logo, link and colour choice, whatever the plan; the
  // fields inert, with the lock line, while the plan shows no brand.
  function showBrand(d) {
    var locked = typeof d.locked === "string" && BRAND_LOCKS.indexOf(d.locked) !== -1 ? d.locked : null;
    brandOn = d.allowed === true && d.locked === null;
    $("brand-fields").inert = !brandOn;
    $("brand-lock-text").textContent = brandOn || locked === null ? "" : BRAND_LOCK;
    $("brand-plans").hidden = brandOn || PLAN_LOCKS.indexOf(locked) === -1;
    $("brand-lock").hidden = brandOn || locked === null;
    var logo = d.logo !== null && typeof d.logo === "object" && typeof d.logo.version === "string" && VERSION.test(d.logo.version) ? d.logo : null;
    hasLogo = logo !== null;
    if (logo !== null) {
      $("logo-img").src = LOGO_PATH + "?v=" + logo.version;
      $("pv-logo-img").src = LOGO_PATH + "?v=" + logo.version;
    } else {
      // No logo (also just removed): neither picture keeps the old one's address.
      $("logo-img").src = "";
      $("pv-logo-img").src = "";
    }
    $("logo-img").hidden = !hasLogo;
    $("logo-box").className = hasLogo ? "logo-box" : "logo-box empty";
    $("logo-remove").disabled = !hasLogo;
    $("brand-link").value = typeof d.link === "string" ? d.link : "";
    $("brand-link").removeAttribute("aria-invalid");
    if (d.colour_mode === "one") $("colour-one").checked = true;
    else $("colour-own").checked = true;
    var colour = typeof d.colour === "string" && HEX.test(d.colour) ? d.colour.toLowerCase() : FIRST_COLOUR;
    $("brand-colour").value = colour;
    $("brand-hex").value = colour;
    // The own stamp card follows at once: a logo sent or removed enables or disables "Your logo".
    showStamp(d);
    sketch();
  }

  // While a request of the card runs, its three buttons wait.
  function busy(on) {
    brandBusy = on;
    $("logo-choose").disabled = on;
    $("brand-save").disabled = on;
    $("logo-remove").disabled = on || !hasLogo;
    if (on) $("brand-save").setAttribute("aria-busy", "true");
    else $("brand-save").removeAttribute("aria-busy");
  }

  // The answer of a change: the card as it now is and "Saved.", or the failure sentence (and for a
  // refused picture its own sentence after it). A 409 for the plan asks the brand again, so the card shows why.
  function changed(res, picture) {
    var message = $("brand-message");
    busy(false);
    if (res !== null && res.status === 401) { Dash.signedOut(); return; }
    if (answered(res)) {
      showBrand(res.data);
      sayIn(message, SAVED);
      return;
    }
    var error = Dash.errorOf(res);
    var more = picture && Object.prototype.hasOwnProperty.call(PICTURE, error) ? " " + PICTURE[error] : "";
    sayIn(message, Dash.failure(res) + more);
    if (error === "bad_link") $("brand-link").setAttribute("aria-invalid", "true");
    if (res !== null && res.status === 409) {
      return Dash.api("GET", BRAND_PATH).then(function (again) {
        if (again.status === 401) { Dash.signedOut(); return; }
        if (answered(again)) showBrand(again.data);
      }, function () {});
    }
  }

  function sendPicture() {
    var input = $("logo-file");
    var file = input.files && input.files.length > 0 ? input.files[0] : null;
    if (file === null || !brandOn || brandBusy) return;
    var message = $("brand-message");
    sayIn(message, "");
    // Over the size, nothing is sent: the server would refuse it the same way.
    if (typeof file.size === "number" && file.size > MAX_BYTES) {
      sayIn(message, Dash.failure(null) + " " + PICTURE.too_large);
      input.value = "";
      return;
    }
    busy(true);
    Dash.api("PUT", LOGO_PATH, file).then(function (res) { changed(res, true); }, function () { changed(null, true); });
    // The same file may be chosen again.
    input.value = "";
  }

  function removePicture() {
    if (!brandOn || brandBusy || !hasLogo) return;
    sayIn($("brand-message"), "");
    busy(true);
    Dash.api("DELETE", LOGO_PATH).then(function (res) { changed(res, false); }, function () { changed(null, false); });
  }

  function saveBrand() {
    if (!brandOn || brandBusy) return;
    var link = $("brand-link").value.trim();
    var one = oneColour();
    var colour = chosenColour();
    sayIn($("brand-message"), "");
    if (one && colour === null) {
      sayIn($("brand-message"), Dash.failure(null));
      $("brand-hex").focus();
      return;
    }
    busy(true);
    Dash.api("PUT", BRAND_PATH, { link: link === "" ? null : link, colour_mode: one ? "one" : "own", colour: colour }).then(function (res) { changed(res, false); }, function () { changed(null, false); });
  }

  // The picker and the code follow each other; a code that is not a colour yet leaves the picker as it was.
  $("brand-colour").addEventListener("input", function () {
    $("brand-hex").value = $("brand-colour").value;
    sketch();
  });
  $("brand-hex").addEventListener("input", function () {
    var colour = chosenColour();
    if (colour !== null) $("brand-colour").value = colour;
    sketch();
  });
  $("colour-own").addEventListener("change", sketch);
  $("colour-one").addEventListener("change", sketch);
  $("logo-choose").addEventListener("click", function () { if (brandOn && !brandBusy) $("logo-file").click(); });
  $("logo-file").addEventListener("change", sendPicture);
  $("logo-remove").addEventListener("click", removePicture);
  $("brand-save").addEventListener("click", saveBrand);
  // The preview's two grounds: a dark tour and a light one.
  function ground(dark) {
    $("pv-dark").setAttribute("aria-pressed", dark ? "true" : "false");
    $("pv-light").setAttribute("aria-pressed", dark ? "false" : "true");
    $("pv").className = dark ? "pv dark" : "pv light";
  }
  $("pv-dark").addEventListener("click", function () { ground(true); });
  $("pv-light").addEventListener("click", function () { ground(false); });

  $("stamp-none").addEventListener("change", saveStamp);
  $("stamp-logo").addEventListener("change", saveStamp);
  for (var k = 0; k < CORNERS.length; k++) $("corner-" + CORNERS[k]).addEventListener("change", saveStamp);
  for (var s = 0; s < SHAPES.length; s++) $("shape-" + SHAPES[s]).addEventListener("change", saveStamp);

  $("credit-line").addEventListener("change", switchCredit);
  Dash.start(function () {
    var ask = function (path) { return Dash.api("GET", path).then(function (res) { return res; }, function () { return null; }); };
    return Promise.all([ask(CREDIT_PATH), ask(BRAND_PATH)]).then(function (both) {
      var credit = both[0];
      var brand = both[1];
      if ((credit !== null && credit.status === 401) || (brand !== null && brand.status === 401)) { Dash.signedOut(); return; }
      if (!answered(credit)) { $("dash-load").textContent = Dash.failure(credit); return; }
      if (!answered(brand)) { $("dash-load").textContent = Dash.failure(brand); return; }
      showCredit(credit.data);
      showBrand(brand.data);
      $("settings").hidden = false;
    });
  });
})();
`;
