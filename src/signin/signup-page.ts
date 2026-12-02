// The pages of open sign-up (the SIGNUP setting, src/signup.ts), served by src/pages.ts only on a site
// with SIGNUP=open: the sign-in page as open sign-up words it, and the page a sign-up link opens,
// /signup#dpn_<40 hex>, with its own script. Both use the sign-in pages' stylesheet. Every sentence
// is in src/signup-words.ts (proposed, waiting for the owner's approval).
//
// The open sign-in page is the sign-in page (SIGNIN_HTML) with its words changed and nothing else:
// the same form, the same script (SIGNIN_JS) and the same states. It never says invite-only, and its
// "sent" sentence is the same for every address, as the page's answer is.
//
// The sign-up page is built as the invite page is (src/signin/accept.ts) and keeps its rules: fixed
// text, the code read from the part of the address after `#` and taken out of the address bar by the
// script's first two statements, held in one variable of the script's own function, and sent only in
// JSON bodies: the check when the page opens (it changes nothing, so a mail scanner that opens the
// link uses nothing up), and the account's making only when the person presses "Create my account".
// The address it shows is set through textContent. States, one shown at a time:
// - opening: while the check runs, and when it failed, with "Try again".
// - choose: the address in bold and the username; made: the browser is signed in and goes to the
//   Connections page, as after an invite, which brings the terms screen first when the site has terms.
// - dead: no code or a malformed one, and every 404 of either request (signup_invalid).
// - taken: has_account, the address has an account by now, with a link to sign in.
// - paused: signup_paused, the day's new accounts are used up, with a link back to sign in.
// - closed: signup_closed, the site takes no new account (SIGNUP_DAILY_LIMIT=0), with the same link.
// - here: the browser is signed in already.
import { BRAND_PLAIN, FAVICON_LINKS } from "../brand.ts";
import { SOURCE_FOOTER } from "../source.ts";
import { OPEN_SIGNIN_WORDS, SIGNUP_PAGE_WORDS as W, SIGNUP_SAYS } from "../signup-words.ts";
import { escapeHtml } from "./invite.ts";
import { LOCAL_HTTP_SHAPE, STRICT_HTTPS_SHAPE } from "../https-address.ts";
import { SIGNUP_NEXT_MAX } from "../signup-words.ts";
import { SIGNIN_HTML } from "./page.ts";

/** The parts of SIGNIN_HTML open sign-up words differently, each exactly as built. */
const ASK_HEADING = '<h1 id="h-ask" tabindex="-1">Sign in</h1>';
const ASK_LEAD = '<p class="lead">Enter your email address and we will send you a link to sign in. There is no password.</p>';
const ASK_BUTTON = '<button type="submit" class="primary wide" id="ask-button">Send me a sign-in link</button>';
const INVITE_LINE = '\n    <p class="small">Mythicshot is invite-only for now.</p>';
const SENT_LEAD = '<p class="lead">If <span class="address" id="sent-to"></span> has an account, a sign-in link is on its way. It works once and for 15 minutes.</p>';

/** Replaces `from`, which must be in `html` exactly once. */
function swap(html: string, from: string, to: string): string {
  const at = html.indexOf(from);
  if (at < 0 || html.indexOf(from, at + 1) >= 0) throw new Error("signup page: a part of the sign-in page is not where it was");
  return html.slice(0, at) + to + html.slice(at + from.length);
}

/** The sign-in page on a site with open sign-up. Made once, when the module loads. */
export const OPEN_SIGNIN_HTML = [
  [ASK_HEADING, `<h1 id="h-ask" tabindex="-1">${escapeHtml(OPEN_SIGNIN_WORDS.heading)}</h1>`],
  [ASK_LEAD, `<p class="lead">${escapeHtml(OPEN_SIGNIN_WORDS.lead)}</p>`],
  [ASK_BUTTON, `<button type="submit" class="primary wide" id="ask-button">${escapeHtml(OPEN_SIGNIN_WORDS.button)}</button>`],
  [INVITE_LINE, ""],
  [SENT_LEAD, `<p class="lead">${escapeHtml(OPEN_SIGNIN_WORDS.sentBefore)}<span class="address" id="sent-to"></span>${escapeHtml(OPEN_SIGNIN_WORDS.sentAfter)}</p>`],
].reduce((html, [from, to]) => swap(html, from, to), SIGNIN_HTML);

