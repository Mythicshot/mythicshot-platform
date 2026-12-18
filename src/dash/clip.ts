// The clip editor page (Plan 18b, card W4a): /gifs/<item id>/edit on the app address, reached from
// the GIFs page's Edit, as in the approved mockup's "Clip editor" and "Clip: saving" screens. This
// slice: trim the start and end, cut out a part, speed and scale, MP4 in and MP4 out, "Replace this
// clip" and "Save as a new clip", progress and Cancel while the new clip is made and sent, the check
// of what the browser can do, and a plain state when it cannot make the clip.
//
// Like the tour editor (src/dash/editor.ts) it is a dashboard page (src/dash/shell.ts) whose
// document is fixed text, the same for every item id of the right shape and for everyone on a site,
// made with no database or storage call: the script (src/clip/main.ts) reads the id from the address
// and asks the API, which answers another workspace's item exactly as one that does not exist. The
// only site setting in it is the size limit of a clip (and of a restricted one), which the encoder
// aims under. Its script and stylesheet are generated (scripts/clip-bundle.ts, src/clip/assets.ts)
// and served at /dash/clip.js and /dash/clip.css; its worker, which makes the clip, is a file of its
// own with a content hash in its name (src/clip/worker.ts), under its own policy.
//
// Every word of the document is in CLIP_WORDS, each marked with where it comes from: the mockup, an
// existing page, or new (for the owner's yes). The script's words are in src/clip/words.ts.
import { SUBSCRIBE_PATH } from "../billing-rules.ts";
import { CLIP_WORKER_PATH } from "../clip/assets.ts";
import { normaliseHost, originOf, type Hosts } from "../hosts.ts";
import { escapeHtml } from "../signin/invite.ts";
import { dashHtml } from "./shell.ts";
import { THEME_SCRIPT_PATH } from "./theme.ts";

/** The page's path pattern: one item, by the API's own id shape. */
export const CLIP_PATH = /^\/gifs\/(med_[0-9a-f]{24})\/edit$/;
export const CLIP_SCRIPT_PATH = "/dash/clip.js";
export const CLIP_STYLE_PATH = "/dash/clip.css";
export { CLIP_WORKER_PATH };

/** The words of the page's document. `mockup`: verbatim from the approved mockup; the rest as marked. */
export const CLIP_WORDS = {
  // mockup
  back: "← GIFs",
  undo: "Undo",
  redo: "Redo",
  saveNew: "Save as a new clip",
  replace: "Replace this clip",
  thisClip: "This clip",
  playback: "Playback",
  speed: "Speed",
  output: "Output",
  scale: "Scale",
  after: "After your edits",
  browserNote: "Your browser makes the new clip. Longer clips take longer, and the tab has to stay open.",
  play: "Play",
  previous: "Previous frame",
  next: "Next frame",
  startHere: "Start here",
  endHere: "End here",
  cutOut: "Cut out a part",
  makingTitle: "Making the new clip",
  makingText: "Your browser is making it. Keep this tab open.",
  cancel: "Cancel",
  // The Settings page's lock line (src/dash/settings.ts).
  plans: "See the plans",
  // NEW, for the owner's yes: the lock line of a workspace without a paid plan, as the tour editor's.
  locked: "Editing clips in the browser comes with a paid plan.",
} as const;

/** The speeds and scales of the mockup's lists, with their values. */
export const CLIP_SPEEDS = [
  { value: "0.25", text: "0.25×" },
  { value: "0.5", text: "0.5×" },
  { value: "1", text: "1×" },
  { value: "1.5", text: "1.5×" },
  { value: "2", text: "2×" },
  { value: "4", text: "4×" },
] as const;
export const CLIP_SCALES = [
  { value: "1", text: "100%" },
  { value: "0.75", text: "75%" },
  { value: "0.5", text: "50%" },
  { value: "0.25", text: "25%" },
] as const;

const w = (s: string) => escapeHtml(s);
const W = CLIP_WORDS;
const opt = (o: { value: string; text: string }, selected: boolean) => `<option value="${o.value}"${selected ? " selected" : ""}>${w(o.text)}</option>`;

