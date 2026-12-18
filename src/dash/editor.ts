// The tour editor page (Plan 18, piece W1; card W1b): /tours/<tour id>/edit on the app address, as
// in the mockup the owner approved on 2026-11-30 (the picture in the middle, the steps strip under
// it, a right panel with a "This step" and a "Tour" tab). It edits a tour's draft through the
// draft requests (src/draft.ts): the card's text and where it points and sits, the pulse, the
// spotlight, text and bubble notes, each step's zoom and "continue on a click anywhere", the whole
// tour's look, zoom and spotlight, cover card, always-on button, end card and autoplay, reordering
// and removing steps, and "Publish changes" through the existing publish; card W1c adds Undo and
// Redo, Preview (the draft in the player, src/draft-view.ts, in a tab of its own), Duplicate, and
// the list of changes in the Publish dialog.
//
// The page is a dashboard page (src/dash/shell.ts): the top bar and the session through the
// shared script, the same anti-forgery header on every change, the same headers but its own
// policy (editorCsp). Its document is fixed text, the same for every tour id of the right shape
// and for everyone, with no database or storage call: the script reads the tour's id from the
// address and asks the API, which answers another workspace's tour exactly as one that does not
// exist. Its script and stylesheet are generated (scripts/editor-bundle.ts, src/editor/assets.ts),
// because the editor is far larger than the dashboard's inline scripts, and are served at
// /dash/editor.js and /dash/editor.css with the dashboard's headers.
//
// Every word on the page is in EDITOR_WORDS (the document) or the script's TEXT (src/editor/main.ts),
// each marked with where it comes from: the mockup, an existing page, or new (for the owner's yes).
import { SUBSCRIBE_PATH } from "../billing-rules.ts";
import { originOf, type Hosts } from "../hosts.ts";
import { normaliseHost } from "../hosts.ts";
import { escapeHtml } from "../signin/invite.ts";
import { dashHtml } from "./shell.ts";
import { THEME_SCRIPT_PATH } from "./theme.ts";
import { GO_BACK } from "../editor/words.ts";

/** The page's path pattern: one tour, by the API's own id shape. */
export const EDITOR_PATH = /^\/tours\/(tour_[0-9a-f]{24})\/edit$/;
export const EDITOR_SCRIPT_PATH = "/dash/editor.js";
export const EDITOR_STYLE_PATH = "/dash/editor.css";

