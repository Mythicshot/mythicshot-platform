// The stylesheet and the script of the pages a shared link opens (src/media-page.ts),
// served as /s/share.css and /s/share.js. Colours and type are the brand's tokens and
// Manrope (src/brand-css.ts), in both colour schemes from the system. The only url() is the
// font, on this address; nothing from another origin. The script pauses and plays an MP4 clip
// when it is clicked, and on a page the dashboard opened (the fragment FROM_DASHBOARD, never
// inside a frame) shows "Back to dashboard" at the end of the header (src/back-link.ts).
import { BACK_PATHS, BACK_TO_DASHBOARD, FROM_DASHBOARD } from "./back-link.ts";
import { PAGE_BASE_CSS } from "./brand-css.ts";

/** Where the stylesheet is served. */
export const SHARE_CSS_PATH = "/s/share.css";
/** Where the script is served. */
export const SHARE_JS_PATH = "/s/share.js";

export const SHARE_CSS = `${PAGE_BASE_CSS}* { box-sizing: border-box; }
html { background: var(--ground); }
body { margin: 0; background: var(--ground); color: var(--text); font: 15px/22px var(--font-sans); }
::selection { background: var(--selection); color: var(--text); }
a { color: var(--accent-text); text-underline-offset: 2px; }
a:hover { text-decoration-thickness: 2px; }
:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.top { display: flex; justify-content: space-between; align-items: center; gap: 10px; padding: 12px 18px; border-bottom: 1px solid var(--border); background: var(--surface); }
.brand { font-weight: 700; }
.who { color: var(--text-muted); font-size: 14px; }
.top .back { font-size: 14px; white-space: nowrap; }
main { padding: 0 0 24px; }
.stage { margin: 18px; border: 1px solid var(--border); border-radius: var(--radius-lg); background: var(--surface); overflow: hidden; display: flex; justify-content: center; align-items: center; }
.stage img, .stage video { display: block; max-width: 100%; height: auto; max-height: calc(100vh - 220px); object-fit: contain; }
.stage video { cursor: pointer; }
.meta { padding: 0 18px; display: flex; justify-content: space-between; align-items: flex-start; gap: 12px 18px; flex-wrap: wrap; }
.meta > div { min-width: 0; }
.meta h1 { font-size: 20px; line-height: 28px; font-weight: 700; margin: 0 0 2px; overflow-wrap: anywhere; }
.d { color: var(--text-muted); font-size: 13px; line-height: 18px; margin: 0; }
.acts { display: flex; gap: 8px; flex-wrap: wrap; justify-content: flex-end; }
.btn { display: inline-flex; align-items: center; justify-content: center; min-height: var(--control-dense); text-align: center; border-radius: var(--radius-md); padding: 7px 14px; font-weight: 600; font-size: 13px; line-height: 18px; white-space: nowrap; color: var(--text); background: var(--surface); border: 1px solid var(--border-strong); text-decoration: none; }
.btn:hover { background: var(--ground); border-color: var(--text-muted); text-decoration: underline; text-decoration-thickness: 2px; text-underline-offset: 3px; }
.foot { padding: 0 18px 24px; color: var(--text-muted); font-size: 13px; }
.gone { text-align: center; padding: 48px 18px 32px; }
.gone h1 { font-size: 24px; line-height: 32px; font-weight: 700; margin: 0 0 8px; }
.gone p { color: var(--text-muted); max-width: 44ch; margin: 0 auto; }
@media (max-width: 600px) {
  .stage { margin: 12px; }
  .stage img, .stage video { max-height: 70vh; }
  .acts { justify-content: flex-start; }
}
`;

export const SHARE_JS = `(function () {
  "use strict";
  // Back to dashboard (src/back-link.ts): only with the dashboard's fragment, never inside a
  // frame, and only on an item's page; the fragment is taken out of the address first, so a
  // link copied from it is the plain one. The link leads to this address's /dashboard/<kind>.
  (function () {
    var KINDS = { "/i/": ${JSON.stringify(BACK_PATHS.images)}, "/r/": ${JSON.stringify(BACK_PATHS.gifs)} };
    if (location.hash !== ${JSON.stringify(FROM_DASHBOARD)}) return;
    var framed;
    try { framed = window.self !== window.top; } catch (e) { framed = true; }
    if (framed) return;
    // Not from another site's page: a page reached through a link on another origin (its referrer)
    // shows nothing. The dashboard's links send no referrer, and a link pasted into another app usually
    // sends none either, so this tells only what a referrer says.
    var ref = typeof document.referrer === "string" ? document.referrer : "";
    if (ref !== "") {
      var from = /^[a-z][a-z0-9+.-]*:\\/\\/[^\\/?#]*/i.exec(ref);
      if (from === null || from[0].toLowerCase() !== String(location.origin).toLowerCase()) return;
    }
    var start = String(location.pathname).slice(0, 3);
    if (!Object.prototype.hasOwnProperty.call(KINDS, start)) return;
    var header = null;
    var kids = document.body.children;
    for (var i = 0; i < kids.length; i++) if (String(kids[i].tagName).toLowerCase() === "header") { header = kids[i]; break; }
    if (header === null) return;
    try { history.replaceState(history.state, "", location.pathname + location.search); } catch (e) { /* the link still works */ }
    var a = document.createElement("a");
    a.className = "back";
    a.setAttribute("href", KINDS[start]);
    a.textContent = ${JSON.stringify(BACK_TO_DASHBOARD)};
    header.appendChild(a);
  })();
  var clip = document.getElementById("clip");
  if (!clip || clip.tagName !== "VIDEO") return;
  clip.muted = true;
  function toggle() {
    if (clip.paused) {
      var playing = clip.play();
      if (playing && typeof playing.catch === "function") playing.catch(function () {});
    } else {
      clip.pause();
    }
  }
  clip.addEventListener("click", toggle);
  clip.addEventListener("keydown", function (e) {
    if (e.key === " " || e.key === "Enter") {
      e.preventDefault();
      toggle();
    }
  });
})();
`;
