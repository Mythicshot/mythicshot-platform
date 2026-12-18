// The image editor page (Plan 18c, card I1): /images/<item id>/edit on the app address, reached from
// the Images page's Edit, as in the mockup the owner approved on 2026-12-02: the desktop editor's frame
// (a top toolbar, the tool rail with all seventeen tools in their places and keys, the canvas, the
// Properties panel and the status bar) under a slim web bar ("← Images", the image's name, Save).
// This slice: Select, Rectangle, Arrow, Text, Step and Obfuscate, with colour, fill, width, text
// size and shadow, undo and redo, and Save, which flattens the picture in the browser and replaces
// the image's file so its link stays the same (or saves it as a new image). Plan 21 adds the group
// "Touch up" last in the rail: Erase and Replace text, with their controls in the toolbar and the
// Properties panel, and the save dialog's touch-up lines, as the mockup approved on 3 December 2026.
//
// Like the clip editor (src/dash/clip.ts) it is a dashboard page (src/dash/shell.ts) whose document
// is fixed text, the same for every item id of the right shape and for everyone on a site, made with
// no database or storage call: the script (src/image/main.ts) reads the id from the address and asks
// the API, which answers another workspace's item exactly as one that does not exist. The only site
// settings in it are the size limits of an image (and of a restricted one). Unlike the clip editor's,
// its script, stylesheet and font are not in the Worker's script at all: they are static files named
// by their content (scripts/image-editor-bundle.ts, src/image/assets.ts), read through the app.
//
// Every word of the document is in IMAGE_WORDS or the script's words (src/image/words.ts), each
// marked with where it comes from: the mockup, an existing page, or new (for the owner's yes).
import { SUBSCRIBE_PATH } from "../billing-rules.ts";
import { REPLACE_TEXT_OFFERED, railFor, type ToolId } from "../draw/tools.ts";
import { normaliseHost, originOf, type Hosts } from "../hosts.ts";
import { ANNOTATION_FONT_PATH, IMAGE_SCRIPT_PATH, IMAGE_STYLE_PATH } from "../image/assets.ts";
import { icon } from "../image/icons.ts";
import { QUALITY } from "../image/format.ts";
import { TEXT, TOOL_HINT, TOOL_LABEL } from "../image/words.ts";
import { escapeHtml } from "../signin/invite.ts";
import { dashHtml } from "./shell.ts";
import { THEME_SCRIPT_PATH } from "./theme.ts";

/** The page's path pattern: one item, by the API's own id shape. */
export const IMAGE_EDITOR_PATH = /^\/images\/(med_[0-9a-f]{24})\/edit$/;
export { ANNOTATION_FONT_PATH, IMAGE_SCRIPT_PATH, IMAGE_STYLE_PATH };