const e = escapeHtml;

export const SIGNUP_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<meta name="referrer" content="no-referrer">
<title>${e(W.title)}</title>
${FAVICON_LINKS}
<link rel="stylesheet" href="/signin/signin.css">
<script src="/signup/signup.js" defer></script>
</head>
<body data-page="signup">
<main class="card">
  ${BRAND_PLAIN}
  <noscript><p class="message">This page needs JavaScript.</p></noscript>

  <section id="opening" aria-labelledby="h-opening" hidden>
    <h1 id="h-opening" tabindex="-1">${e(W.openingHeading)}</h1>
    <p class="message" id="opening-message" role="status" aria-live="polite"></p>
    <button type="button" class="primary wide" id="opening-button" hidden>Try again</button>
  </section>

  <section id="choose" aria-labelledby="h-choose" hidden>
    <h1 id="h-choose" tabindex="-1">${e(W.chooseHeading)}</h1>
    <p class="lead">${e(W.chooseBefore)}<strong class="address invited" id="signup-email"></strong>${e(W.chooseAfter)}</p>
    <div class="field">
      <label for="username">Username</label>
      <input id="username" type="text" autocomplete="username" autocapitalize="none" spellcheck="false" maxlength="64" aria-describedby="username-hint choose-message">
    </div>
    <p class="hint" id="username-hint">${e(W.hint)}</p>
    <p class="message" id="choose-message" role="status" aria-live="polite"></p>
    <button type="button" class="primary wide" id="choose-button">${e(W.create)}</button>
    <p class="small">${e(W.noPassword)}</p>
  </section>

  <section id="dead" aria-labelledby="h-dead" hidden>
    <h1 id="h-dead" tabindex="-1">${e(W.deadHeading)}</h1>
    <p class="lead">${e(W.deadLead)}</p>
    <p class="small">${e(W.deadReload)}</p>
    <p class="small"><a href="/signin">${e(W.deadSignin)}</a></p>
  </section>

  <section id="taken" aria-labelledby="h-taken" hidden>
    <h1 id="h-taken" tabindex="-1">${e(W.takenHeading)}</h1>
    <p class="lead"><a href="/signin">${e(W.takenLink)}</a></p>
  </section>

  <section id="paused" aria-labelledby="h-paused" hidden>
    <h1 id="h-paused" tabindex="-1">${e(W.pausedHeading)}</h1>
    <p class="lead">${e(W.pausedLead)}</p>
    <p class="small"><a href="/signin">${e(W.backToSignin)}</a></p>
  </section>

  <section id="closed" aria-labelledby="h-closed" hidden>
    <h1 id="h-closed" tabindex="-1">${e(W.closedHeading)}</h1>
    <p class="lead">${e(W.closedLead)}</p>
    <p class="small"><a href="/signin">${e(W.backToSignin)}</a></p>
  </section>

  <section id="here" aria-labelledby="h-here" hidden>
    <h1 id="h-here" tabindex="-1">${e(W.hereHeading)}</h1>
    <p class="lead">${e(W.hereLead)}</p>
    <button type="button" class="primary wide" id="here-button">${e(W.hereButton)}</button>
  </section>