/** The words of the page's document. `mockup`: verbatim from the approved mockup; the rest as marked. */
export const EDITOR_WORDS = {
  // mockup
  back: "← Tours",
  publish: "Publish changes",
  select: "Select",
  card: "Card",
  spotlight: "Spotlight",
  text: "Text",
  bubble: "Bubble",
  hint: "Type on the card. Drag the pulse or the spotlight to move them.",
  thisStep: "This step",
  tour: "Tour",
  pointsAt: "Points at",
  hotspot: "Hotspot",
  spotIPick: "A spot I pick",
  nothing: "Nothing",
  sits: "Sits",
  fitsBest: "Where it fits best",
  above: "Above",
  below: "Below",
  left: "Left",
  right: "Right",
  pulse: "Pulse",
  whereIClicked: "Where I clicked",
  zoomSpot: "Zoom to the spotlight",
  followTour: "Follow the tour",
  on: "On",
  off: "Off",
  anywhere: "Continue on a click anywhere",
  look: "Look",
  cardStyle: "Card style",
  dark: "Dark",
  light: "Light",
  compact: "Compact bar",
  matchViewer: "Match viewer",
  accent: "Accent colour",
  accentCode: "Accent colour code",
  hotspotDot: "Dot",
  none: "None",
  backdrop: "Backdrop",
  auto: "Auto",
  pickColour: "Pick a colour",
  progress: "Progress bar",
  zoomAndSpot: "Zoom and spotlight",
  zoomToward: "Zoom toward each step's spot",
  amount: "Amount",
  soft: "Soft edge",
  darken: "Darken",
  coverCard: "Cover card",
  showCover: "Show a cover card first",
  alwaysOn: "Always-on button",
  label: "Label",
  link: "Link",
  endCard: "End card",
  replay: "Show Replay",
  autoplay: "Autoplay",
  moveOn: "Move on by itself",
  copyAll: "Copy to all steps",
  removeStep: "Remove step",
  undo: "Undo",
  redo: "Redo",
  preview: "Preview",
  duplicate: "Duplicate",
  publishTitle: "Publish these changes?",
  publishText: "Viewers see the new version as soon as you publish. The link and any embeds stay the same.",
  keepEditing: "Keep editing",
  publishGo: "Publish",
  publishHint: "The version live now is kept for 30 days, so you can go back to it.",
  // The Tours page's delete question (src/dash/tours.ts).
  keepIt: "Keep it",
  // The Settings page's lock line (src/dash/settings.ts).
  plans: "See the plans",
  // NEW, for the owner's yes: the remove question's title and line (true for a copy that shares its picture too; the line's second sentence is the Chapters box's own).
  removeTitle: "Remove this step?",
  removeText: "This cannot be undone. Visitors keep seeing the tour as it is until you publish.",
  // NEW, for the owner's yes: the lock line of a workspace without a paid plan (every paid plan has the editor).
  locked: "Editing tours in the browser comes with a paid plan.",
  // NEW, for the owner's yes: under the always-on button's link while it is not one the tour can use.
  linkHint: "Use a link that starts with https://.",
  // mockup (card W3): the rail's Draw group, each tool tagged "picture"; the step's Picture section; the strip's last item; the Obfuscate panel.
  draw: "Draw",
  arrow: "Arrow",
  rectangle: "Rectangle",
  highlight: "Highlight",
  obfuscate: "Obfuscate",
  crop: "Crop",
  pictureTag: "picture",
  picture: "Picture",
  replace: "Replace picture…",
  replaceLine: "PNG or JPG, up to 2 MB. The step keeps its card, pulse and spotlight.",
  addStep: "+ Add step",
  hideAs: "Hide as",
  pixelate: "Pixelate",
  blur: "Blur",
  hiddenGone: "Once published, what was hidden cannot be brought back from the tour.",
  // The mockup's own word (its clip dialog).
  cancel: "Cancel",
  // NEW, for the owner's yes: the Draw panel's note (the mockup's first sentence; the picture is uploaded to the draft at Apply, not at Publish), its Undo line and its button.
  drawNote: "This changes the picture itself. Your browser makes the new picture and uploads it to your draft when you apply it. The picture your viewers see now stays until you publish.",
  drawUndo: "Applying it cannot be undone.",
  apply: "Apply",
  // NEW, for the owner's yes (card W5, src/editor/words.ts GO_BACK): the way back under the mockup's line, and its confirmation.
  goBack: GO_BACK.action,
  goBackTitle: GO_BACK.title,
  goBackText: GO_BACK.text,
  goBackGo: GO_BACK.go,
  goBackRemove: GO_BACK.remove,
  removePreviousTitle: GO_BACK.removeTitle,
  removePreviousText: GO_BACK.removeText,
  removePreviousGo: GO_BACK.removeGo,
} as const;

/** The accent swatches of the mockup, in its order, each with its name (NEW, for the owner's yes: the swatches' accessible names). */
export const EDITOR_SWATCHES = [
  { colour: "#6d4ae8", name: "Purple" },
  { colour: "#2f7df6", name: "Blue" },
  { colour: "#12a37f", name: "Green" },
  { colour: "#e8b84a", name: "Yellow" },
  { colour: "#e5484d", name: "Red" },
] as const;

const w = (s: string) => escapeHtml(s);
const W = EDITOR_WORDS;

const opt = (value: string, text: string) => `<option value="${value}">${w(text)}</option>`;

const STEP_PANEL = `      <div class="panel" id="panel-step" role="tabpanel" aria-labelledby="tab-step">
        <h4>${w(W.card)}</h4>
        <label for="f-points">${w(W.pointsAt)}</label><select id="f-points">${opt("hotspot", W.hotspot)}${opt("point", W.spotIPick)}${opt("none", W.nothing)}</select>
        <label for="f-side">${w(W.sits)}</label><select id="f-side">${opt("auto", W.fitsBest)}${opt("top", W.above)}${opt("bottom", W.below)}${opt("left", W.left)}${opt("right", W.right)}</select>
        <h4 id="h-pulse">${w(W.pulse)}</h4>
        <select id="f-pulse" aria-labelledby="h-pulse">${opt("recorded", W.whereIClicked)}${opt("picked", W.spotIPick)}</select>
        <h4>${w(W.thisStep)}</h4>
        <label for="f-zoom">${w(W.zoomSpot)}</label><select id="f-zoom">${opt("follow", W.followTour)}${opt("on", W.on)}${opt("off", W.off)}</select>
        <label class="chk"><input type="checkbox" id="f-anywhere"> ${w(W.anywhere)}</label>
        <h4>${w(W.picture)}</h4>
        <button type="button" class="tb" id="ed-replace" aria-describedby="ed-replace-line">${w(W.replace)}</button>
        <p class="muted" id="ed-replace-line">${w(W.replaceLine)}</p>
      </div>`;