/** The words of the page's document. `mockup`: verbatim from the approved mockup (most of them the desktop's); the rest as marked. */
export const IMAGE_WORDS = {
  // mockup
  narrow: "The image editor needs a wider window. Make this window at least 1000 pixels wide to edit the image.",
  back: "← Images",
  save: "Save",
  toolbar: "Editor toolbar",
  saveTip: "Save  (Ctrl+S)",
  saveAs: "Save as…",
  copy: "Copy the selected annotation, or the image  (Ctrl+C)",
  sendTo: "Send to…",
  folder: "Open captures folder",
  undo: "Undo  (Ctrl+Z)",
  redo: "Redo  (Ctrl+Y)",
  effectsTip: "Effects (flatten annotations into the image)",
  colour: "Line and text colour",
  fillTip: "Fill rectangles, ellipses, text boxes and bubbles",
  fill: "Fill",
  fillColour: "Fill colour",
  widthTip: "Line width (drag or type)",
  sizeTip: "Text and step label size",
  shadow: "Shadow",
  hideAs: "Hide as",
  pixelate: "Pixelate",
  blur: "Blur",
  editText: "Edit text",
  front: "Bring to front",
  deleteTip: "Delete selected  (Delete)",
  properties: "Properties",
  tools: "Tools",
  picture: "The image being edited",
  text: "Text",
  typeHint: "Type, then Enter",
  textKeys: "Enter done · Shift+Enter new line · Esc cancel",
  done: "Done",
  // The desktop's own words for a crop frame's two buttons (editor_ui.rs), new to the web.
  cropApply: "Apply crop (Enter)",
  cropCancel: "Cancel (Esc)",
  closeProperties: "Close Properties",
  thisShape: "This shape",
  width: "Line width",
  size: "Text size",
  pictureHeading: "Picture",
  resize: "Resize",
  effects: "Effects",
  inThisEditor: "In this editor",
  zoom: "Zoom",
  fitTip: "Fit to window (Ctrl + mouse wheel zooms)",
  actual: "Actual size (100%)",
  dialogTitle: "Save this image?",
  dialogText: "Your browser makes the new picture and replaces the image. The link stays the same.",
  dialogCaution: TEXT.cautionHid,
  saveNew: "Save as a new image",
  // NEW, after review: beside the caution when something is hidden, for the other choice.
  dialogNew: "Save as a new image leaves the original as it is, at its link.",
  // Approved on 3 December (card I3): "Cancel" replaces "Keep editing"; the desktop's own word.
  cancel: "Cancel",
  replace: "Replace this image",
  // The desktop's Preferences › Output row, in the save dialog (mockup 2, approved on 3 December).
  format: "Format",
  png: "PNG",
  jpeg: "JPEG",
  quality: "quality",
  // Approved on 3 December (card I3): the dialog's download button and its line.
  download: "Download image",
  dialogDownload: "Download image saves a copy on this computer. The image on the site stays as it is.",
  // The Settings page's lock line (src/dash/settings.ts).
  plans: "See the plans",
  // The dashboard's tab of the page this one is reached from (src/dash/shell.ts), as the document's title.
  images: "Images",
  // NEW, for the owner's yes: the lock line of a workspace without a paid plan, as the tour and clip editors'.
  locked: "Editing images in the browser comes with a paid plan.",
  // Approved wording (Alex, mockup of 3 Dec 2026): the touch-up tools' controls (new-wording.md).
  fillAs: "Fill the gap by",
  fillAsTip: "Fill the gap by: following lines and edges that cross it, or a smooth blend only",
  followLines: "Follow lines",
  smoothOnly: "Smooth only",
  typeface: "Typeface",
  typefaceTip: "Typeface. The old one cannot be known for sure: pick the closest.",
  faceInterface: "Interface",
  faceSerif: "Serif",
  faceMono: "Monospace",
  bold: "Bold",
  boldMark: "B",
  keep: "Keep in place",
  keepTip: "Which side of the old text the new text keeps",
  keepLeft: "Keep left edge",
  keepCentre: "Keep centre",
  keepRight: "Keep right edge",
  // Approved wording (Alex, mockup of 3 Dec 2026): the save dialog's note under the caution (decision 6).
  dialogTouched: "The saved file notes that it was touched up.",
} as const;

const w = (s: string) => escapeHtml(s);
const W = IMAGE_WORDS;
const ZOOMS = [25, 50, 75, 100, 150, 200, 400] as const;

/** A toolbar button with an icon: `act` names what it does, a dimmed one says it comes later. */
function ib(iconName: string, label: string, opts: { act?: string; id?: string; later?: boolean; cls?: string; pressed?: boolean; keys?: string } = {}): string {
  const cls = ["ie-ib", opts.later === true ? "ie-later" : "", opts.cls ?? ""].filter((c) => c !== "").join(" ");
  const attrs = [
    `type="button"`,
    `class="${cls}"`,
    opts.id !== undefined ? `id="${opts.id}"` : "",
    opts.act !== undefined ? `data-act="${opts.act}"` : "",
    `aria-label="${w(label)}"`,
    `title="${w(opts.later === true ? TEXT.later : label)}"`,
    opts.later === true ? `aria-disabled="true" tabindex="-1"` : "",
    opts.pressed !== undefined ? `aria-pressed="${opts.pressed}"` : "",
    opts.keys !== undefined ? `aria-keyshortcuts="${opts.keys}"` : "",
  ].filter((a) => a !== "");
  return `<button ${attrs.join(" ")}>${icon(iconName)}</button>`;
}

/** The rail button of a tool: its icon and key letter; a dimmed one says it comes later. */
function railButton(id: ToolId, key: string, live: boolean): string {
  const label = key !== "" ? `${TOOL_LABEL[id]}  (${key})` : TOOL_LABEL[id];
  const tip = live ? `${label}\n${TOOL_HINT[id] ?? TEXT.dragHint}` : TEXT.later;
  const state = live ? `aria-pressed="${id === "select"}"` : `aria-disabled="true" tabindex="-1"`;
  const keyMark = key !== "" ? `<span class="ie-key" aria-hidden="true">${w(key)}</span>` : "";
  return `<button type="button" class="ie-ib ie-tb${live ? "" : " ie-later"}${id === "select" ? " ie-on" : ""}" data-tool="${id}" aria-label="${w(label)}" title="${w(tip)}" ${state}>${icon(id)}${keyMark}</button>`;
}

