// The appearance a person chooses in the account menu (src/dash/shell.ts): System, Light or Dark,
// remembered per browser in localStorage under THEME_KEY. System, the default, is the pages of
// before: they follow the system's colour scheme. Light and Dark set the root element's
// data-theme, whose colours the dashboard's stylesheet carries (chosenSchemeCss,
// src/brand-tokens.ts) and which win over the system's scheme both ways.
//
// /dash/theme.js is the one script of a dashboard page that is not deferred: it sits in the head
// before the stylesheet (dashHtml), so it runs before the body is parsed and the attribute is on the
// root element before the first paint, with no flash of the other scheme. It is a file of the app's
// own address, which every page's policy already allows ('self'; the three editors' policies, which
// list their scripts one by one, name it). It does nothing else at load: no request, no element.
//
// It defines one global, DashTheme, for the shared script's menu (src/dash/script.ts) and the
// Subscribe page (src/dash/billing.ts), which never touch storage themselves:
//   DashTheme.choice()   "system", "light" or "dark", as this page has it now
//   DashTheme.scheme()   the scheme the page is in now: the choice, or under System the system's
//   DashTheme.set(v)     chooses (anything but the three is System), remembers it when storage allows
//   DashTheme.onChange(fn)  fn(scheme, cause) each time the page's scheme changes, and on every set()
//                        here even when the scheme stays as it was; cause is "choice"
//                        (set here: this page's switch), "storage" (a choice, or storage cleared, in
//                        another tab of the browser) or "system" (the system's own scheme, under System)
// Storage that cannot be read (none, refused, throwing) is System; one that cannot be written
// leaves the choice on this page only. Nothing here throws.

/** Where the theme script is served. */
export const THEME_SCRIPT_PATH = "/dash/theme.js";

/** The one key the choice is kept under in localStorage: "light" or "dark"; none is System. */
export const THEME_KEY = "appearance";

export const THEME_JS = `var DashTheme = (function () {
  "use strict";
  var KEY = ${JSON.stringify(THEME_KEY)};
  var root = document.documentElement;
  var store = null;
  try { store = window.localStorage || null; } catch (e) { store = null; }
  function stored() {
    try {
      var v = store === null ? null : store.getItem(KEY);
      return v === "light" || v === "dark" ? v : "system";
    } catch (e) {
      return "system";
    }
  }
  var media = null;
  try { media = typeof window.matchMedia === "function" ? window.matchMedia("(prefers-color-scheme: dark)") : null; } catch (e) { media = null; }
  var choice = stored();
  function scheme() {
    if (choice !== "system") return choice;
    try { return media !== null && media.matches ? "dark" : "light"; } catch (e) { return "light"; }
  }
  function apply() {
    try {
      if (choice === "system") root.removeAttribute("data-theme");
      else root.setAttribute("data-theme", choice);
    } catch (e) {}
  }
  var listeners = [];
  var last = scheme();
  // Once per change of the scheme; but every use of this page's switch ("choice") is told, even one
  // that leaves the scheme as it is (the Subscribe page then fixes a form of the other scheme).
  function tell(cause) {
    var now = scheme();
    if (now === last && cause !== "choice") return;
    last = now;
    listeners.slice().forEach(function (fn) {
      try { fn(now, cause); } catch (e) {}
    });
  }
  function fromSystem() { tell("system"); }
  apply();
  try {
    if (media !== null && typeof media.addEventListener === "function") media.addEventListener("change", fromSystem);
    else if (media !== null && typeof media.addListener === "function") media.addListener(fromSystem);
  } catch (e) {}
  // A choice made in another tab of this browser, or its storage cleared there (key null): read again.
  try {
    window.addEventListener("storage", function (ev) {
      if (ev && ev.key !== KEY && ev.key !== null) return;
      choice = stored();
      apply();
      tell("storage");
    });
  } catch (e) {}
  return {
    choice: function () { return choice; },
    scheme: scheme,
    set: function (v) {
      choice = v === "light" || v === "dark" ? v : "system";
      try {
        if (store !== null) {
          if (choice === "system") store.removeItem(KEY);
          else store.setItem(KEY, choice);
        }
      } catch (e) {}
      apply();
      tell("choice");
    },
    onChange: function (fn) {
      if (typeof fn === "function") listeners.push(fn);
    },
  };
})();
`;