/** The Draw group's panel, in the place of the tabs' panels while a tool of it is chosen (the mockup's Obfuscate panel). */
const DRAW_PANEL = `      <div class="panel" id="panel-draw" role="region" aria-labelledby="draw-title" hidden>
        <h4 id="draw-title"></h4>
        <div id="draw-hide" hidden><label for="f-hide">${w(W.hideAs)}</label><select id="f-hide">${opt("pixelate", W.pixelate)}${opt("blur", W.blur)}</select></div>
        <p class="note">${w(W.drawNote)}</p>
        <p class="muted" id="draw-gone" hidden>${w(W.hiddenGone)}</p>
        <p class="muted" id="draw-loss" role="status" aria-live="polite" hidden></p>
        <p class="muted">${w(W.drawUndo)}</p>
        <div class="two"><button type="button" class="tb" id="draw-cancel">${w(W.cancel)}</button><button type="button" class="tb primary" id="draw-apply">${w(W.apply)}</button></div>
      </div>`;

const tool = (id: string, word: string) => `      <button type="button" class="tool" id="${id}"><i></i>${w(word)}<span class="px">${w(W.pictureTag)}</span></button>`;

const TOUR_PANEL = `      <div class="panel" id="panel-tour" role="tabpanel" aria-labelledby="tab-tour" hidden>
        <h4>${w(W.look)}</h4>
        <label for="f-style">${w(W.cardStyle)}</label><select id="f-style">${opt("dark", W.dark)}${opt("light", W.light)}${opt("compact", W.compact)}${opt("auto", W.matchViewer)}</select>
        <span class="lbl" id="l-accent">${w(W.accent)}</span>
        <div class="swatches" role="group" aria-labelledby="l-accent">${EDITOR_SWATCHES.map((s) => `<button type="button" class="sw" data-colour="${s.colour}" aria-label="${w(s.name)}" aria-pressed="false"></button>`).join("")}<input type="text" class="code" id="f-accent" maxlength="7" autocomplete="off" spellcheck="false" aria-label="${w(W.accentCode)}"></div>
        <label for="f-hotspot">${w(W.hotspot)}</label><select id="f-hotspot">${opt("pulse", W.pulse)}${opt("dot", W.hotspotDot)}${opt("none", W.none)}</select>
        <label for="f-backdrop">${w(W.backdrop)}</label><select id="f-backdrop">${opt("auto", W.auto)}${opt("pick", W.pickColour)}</select>
        <input type="color" class="colour" id="f-backdrop-colour" aria-label="${w(W.backdrop)}" hidden>
        <label class="chk"><input type="checkbox" id="f-bar"> ${w(W.progress)}</label>
        <h4>${w(W.zoomAndSpot)}</h4>
        <label class="chk"><input type="checkbox" id="f-zoom-on"> ${w(W.zoomToward)}</label>
        <span class="lbl" id="l-amount">${w(W.amount)}</span><div class="rng"><input type="range" id="f-amount" min="105" max="140" step="1" aria-labelledby="l-amount"><span id="f-amount-v"></span></div>
        <label class="chk"><input type="checkbox" id="f-soft"> ${w(W.soft)}</label>
        <span class="lbl" id="l-darken">${w(W.darken)}</span><div class="rng"><input type="range" id="f-darken" min="10" max="90" step="1" aria-labelledby="l-darken"><span id="f-darken-v"></span></div>
        <h4>${w(W.coverCard)}</h4>
        <label class="chk"><input type="checkbox" id="f-cover"> ${w(W.showCover)}</label>
        <h4>${w(W.alwaysOn)}</h4>
        <label for="f-cta-label">${w(W.label)}</label><input type="text" id="f-cta-label" autocomplete="off">
        <label for="f-cta-url">${w(W.link)}</label><input type="text" id="f-cta-url" inputmode="url" autocomplete="off" spellcheck="false" aria-describedby="f-cta-hint">
        <p class="muted" id="f-cta-hint" hidden>${w(W.linkHint)}</p>
        <h4>${w(W.endCard)}</h4>
        <label for="f-end-text">${w(W.text)}</label><input type="text" id="f-end-text" autocomplete="off">
        <label class="chk"><input type="checkbox" id="f-replay"> ${w(W.replay)}</label>
        <h4>${w(W.autoplay)}</h4>
        <label class="chk"><input type="checkbox" id="f-autoplay"> ${w(W.moveOn)}</label>
      </div>`;