function rail(replaceText: boolean): string {
  const heading = { draw: TEXT.groupDraw, shapes: TEXT.groupShapes, more: TEXT.groupMore, touch: TEXT.groupTouch } as const;
  return railFor(replaceText).map((g) => {
    let rows = "";
    for (let i = 0; i < g.tools.length; i += 2) rows += `<div class="ie-rrow">${g.tools.slice(i, i + 2).map((t) => railButton(t.id, t.key, t.makes !== null)).join("")}</div>`;
    return (g.group !== null ? `<div class="ie-gh">${w(heading[g.group])}</div>` : "") + rows;
  }).join("");
}

const zoomOptions = () => `<option value="fit">${w(TEXT.fitTo)}</option>${ZOOMS.map((z) => `<option value="${z}">${z}${w(TEXT.percent)}</option>`).join("")}<option value="custom" hidden></option>`;
const swatch = (cls: string, label: string) => `<button type="button" class="ie-sw ${cls}" aria-label="${w(label)}" title="${w(label)}" aria-haspopup="dialog" aria-expanded="false"><span class="ie-sw-c"></span></button>`;
const dragValue = (prop: "width" | "size", min: number, max: number, speed: number, suffix: string, label: string) =>
  `<input class="ie-dv" data-prop="${prop}" data-min="${min}" data-max="${max}" data-speed="${speed}" data-suffix="${w(suffix)}" aria-label="${w(label)}" title="${w(label)}" aria-description="${w(suffix.trim() + TEXT.dragValue)}" readonly>`;
const hideSelect = (cls: string) => `<select class="ie-hide ${cls}" aria-label="${w(W.hideAs)}" title="${w(W.hideAs)}"><option value="pixelate">${w(W.pixelate)}</option><option value="blur">${w(W.blur)}</option></select>`;
const later = (label: string) => `<button type="button" class="ie-btn ie-later" aria-disabled="true" tabindex="-1" title="${w(TEXT.later)}">${w(label)}</button>`;
/** The touch-up tools' choices (Plan 21): the way of filling the gap, the typeface, the edge kept. `tip` only in the toolbar, as the mockup's. */
const options = (pairs: readonly (readonly [string, string])[]) => pairs.map(([v, label]) => `<option value="${v}">${w(label)}</option>`).join("");
const fillAsSelect = (tip: boolean) => `<select class="ie-fillas" aria-label="${w(W.fillAs)}"${tip ? ` title="${w(W.fillAsTip)}"` : ""}>${options([["lines", W.followLines], ["smooth", W.smoothOnly]])}</select>`;
const fontSelect = (tip: boolean) => `<select class="ie-font" aria-label="${w(W.typeface)}"${tip ? ` title="${w(W.typefaceTip)}"` : ""}>${options([["interface", W.faceInterface], ["serif", W.faceSerif], ["mono", W.faceMono]])}</select>`;
const keepSelect = (tip: boolean) => `<select class="ie-keep" aria-label="${w(W.keep)}"${tip ? ` title="${w(W.keepTip)}"` : ""}>${options([["left", W.keepLeft], ["centre", W.keepCentre], ["right", W.keepRight]])}</select>`;