/** The page's body: fixed text only, and the two size limits of this site. The script fills the clip's name and every line through textContent. */
function clipMain(limits: { maxBytes: number; restrictedMaxBytes: number }): string {
  return `  <p class="message ed-message" id="ce-message" role="status" aria-live="polite" hidden></p>
  <p class="hint lock ed-locked" id="ce-locked" hidden><span>${w(W.locked)}</span> <a href="${w(SUBSCRIBE_PATH)}">${w(W.plans)}</a></p>
  <div class="ed clip" id="ce" data-max-bytes="${limits.maxBytes}" data-restricted-max-bytes="${limits.restrictedMaxBytes}" hidden>
    <div class="ed-top">
      <a class="back" href="/gifs">${w(W.back)}</a>
      <span class="name" id="ce-name"></span>
      <span class="state" id="ce-state" role="status" aria-live="polite"></span>
      <span class="sp"></span>
      <button type="button" class="tb ghost" id="ce-undo" aria-keyshortcuts="Control+Z Meta+Z" disabled>${w(W.undo)}</button>
      <button type="button" class="tb ghost" id="ce-redo" aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Shift+Z" disabled>${w(W.redo)}</button>
      <button type="button" class="tb" id="ce-save-new" disabled>${w(W.saveNew)}</button>
      <button type="button" class="tb primary" id="ce-replace" disabled>${w(W.replace)}</button>
    </div>
    <div class="canvas" id="ce-canvas">
      <video class="ce-video" id="ce-video" muted playsinline preload="auto"></video>
    </div>
    <div class="props" id="ce-props">
      <h4>${w(W.thisClip)}</h4>
      <p class="muted" id="ce-about"></p>
      <p class="note" id="ce-problem" role="status" hidden></p>
      <h4>${w(W.playback)}</h4>
      <label for="ce-speed">${w(W.speed)}</label><select id="ce-speed">${CLIP_SPEEDS.map((o) => opt(o, o.value === "1")).join("")}</select>
      <h4>${w(W.output)}</h4>
      <label for="ce-scale">${w(W.scale)}</label><select id="ce-scale">${CLIP_SCALES.map((o) => opt(o, o.value === "1")).join("")}</select>
      <span class="lbl">${w(W.after)}</span>
      <p class="muted" id="ce-after"></p>
      <p class="muted">${w(W.browserNote)}</p>
    </div>
    <div class="tl" id="ce-tl">
      <div class="tl-row">
        <button type="button" class="tb" id="ce-play">${w(W.play)}</button><button type="button" class="tb ghost" id="ce-prev">${w(W.previous)}</button><button type="button" class="tb ghost" id="ce-next">${w(W.next)}</button>
        <span id="ce-frame"></span><span class="sp"></span>
        <button type="button" class="tb ghost" id="ce-start">${w(W.startHere)}</button><button type="button" class="tb ghost" id="ce-end">${w(W.endHere)}</button><button type="button" class="tb ghost" id="ce-cut" aria-pressed="false">${w(W.cutOut)}</button>
      </div>
      <div class="track" id="ce-track" aria-hidden="true"><span class="cut l" id="ce-cut-l"></span><span class="cut r" id="ce-cut-r"></span><span class="cuts" id="ce-cuts"></span><span class="mark" id="ce-mark" hidden></span><span class="grip l" id="ce-grip-l"></span><span class="grip r" id="ce-grip-r"></span><span class="head" id="ce-head"></span></div>
    </div>
  </div>
  <div class="backdrop" id="ce-dialog" hidden>
    <div class="dialog" id="ce-box" role="dialog" aria-modal="true" aria-labelledby="ce-dialog-title" aria-describedby="ce-dialog-text ce-dialog-hint">
      <h2 id="ce-dialog-title" tabindex="-1">${w(W.makingTitle)}</h2>
      <p class="sub" id="ce-dialog-text">${w(W.makingText)}</p>
      <div class="bar" id="ce-bar" role="progressbar" aria-labelledby="ce-dialog-title" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"><i id="ce-bar-fill"></i></div>
      <p class="hint" id="ce-dialog-hint" aria-live="polite"></p>
      <div class="two"><button type="button" class="btn quiet" id="ce-cancel">${w(W.cancel)}</button></div>
    </div>
  </div>`;
}

/** The clip editor's document for a site with these limits: the same for every item and for everyone on it. */
export function clipHtml(limits: { maxBytes: number; restrictedMaxBytes: number }): string {
  return dashHtml({ title: W.thisClip, active: "gifs", main: clipMain(limits), script: CLIP_SCRIPT_PATH, style: CLIP_STYLE_PATH, mainClass: "ed-page" });
}

/**
 * The clip editor's policy: as tight as the tour editor's (editorCsp), with the app's origin from the
 * configuration only (the app address, or SITE_HOST in one-address mode), plus exactly what the page
 * needs: worker-src for its one worker file, and media-src blob: for the preview, which plays the
 * clip from the bytes the page already read (no address of the file is ever given to the element).
 * Pictures only the brand's marks, scripts only the theme script, the shared one, this page's and billing's, requests
 * only to the API. Never unsafe-inline or unsafe-eval, no wasm, no other origin, no frame, no form.
 */
export function clipCsp(config: { hosts?: Hosts | null; siteHost?: string | null }): string {
  const hosts = config.hosts ?? null;
  const site = hosts !== null ? hosts.app : typeof config.siteHost === "string" ? normaliseHost(config.siteHost) : null;
  if (site === null) {
    return "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; worker-src 'self'; media-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  }
  const o = originOf(site);
  const img = [`${o}/dash/mark.svg`, `${o}/dash/wordmark-dark.png`, `${o}/dash/wordmark-light.png`, `${o}/favicon.svg`, `${o}/favicon.ico`].join(" ");
  const style = [`${o}/dash/dash.css`, `${o}${CLIP_STYLE_PATH}`].join(" ");
  const script = [`${o}${THEME_SCRIPT_PATH}`, `${o}/dash/dash.js`, `${o}${CLIP_SCRIPT_PATH}`, `${o}/dash/billing.js`].join(" ");
  return `default-src 'none'; img-src ${img}; style-src ${style}; font-src ${o}/fonts/; script-src ${script}; worker-src ${o}${CLIP_WORKER_PATH}; media-src blob:; connect-src ${o}/api/v1/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}

/** The worker file's own policy: it runs its own code and fetches nothing (the page hands it the clip's bytes). */
export const CLIP_WORKER_CSP = "default-src 'none'";