/** The page's body: fixed text only. The script fills the tour's name, its picture and its steps through textContent and safe attributes. */
const EDITOR_MAIN = `  <p class="message ed-message" id="ed-message" role="status" aria-live="polite" hidden></p>
  <p class="message ed-message" id="ed-held" role="status" aria-live="polite" hidden><span id="ed-held-text"></span> <a id="ed-held-link" target="_blank" rel="noopener noreferrer"></a></p>
  <p class="hint lock ed-locked" id="ed-locked" hidden><span>${w(W.locked)}</span> <a href="${w(SUBSCRIBE_PATH)}" id="ed-plans">${w(W.plans)}</a></p>
  <div class="ed" id="ed" hidden>
    <div class="ed-top">
      <a class="back" href="/tours">${w(W.back)}</a>
      <span class="name" id="ed-name"></span>
      <span class="state" id="ed-state" role="status" aria-live="polite"></span>
      <button type="button" class="tb ghost" id="ed-retry" hidden></button>
      <span class="sp"></span>
      <button type="button" class="tb ghost" id="ed-undo" aria-keyshortcuts="Control+Z Meta+Z" disabled>${w(W.undo)}</button>
      <button type="button" class="tb ghost" id="ed-redo" aria-keyshortcuts="Control+Y Control+Shift+Z Meta+Shift+Z" disabled>${w(W.redo)}</button>
      <button type="button" class="tb" id="ed-preview">${w(W.preview)}</button>
      <button type="button" class="tb primary" id="ed-publish">${w(W.publish)}</button>
    </div>
    <div class="rail" id="ed-rail">
      <button type="button" class="tool" id="tool-select"><i></i>${w(W.select)}</button>
      <button type="button" class="tool" id="tool-card"><i></i>${w(W.card)}</button>
      <button type="button" class="tool" id="tool-spot"><i></i>${w(W.spotlight)}</button>
      <button type="button" class="tool" id="tool-text"><i></i>${w(W.text)}</button>
      <button type="button" class="tool" id="tool-bubble"><i></i>${w(W.bubble)}</button>
      <h3>${w(W.draw)}</h3>
${tool("tool-arrow", W.arrow)}
${tool("tool-rect", W.rectangle)}
${tool("tool-highlight", W.highlight)}
${tool("tool-hide", W.obfuscate)}
${tool("tool-crop", W.crop)}
    </div>
    <div class="canvas" id="ed-canvas">
      <div class="ed-stage-wrap" id="ed-stage-wrap"></div>
      <span class="hint-pill" id="ed-hint">${w(W.hint)}</span>
    </div>
    <div class="props" id="ed-props">
      <div class="tabs" role="tablist">
        <button type="button" role="tab" id="tab-step" aria-selected="true" aria-controls="panel-step">${w(W.thisStep)}</button>
        <button type="button" role="tab" id="tab-tour" aria-selected="false" aria-controls="panel-tour" tabindex="-1">${w(W.tour)}</button>
      </div>
${STEP_PANEL}
${TOUR_PANEL}
${DRAW_PANEL}
    </div>
    <div class="strip" id="ed-strip">
      <span class="lab" id="ed-count"></span>
      <ol class="ths" id="ed-thumbs"></ol>
      <button type="button" class="th add" id="ed-add">${w(W.addStep)}</button>
      <span class="sp"></span>
      <button type="button" class="tb ghost" id="ed-copy">${w(W.copyAll)}</button>
      <button type="button" class="tb ghost" id="ed-duplicate">${w(W.duplicate)}</button>
      <button type="button" class="tb ghost" id="ed-remove">${w(W.removeStep)}</button>
    </div>
    <input type="file" id="ed-file" accept="image/png,image/jpeg" hidden>
  </div>
  <div class="backdrop" id="publish-dialog" hidden>
    <div class="dialog" id="publish-box" aria-modal="true" aria-labelledby="publish-title" aria-describedby="publish-text publish-line publish-list publish-hint">
      <h2 id="publish-title" tabindex="-1">${w(W.publishTitle)}</h2>
      <p class="sub" id="publish-text">${w(W.publishText)}</p>
      <p class="sub" id="publish-line" hidden></p>
      <ul class="changes" id="publish-list" hidden></ul>
      <p class="hint" id="publish-hint" hidden>${w(W.publishHint)}</p>
      <p class="hint" id="publish-back-line" hidden><button type="button" class="link-button" id="publish-back" disabled>${w(W.goBack)}</button></p>
      <p class="message" id="publish-message" role="status" aria-live="polite" hidden></p>
      <div class="two">
        <button type="button" class="btn quiet" id="publish-keep">${w(W.keepEditing)}</button>
        <button type="button" class="btn" id="publish-go">${w(W.publishGo)}</button>
      </div>
    </div>
  </div>
  <div class="backdrop" id="goback-dialog" hidden>
    <div class="dialog" id="goback-box" aria-modal="true" aria-labelledby="goback-title" aria-describedby="goback-text">
      <h2 id="goback-title" tabindex="-1">${w(W.goBackTitle)}</h2>
      <p class="sub" id="goback-text">${w(W.goBackText)}</p>
      <p class="message" id="goback-message" role="status" aria-live="polite" hidden></p>
      <p class="hint"><button type="button" class="link-button" id="goback-remove">${w(W.goBackRemove)}</button></p>
      <div class="two">
        <button type="button" class="btn quiet" id="goback-keep">${w(W.keepEditing)}</button>
        <button type="button" class="btn" id="goback-go">${w(W.goBackGo)}</button>
      </div>
    </div>
  </div>
  <div class="backdrop" id="dropprev-dialog" hidden>
    <div class="dialog" id="dropprev-box" aria-modal="true" aria-labelledby="dropprev-title" aria-describedby="dropprev-text">
      <h2 id="dropprev-title" tabindex="-1">${w(W.removePreviousTitle)}</h2>
      <p class="sub" id="dropprev-text">${w(W.removePreviousText)}</p>
      <p class="message" id="dropprev-message" role="status" aria-live="polite" hidden></p>
      <div class="two">
        <button type="button" class="btn quiet" id="dropprev-keep">${w(W.keepIt)}</button>
        <button type="button" class="btn danger" id="dropprev-go">${w(W.removePreviousGo)}</button>
      </div>
    </div>
  </div>
  <div class="backdrop" id="remove-dialog" hidden>
    <div class="dialog" id="remove-box" aria-modal="true" aria-labelledby="remove-title" aria-describedby="remove-text">
      <h2 id="remove-title" tabindex="-1">${w(W.removeTitle)}</h2>
      <p class="sub" id="remove-text">${w(W.removeText)}</p>
      <p class="message" id="remove-message" role="status" aria-live="polite" hidden></p>
      <div class="two">
        <button type="button" class="btn quiet" id="remove-keep">${w(W.keepIt)}</button>
        <button type="button" class="btn danger" id="remove-go">${w(W.removeStep)}</button>
      </div>
    </div>
  </div>`;