/** The page's body: fixed text only, and the two size limits of this site. The script fills the image's name and every line through textContent. */
function imageMain(limits: { maxBytes: number; restrictedMaxBytes: number }, replaceText: boolean): string {
  return `  <p class="message ie-message" id="ie-message" role="status" aria-live="polite" hidden></p>
  <p class="hint lock ie-locked" id="ie-locked" hidden><span>${w(W.locked)}</span> <a href="${w(SUBSCRIBE_PATH)}">${w(W.plans)}</a></p>
  <div class="ie-narrow" role="note">${w(W.narrow)}</div>
  <div class="ie" id="ie" data-max-bytes="${limits.maxBytes}" data-restricted-max-bytes="${limits.restrictedMaxBytes}" hidden>
    <header class="ie-webbar">
      <a class="ie-ghost" id="ie-back" href="/images">${w(W.back)}</a>
      <span class="ie-title" id="ie-name"></span>
      <button type="button" class="ie-primary" id="ie-save" data-act="save" aria-keyshortcuts="Control+S">${w(W.save)}</button>
    </header>
    <div class="ie-editor">
      <div class="ie-toolbar" role="toolbar" aria-label="${w(W.toolbar)}">
        <div class="ie-row">
          ${ib("save", W.saveTip, { act: "save", keys: "Control+S" })}${ib("saveas", W.saveAs, { later: true })}${ib("copy", W.copy, { later: true })}${ib("send", W.sendTo, { later: true })}${ib("folder", W.folder, { later: true })}
          <span class="ie-sep"></span>
          ${ib("undo", W.undo, { act: "undo", id: "ie-undo", keys: "Control+Z" })}${ib("redo", W.redo, { act: "redo", id: "ie-redo", keys: "Control+Y" })}
          <span class="ie-sep"></span>
          ${ib("effects", W.effectsTip, { later: true })}
          <span class="ie-sep"></span>
          <span class="ie-pgroup">
            ${swatch("ie-c-stroke", W.colour)}
            <button type="button" class="ie-tog ie-c-fill" aria-pressed="false" aria-label="${w(W.fillTip)}" title="${w(W.fillTip)}">${w(W.fill)}</button>
            ${swatch("ie-c-fillc", W.fillColour)}
            ${dragValue("width", 1, 20, 0.1, TEXT.px, W.widthTip)}
            ${dragValue("size", 10, 96, 0.3, TEXT.pt, W.sizeTip)}
            ${ib("shadow", W.shadow, { cls: "ie-c-shadow", pressed: true })}
            ${hideSelect("ie-hidewrap")}
            <span class="ie-tu ie-fillwrap" hidden><span class="ie-sep"></span>${fillAsSelect(true)}</span>
            ${replaceText ? `<span class="ie-tu ie-textwrap" hidden><span class="ie-sep"></span>${fontSelect(true)}<button type="button" class="ie-tog ie-c-bold" aria-pressed="false" aria-label="${w(W.bold)}" title="${w(W.bold)}">${w(W.boldMark)}</button>${keepSelect(true)}</span>` : ""}
            <span class="ie-sep ie-selonly"></span>
            ${ib("edittext", W.editText, { act: "edittext", id: "ie-edit-text" })}${ib("front", W.front, { act: "front", cls: "ie-selonly" })}${ib("del", W.deleteTip, { act: "delete", cls: "ie-selonly", keys: "Delete" })}
          </span>
        </div>
        <button type="button" class="ie-tog ie-props" id="ie-props" aria-pressed="false" aria-controls="ie-panel">${w(W.properties)}</button>
      </div>
      <div class="ie-main">
        <nav class="ie-rail" id="ie-rail" aria-label="${w(W.tools)}">${rail(replaceText)}</nav>
        <div class="ie-canvas" id="ie-canvas">
          <div class="ie-stage">
            <div class="ie-picwrap" id="ie-picwrap">
              <canvas class="ie-pic" id="ie-pic" role="img" aria-label="${w(W.picture)}" width="1" height="1" tabindex="-1"></canvas>
              <svg class="ie-chrome" id="ie-chrome" aria-hidden="true" focusable="false"></svg>
              <div class="ie-cropbar" id="ie-cropbar" hidden><button type="button" class="ie-btn ie-small" id="ie-crop-apply" aria-keyshortcuts="Enter">${w(W.cropApply)}</button><button type="button" class="ie-btn ie-small" id="ie-crop-cancel" aria-keyshortcuts="Escape">${w(W.cropCancel)}</button></div>
              <div class="ie-textpop" id="ie-textpop" hidden>
                <textarea id="ie-text-in" rows="2" placeholder="${w(W.typeHint)}" aria-label="${w(W.text)}"></textarea>
                <div class="ie-hint"><span id="ie-text-keys">${w(W.textKeys)}</span><button type="button" class="ie-btn ie-small" id="ie-text-done">${w(W.done)}</button></div>
              </div>
            </div>
          </div>
        </div>
        <aside class="ie-panel" id="ie-panel" aria-label="${w(W.properties)}" hidden>
          <div class="ie-phead"><h2>${w(W.properties)}</h2>${ib("close", W.closeProperties, { act: "closePanel", cls: "ie-s22" })}</div>
          <h3>${w(W.thisShape)}</h3>
          <div class="ie-prow"><span class="ie-lbl">${w(W.colour)}</span>${swatch("ie-c-stroke", W.colour)}</div>
          <div class="ie-prow"><label title="${w(W.fillTip)}"><input type="checkbox" class="ie-c-fill"> ${w(W.fill)}</label>${swatch("ie-c-fillc", W.fillColour)}</div>
          <div class="ie-prow"><span class="ie-lbl">${w(W.width)}</span>${dragValue("width", 1, 20, 0.1, TEXT.px, W.widthTip)}</div>
          <div class="ie-prow"><span class="ie-lbl">${w(W.size)}</span>${dragValue("size", 10, 96, 0.3, TEXT.pt, W.sizeTip)}</div>
          <div class="ie-prow"><label><input type="checkbox" class="ie-c-shadow"> ${w(W.shadow)}</label></div>
          <div class="ie-prow ie-hidewrap"><span class="ie-lbl">${w(W.hideAs)}</span>${hideSelect("")}</div>
          <div class="ie-prow ie-fillwrap" hidden><span class="ie-lbl">${w(W.fillAs)}</span>${fillAsSelect(false)}</div>
          ${replaceText ? `<div class="ie-prow ie-textwrap" hidden><span class="ie-lbl">${w(W.typeface)}</span>${fontSelect(false)}</div>
          <div class="ie-prow ie-textwrap" hidden><label><input type="checkbox" class="ie-c-bold"> ${w(W.bold)}</label></div>
          <div class="ie-prow ie-textwrap" hidden><span class="ie-lbl">${w(W.keep)}</span>${keepSelect(false)}</div>` : ""}
          <h3>${w(W.pictureHeading)}</h3>
          <p class="ie-muted" id="ie-panel-size"></p>
          <span class="ie-lbl" title="${w(W.effectsTip)}">${w(W.resize)}</span>
          <div class="ie-wrap">${TEXT.resizes.map(later).join("")}</div>
          <span class="ie-lbl" title="${w(W.effectsTip)}">${w(W.effects)}</span>
          <div class="ie-wrap">${TEXT.effects.map(later).join("")}</div>
          <h3>${w(W.inThisEditor)}</h3>
          <div class="ie-prow"><span class="ie-lbl">${w(W.zoom)}</span><select class="ie-zoom" aria-label="${w(W.zoom)}">${zoomOptions()}</select></div>
        </aside>
      </div>
      <div class="ie-status">
        <span class="ie-mono" id="ie-size"></span>
        <span class="ie-vsep"></span>
        <span class="ie-msg" id="ie-msg" role="status" aria-live="polite"></span>
        <span class="ie-zgroup">
          ${ib("fit", W.fitTip, { act: "fit", id: "ie-fit", cls: "ie-s22" })}${ib("actual", W.actual, { act: "actual", id: "ie-actual", cls: "ie-s22" })}
          <select class="ie-zoom" aria-label="${w(W.zoom)}" title="${w(W.zoom)}">${zoomOptions()}</select>
        </span>
      </div>
    </div>
  </div>
  <div class="ie-scrim" id="ie-dialog" hidden>
    <div class="ie-dialog" role="dialog" aria-modal="true" aria-labelledby="ie-dialog-title" aria-describedby="ie-dialog-text">
      <h2 id="ie-dialog-title">${w(W.dialogTitle)}</h2>
      <p id="ie-dialog-text">${w(W.dialogText)}</p>
      <div class="ie-fmt">
        <span class="ie-lbl" id="ie-fmt-label">${w(W.format)}</span>
        <span class="ie-fmt-radios" role="radiogroup" aria-labelledby="ie-fmt-label"><label><input type="radio" name="ie-fmt" value="png"> ${w(W.png)}</label><label><input type="radio" name="ie-fmt" value="jpg"> ${w(W.jpeg)}</label></span>
        <span class="ie-q" id="ie-q"><input type="range" id="ie-quality" min="${QUALITY.min}" max="${QUALITY.max}" step="1" value="${QUALITY.start}" aria-label="${w(W.quality)}"><output id="ie-quality-out" for="ie-quality"></output><span class="ie-lbl" aria-hidden="true">${w(W.quality)}</span></span>
      </div>
      <p class="ie-caution" id="ie-dialog-caution"><span class="ie-cic">${icon("warning")}</span><span id="ie-dialog-caution-text">${w(W.dialogCaution)}</span></p>
      <p class="ie-muted" id="ie-dialog-note" hidden>${w(W.dialogTouched)}</p>
      <p id="ie-dialog-new">${w(W.dialogNew)}</p>
      <p id="ie-dialog-download">${w(W.dialogDownload)}</p>
      <div class="ie-dlgrow">
        <button type="button" class="ie-btn" data-save="new">${w(W.saveNew)}</button>
        <button type="button" class="ie-btn ie-dlbtn" data-save="download"><span class="ie-cic">${icon("download")}</span>${w(W.download)}</button>
        <span class="ie-grow"></span>
        <button type="button" class="ie-btn" data-save="cancel">${w(W.cancel)}</button>
        <button type="button" class="ie-btn ie-primary" data-save="replace">${w(W.replace)}</button>
      </div>
    </div>
  </div>
  <div class="ie-picker" id="ie-picker" role="dialog" aria-label="${w(W.colour)}" hidden>
    <canvas class="ie-sv" id="ie-sv" width="180" height="120" tabindex="0" role="slider" aria-label="${w(TEXT.shade)}" aria-valuemin="0" aria-valuemax="100" aria-valuenow="0"></canvas>
    <label class="ie-plabel"><span>${w(TEXT.hue)}</span><input type="range" id="ie-hue" min="0" max="359" step="1"></label>
    <label class="ie-plabel"><span>${w(TEXT.opacity)}</span><input type="range" id="ie-alpha" min="0" max="100" step="1"></label>
    <label class="ie-plabel"><span>${w(TEXT.code)}</span><input type="text" id="ie-hex" maxlength="9" spellcheck="false" autocomplete="off"></label>
  </div>
  <div class="ie-toast" id="ie-toast" role="status" aria-live="polite"></div>`;
}