</main>
${SOURCE_FOOTER}
</body>
</html>
`;

/** The script's sentences, as a JavaScript object literal. */
const TEXT = JSON.stringify({
  badUsername: SIGNUP_SAYS.badUsername,
  reserved: SIGNUP_SAYS.reservedUsername,
  taken: SIGNUP_SAYS.usernameTaken,
  failed: W.failed,
  networkUnknown: W.networkUnknown,
  waitBefore: W.waitBefore,
  waitMinutes: W.waitMinutes,
  waitOneMinute: W.waitOneMinute,
  creating: W.creating,
}).replace(/</g, "\\u003c");

export const SIGNUP_JS = String.raw`(function () {
  "use strict";
  var fragment = location.hash;
  if (fragment !== "") history.replaceState(null, "", location.pathname + location.search);
  // Above, first, before anything else and before any request: the part of the address after #
  // (the sign-up code) was read and taken out of the address bar, so it stays in no history entry.

  var TEXT = ${TEXT};
  var CHECK = "/api/v1/signup/check";
  var COMPLETE = "/api/v1/signup/complete";
  // The username rule of src/usernames.ts, in lower case only, as the invite page holds it.
  var SHAPE = /^[a-z](?:[a-z0-9]|-(?=[a-z0-9])){2,29}$/;
  var OUTER_SPACE = /^[ \t\r\n]+|[ \t\r\n]+$/g;
  var WAIT_S = 900;
  var MAX_WAIT_S = 86400;
  var STATES = ["opening", "choose", "dead", "taken", "paused", "closed", "here"];

  var $ = function (id) { return document.getElementById(id); };
  var match = /^#(dpn_[0-9a-f]{40})$/.exec(fragment);
  var code = match === null ? "" : match[1];
  fragment = "";
  match = null;

  function post(path, body) {
    var init = { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body), credentials: "same-origin", cache: "no-store", redirect: "error", referrerPolicy: "no-referrer" };
    return fetch(path, init).then(function (r) {
      return r.text().then(function (t) {
        var data = null;
        try { data = t ? JSON.parse(t) : null; } catch (e) { data = null; }
        return { status: r.status, data: data, retryAfter: r.headers.get("retry-after") };
      });
    });
  }

  function errorOf(res) {
    return res.data !== null && typeof res.data === "object" && typeof res.data.error === "string" ? res.data.error : "";
  }

  function say(el, text) { el.textContent = text; }

  function busy(btn, on, label) {
    if (on) {
      if (typeof label === "string") {
        btn.setAttribute("data-label", btn.textContent);
        btn.textContent = label;
      }
      btn.disabled = true;
      btn.setAttribute("aria-busy", "true");
    } else {
      if (btn.hasAttribute("data-label")) {
        btn.textContent = btn.getAttribute("data-label");
        btn.removeAttribute("data-label");
      }
      btn.removeAttribute("aria-busy");
      btn.disabled = false;
    }
  }

  function only(id) {
    STATES.forEach(function (s) { $(s).hidden = s !== id; });
  }

  // A state the code can no longer leave: the code is forgotten.
  function end(id) {
    code = "";
    only(id);
    $("h-" + id).focus();
  }

  var blockedUntil = 0;
  function blocked() { return blockedUntil !== 0 && Date.now() < blockedUntil; }
  function block(retryAfter) {
    var s = typeof retryAfter === "string" && /^[0-9]{1,9}$/.test(retryAfter) ? Number(retryAfter) : WAIT_S;
    s = Math.min(MAX_WAIT_S, Math.max(1, s));
    blockedUntil = Date.now() + s * 1000;
  }
  function waitText() {
    var n = Math.max(1, Math.ceil((blockedUntil - Date.now()) / 60000));
    return n === 1 ? TEXT.waitOneMinute : TEXT.waitBefore + n + TEXT.waitMinutes;
  }

  // The answers both requests share: true when the page has moved to the state they mean.
  function ended(res) {
    var error = errorOf(res);
    if (res.status === 404) { end("dead"); return true; }
    if (res.status === 409 && error === "has_account") { end("taken"); return true; }
    if (res.status === 409 && error === "signup_paused") { end("paused"); return true; }
    if (res.status === 409 && error === "signup_closed") { end("closed"); return true; }
    if (res.status === 409 && error === "signed_in") { end("here"); return true; }
    return false;
  }

  var checking = false;

  function trouble(text) {
    only("opening");
    say($("opening-message"), text);
    $("opening-button").hidden = false;
    $("opening-button").focus();
  }

  function check() {
    if (code === "" || checking) return;
    var btn = $("opening-button");
    if (blocked()) { trouble(waitText()); return; }
    checking = true;
    say($("opening-message"), "");
    busy(btn, true);
    post(CHECK, { code: code }).then(function (res) {
      checking = false;
      busy(btn, false);
      var d = res.data;
      if (res.status === 200 && d !== null && typeof d === "object" && typeof d.email === "string" && d.email !== "") { choose(d.email); return; }
      if (ended(res)) return;
      if (res.status === 429) block(res.retryAfter);
      trouble(res.status === 429 ? waitText() : errorOf(res) === "network_unknown" ? TEXT.networkUnknown : TEXT.failed);
    }, function () {
      checking = false;
      busy(btn, false);
      trouble(TEXT.failed);
    });
  }

  function choose(email) {
    $("signup-email").textContent = email;
    only("choose");
    $("username").focus();
  }

  function usernameOf(v) {
    if (typeof v !== "string" || v.length > 64) return null;
    var name = v.replace(OUTER_SPACE, "");
    return SHAPE.test(name) ? name : null;
  }

  function refuse(text) {
    var input = $("username");
    say($("choose-message"), text);
    input.setAttribute("aria-invalid", "true");
    input.focus();
  }

  var creating = false;

  // "Create my account": the account is made only here, on a press, with one request at a time.
  function press() {
    var btn = $("choose-button");
    var input = $("username");
    var message = $("choose-message");
    if (code === "" || creating || btn.disabled) return;
    var name = usernameOf(input.value);
    if (name === null) { refuse(TEXT.badUsername); return; }
    if (blocked()) {
      say(message, waitText());
      btn.focus();
      return;
    }
    input.removeAttribute("aria-invalid");
    say(message, "");
    creating = true;
    busy(btn, true, TEXT.creating);
    input.setAttribute("readonly", "");
    function back() {
      creating = false;
      busy(btn, false);
      input.removeAttribute("readonly");
    }
    post(COMPLETE, { code: code, username: name }).then(function (res) {
      if (res.status === 200) {
        code = "";
        location.replace("/connections");
        return;
      }
      back();
      if (ended(res)) return;
      var error = errorOf(res);
      if (res.status === 400 && error === "reserved_username") { refuse(TEXT.reserved); return; }
      if (res.status === 400 && error === "bad_username") { refuse(TEXT.badUsername); return; }
      if (res.status === 409 && error === "username_taken") { refuse(TEXT.taken); return; }
      if (res.status === 429) block(res.retryAfter);
      say(message, res.status === 429 ? waitText() : errorOf(res) === "network_unknown" ? TEXT.networkUnknown : TEXT.failed);
      btn.focus();
    }, function () {
      back();
      say(message, TEXT.failed);
      btn.focus();
    });
  }

  $("opening-button").addEventListener("click", check);
  $("choose-button").addEventListener("click", press);
  $("choose-button").addEventListener("keydown", function (ev) {
    if (ev.repeat === true && (ev.key === "Enter" || ev.key === " ")) ev.preventDefault();
  });
  $("username").addEventListener("input", function () {
    $("username").removeAttribute("aria-invalid");
    say($("choose-message"), "");
  });
  $("username").addEventListener("keydown", function (ev) {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    if (ev.repeat === true) return;
    press();
  });
  $("here-button").addEventListener("click", function () { location.assign("/"); });

  if (code === "") {
    end("dead");
    return;
  }
  only("opening");
  check();
})();
`;

/** The made account's navigation in SIGNUP_JS, exactly as built. */
const MADE = `        code = "";
        location.replace("/connections");
        return;`;

/**
 * The sign-up page's script on a site with SIGNUP_NEXT_URL (src/signup.ts): the same, but when the
 * making's answer names where to go (`next`, which the server takes from the setting alone) and it is
 * an address of the shape the setting is held to (at most SIGNUP_NEXT_MAX characters, the strict https
 * shape or http on localhost, src/https-address.ts), a plain navigation there that replaces the sign-up
 * page in the history, so Back never opens a used link again; else the Connections page as always.
 * SIGNUP_JS itself is served when unset.
 */
export const SIGNUP_JS_NEXT = (() => {
  const at = SIGNUP_JS.indexOf(MADE);
  if (at < 0 || SIGNUP_JS.indexOf(MADE, at + 1) >= 0) throw new Error("signup page: the made account's navigation is not where it was");
  return (
    SIGNUP_JS.slice(0, at) +
    `        code = "";
        var next = res.data !== null && typeof res.data === "object" ? res.data.next : null;
        if (typeof next === "string" && next.length <= ${SIGNUP_NEXT_MAX} && (${STRICT_HTTPS_SHAPE.toString()}.test(next) || ${LOCAL_HTTP_SHAPE.toString()}.test(next))) location.replace(next);
        else location.replace("/connections");
        return;` +
    SIGNUP_JS.slice(at + MADE.length)
  );
})();