/** The editor's document: the same for every tour and for everyone. */
export const EDITOR_HTML = dashHtml({ title: W.tour, active: "tours", main: EDITOR_MAIN, script: EDITOR_SCRIPT_PATH, style: EDITOR_STYLE_PATH, mainClass: "ed-page" });

/**
 * The editor's policy: the dashboard's own sources, each narrowed to the paths this page uses when
 * the app's origin is known from the configuration (the app address, or SITE_HOST in one-address
 * mode; never from a request, whose Host a client chooses): pictures only from the tour routes
 * (the draft pictures, GET /api/v1/tours/{id}/steps/{step_id}/image, and the tour's logo, each
 * checked on every request) and the brand's own marks, scripts only the theme script (src/dash/theme.ts),
 * the shared script, this page's and billing's, its two stylesheets, the brand's fonts, and requests only to the API.
 * Otherwise 'self', as every dashboard page has it. Never unsafe-inline or unsafe-eval, no other
 * origin, no frame, no form, no base.
 */
export function editorCsp(config: { hosts?: Hosts | null; siteHost?: string | null }): string {
  const hosts = config.hosts ?? null;
  const site = hosts !== null ? hosts.app : typeof config.siteHost === "string" ? normaliseHost(config.siteHost) : null;
  if (site === null) {
    return "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  }
  const o = originOf(site);
  const img = [`${o}/api/v1/tours/`, `${o}/dash/mark.svg`, `${o}/dash/wordmark-dark.png`, `${o}/dash/wordmark-light.png`, `${o}/favicon.svg`, `${o}/favicon.ico`].join(" ");
  const style = [`${o}/dash/dash.css`, `${o}${EDITOR_STYLE_PATH}`].join(" ");
  const script = [`${o}${THEME_SCRIPT_PATH}`, `${o}/dash/dash.js`, `${o}${EDITOR_SCRIPT_PATH}`, `${o}/dash/billing.js`].join(" ");
  return `default-src 'none'; img-src ${img}; style-src ${style}; font-src ${o}/fonts/; script-src ${script}; connect-src ${o}/api/v1/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}