/**
 * The image editor's document for a site with these limits: the same for every item and for everyone on it.
 * Replace text's button and controls only when it is offered (REPLACE_TEXT_OFFERED, src/draw/tools.ts).
 */
export function imageEditorHtml(limits: { maxBytes: number; restrictedMaxBytes: number }, opts: { replaceText?: boolean } = {}): string {
  return dashHtml({ title: W.images, active: "images", main: imageMain(limits, opts.replaceText ?? REPLACE_TEXT_OFFERED), script: IMAGE_SCRIPT_PATH, style: IMAGE_STYLE_PATH, mainClass: "ie-page" });
}

/**
 * The image editor's policy: as tight as the clip editor's (clipCsp), with the app's origin from the
 * configuration only (its scripts the theme script, the shared one, its own and billing's), and exactly what the page needs: its script and stylesheet by their hashed
 * addresses, and the annotation font by its own beside the dashboard's fonts. No worker-src, no media,
 * no blob: or data: address (the picture is decoded from the bytes the page read, never given to an
 * element by an address), requests only to the API. The touch-up engine's worker (Plan 21) is the
 * editor's own script started again as a worker from its own address: a worker's address is checked
 * against script-src when there is no worker-src (or child-src), and script-src already names that
 * file, so nothing here was added or widened for it. Never unsafe-inline or unsafe-eval, no other
 * origin, no frame, no form. The save dialog's "Download image" needs nothing more: it clicks a link
 * with the download attribute to an object URL of the page's own bytes, which is no fetch, frame or
 * element load, so no directive here governs it and none was widened for it.
 */
export function imageEditorCsp(config: { hosts?: Hosts | null; siteHost?: string | null }): string {
  const hosts = config.hosts ?? null;
  const site = hosts !== null ? hosts.app : typeof config.siteHost === "string" ? normaliseHost(config.siteHost) : null;
  if (site === null) {
    return "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
  }
  const o = originOf(site);
  const img = [`${o}/dash/mark.svg`, `${o}/dash/wordmark-dark.png`, `${o}/dash/wordmark-light.png`, `${o}/favicon.svg`, `${o}/favicon.ico`].join(" ");
  const style = [`${o}/dash/dash.css`, `${o}${IMAGE_STYLE_PATH}`].join(" ");
  const script = [`${o}${THEME_SCRIPT_PATH}`, `${o}/dash/dash.js`, `${o}${IMAGE_SCRIPT_PATH}`, `${o}/dash/billing.js`].join(" ");
  return `default-src 'none'; img-src ${img}; style-src ${style}; font-src ${o}/fonts/ ${o}${ANNOTATION_FONT_PATH}; script-src ${script}; connect-src ${o}/api/v1/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
}
