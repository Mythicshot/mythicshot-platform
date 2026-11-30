// The trial stamp: the brand's small mark, then its name drawn as the Cinzel wordmark, on a dark
// translucent chip in the bottom right corner of the picture, one link to the product's site that
// opens in a new tab (the approved mockup, "solid chip", bottom right, the wordmark). It is drawn by
// the page over the picture of a tour (the player, src/player/main.ts) or of a shared image or clip
// (src/media-page.ts) of a workspace on its trial (src/credit.ts decides who), and never written
// into any file: the file's own address, Download, previews and link-preview pictures stay clean.
//
// This module imports nothing, so the player's bundle takes only what it uses of it. The mark is
// written here as shapes (STAMP_MARK) so the player can build it with its own svgEl, and the shared
// pages as markup (stampHtml); test/credit.test.ts holds both to the brand's small mark,
// MARK_SMALL_SVG in src/brand-assets.ts. Only presentation attributes, never a style attribute, so
// the pages' style-src 'self' policy has nothing to refuse.
//
// The own stamp (Plan 16, src/workspace-brand.ts decides who): the same dark chip, holding the
// workspace's logo instead of the mark and the name, in the corner the workspace chose, leading to
// the brand's own address when one is set. Its markup for a server-written page is ownStampHtml,
// its rules are in STAMP_CSS beside the trial stamp's, and the player builds it as it builds the
// trial stamp. A page draws at most one stamp: the trial stamp where it applies, which a trial
// always has and an own stamp never does (pageStamp).

/**
 * The own stamp's two shapes: a chip with fully round ends (`pill`, the default, as every stamp has
 * been drawn since 0.1.92) or with 8px rounded corners (`rectangle`, as it was drawn before). The
 * trial stamp is a pill always and takes no shape.
 */
export const STAMP_SHAPES = ["pill", "rectangle"] as const;
export type StampShape = (typeof STAMP_SHAPES)[number];

/** The four corners a stamp may sit in: top left, top right, bottom left, bottom right. */
export const STAMP_CORNERS = ["tl", "tr", "bl", "br"] as const;
export type StampCorner = (typeof STAMP_CORNERS)[number];

/**
 * Which stamp a page draws: the trial stamp where it applies (`trial`, src/credit.ts), else the
 * workspace's own stamp in its corner (`own`, ownStampOf in src/workspace-brand.ts), else none.
 * The trial wins, so the two can never both show, whatever either value says.
 */
export function pageStamp(trial: boolean, own: StampCorner | null): "trial" | { own: StampCorner } | null {
  if (trial) return "trial";
  return own === null ? null : { own };
}

/** Where the stamp leads: the product's site, in a new tab. */
export const STAMP_SITE = "https://mythicshot.com/";
/** The words a stamp's name ends with when it is a link that opens in a new tab. */
export const STAMP_NEW_TAB = " (opens in a new tab)";
/** The stamp's name for a screen reader (the mark and the picture of the name are hidden from it): the name and STAMP_NEW_TAB. */
export const STAMP_LABEL = "Mythicshot (opens in a new tab)";
/**
 * The wordmark for dark grounds, served on every address (src/brand-routes.ts), so a tour page and
 * a shared item's page load it from their own origin, under their img-src policies.
 */
export const STAMP_WORDMARK_PATH = "/brand/wordmark-dark.png";
/** The wordmark's size in the chip: 16 px tall (its picture is 153 x 24 at 1x, 459 x 72 as stored). */
export const STAMP_WORD = { width: 102, height: 16 } as const;
/** Below this width of the picture (CSS px), the name is dropped and the mark alone shows. */
export const STAMP_NARROW_PX = 375;

/** The small mark's shapes, in its 100 x 100 box: the d20's three purple faces, its gold lens and the dark pupil. */
export const STAMP_MARK: readonly { tag: "polygon" | "circle"; attrs: Readonly<Record<string, string>> }[] = [
  { tag: "polygon", attrs: { points: "53.2,19.14 53.2,8.54 87.5,28.35 87.5,67.96 78.32,62.66", fill: "#6D4AE8" } },
  { tag: "polygon", attrs: { points: "46.8,19.14 21.68,62.66 12.5,67.96 12.5,28.35 46.8,8.54", fill: "#6D4AE8" } },
  { tag: "polygon", attrs: { points: "24.88,68.2 75.12,68.2 84.3,73.5 50,93.3 15.7,73.5", fill: "#6D4AE8" } },
  { tag: "polygon", attrs: { points: "50,26.4 70.44,61.8 29.56,61.8", fill: "#F5B841" } },
  { tag: "circle", attrs: { cx: "50", cy: "50.8", r: "8.2", fill: "#16121C" } },
];

/**
 * The class names of the stamp's parts, the same on both kinds of page. The layer (named for the
 * trial stamp, the first) holds either stamp; `own` marks the chip of the workspace's own stamp
 * and `logo` its picture. A corner class moves the chip from the bottom right corner (no class)
 * to that corner; `off` hides it. `rect` gives the own stamp's chip the rectangle's corners (its
 * shape, never on the trial stamp); without it the chip is a pill.
 */
export const STAMP_CLASS = { layer: "ms-trial", link: "ms-stamp", mark: "ms-mark", word: "ms-word", own: "ms-own", logo: "ms-logo", ready: "ms-ready", off: "ms-off", rect: "ms-rect" } as const;
/** The class of each corner; the bottom right one is where the chip stands without a class. */
export const STAMP_CORNER_CLASS: Readonly<Record<StampCorner, string>> = { tl: "ms-tl", tr: "ms-tr", bl: "ms-bl", br: "ms-br" };

/** The stamp's markup for a server-written page: fixed text, nothing of any item in it. */
export function stampHtml(): string {
  const shapes = STAMP_MARK.map((s) => `<${s.tag} ${Object.entries(s.attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`).join("");
  const mark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" class="${STAMP_CLASS.mark}" width="16" height="16" aria-hidden="true" focusable="false">${shapes}</svg>`;
  const word = `<img class="${STAMP_CLASS.word}" src="${STAMP_WORDMARK_PATH}" alt="" width="${STAMP_WORD.width}" height="${STAMP_WORD.height}">`;
  return `<div class="${STAMP_CLASS.layer}"><a class="${STAMP_CLASS.link}" href="${STAMP_SITE}" target="_blank" rel="noopener noreferrer" aria-label="${STAMP_LABEL}">${mark}${word}</a></div>`;
}

/**
 * The own stamp's size rules: the logo at most 28 px tall and the chip at most a third of the
 * picture's width, smaller on a narrower picture, and left out on a picture under 200 px wide. The logo's room is a third of the
 * picture less paddingPx (more than the chip's padding at any size); a browser without container units keeps 28 px by fallbackLogoPx
 * for the logo and fallbackChipPx for the chip.
 */
export const OWN_STAMP = { logoMaxPx: 28, logoMinPx: 12, widthShare: 3, minPicturePx: 200, paddingPx: 22, fallbackLogoPx: 120, fallbackChipPx: 140 } as const;

/**
 * The rectangle's own size rule: less room at the sides (a corner of 8px cuts nothing of the logo),
 * so the logo's room is a third of the picture less paddingPx, as before 0.1.92. Its other sizes
 * are the pill's (OWN_STAMP).
 */
export const OWN_STAMP_RECT = { paddingPx: 15 } as const;

/** What the own stamp shows: the logo's address on this page's own origin, its size in pixels, its accessible name (brandLabel), the brand's link or null, the corner, and the shape (a pill when absent). */
export type OwnStamp = { src: string; width: number; height: number; label: string; link: string | null; corner: StampCorner; shape?: StampShape };

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

/**
 * The own stamp's markup for a server-written page: the layer, the chip in its corner and, for a
 * rectangle, its shape (classes, never a style), and the logo as a picture of this origin. With a link: one link to the brand's
 * address in a new tab (no opener, no referrer, not followed by search engines), named by the
 * label and the trial stamp's words for a new tab, its picture's own text empty. Without one: the
 * chip alone, no link, the picture named by the label. Every value is escaped.
 */
export function ownStampHtml(s: OwnStamp): string {
  const cls = `${STAMP_CLASS.link} ${STAMP_CLASS.own} ${STAMP_CORNER_CLASS[s.corner]}${s.shape === "rectangle" ? ` ${STAMP_CLASS.rect}` : ""}`;
  const img = (alt: string) => `<img class="${STAMP_CLASS.logo}" src="${esc(s.src)}" alt="${esc(alt)}" width="${s.width}" height="${s.height}">`;
  const chip =
    s.link === null
      ? `<span class="${cls}">${img(s.label)}</span>`
      : `<a class="${cls}" href="${esc(s.link)}" target="_blank" rel="noopener noreferrer nofollow" aria-label="${esc(s.label + STAMP_NEW_TAB)}">${img("")}</a>`;
  return `<div class="${STAMP_CLASS.layer}">${chip}</div>`;
}

/**
 * The stamp's rules, the same on both kinds of page: in the player's stylesheet (after
 * src/player/player.css, scripts/player-bundle.ts) and in the shared pages' /s/stamp.css
 * (src/media-page.ts). A layer over the picture, sized by the picture (container units): the chip
 * grows a little with the picture, is never wider than a quarter of it, and on a picture narrower
 * than STAMP_NARROW_PX shows the mark alone. A corner class puts it in that corner (the own
 * stamp's chosen corner; the player, when the hotspot, the highlighted area or the always-on
 * button is in its own one, src/player/layout.ts stampCorner), `ms-off` hides it (when no corner
 * is clear). Two classes on the link, so the player's own ".dp a { font: inherit; color: inherit }"
 * and the shared pages' ".stage img" never win. The own stamp's chip takes its height from the
 * logo, at most OWN_STAMP.logoMaxPx tall and a third of the picture wide, and is left out on a
 * picture under OWN_STAMP.minPicturePx wide. The rectangle's class, after the pill's rules, gives
 * the own stamp's chip 8px corners and the side padding and the logo's width of before 0.1.92.
 */
export const STAMP_CSS = `/* The trial stamp (src/stamp.ts): a layer over the picture, sized by the picture. The chip is a pill. */
.${STAMP_CLASS.layer} { position: absolute; inset: 0; z-index: 5; pointer-events: none; container: ms-pic / size; }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link} { --ms-h: clamp(16px, calc(14px + 0.78cqw), 24px); --ms-in: calc(var(--ms-h) * 0.42); position: absolute; right: var(--ms-in); bottom: var(--ms-in); box-sizing: border-box; display: flex; align-items: center; gap: calc(var(--ms-h) * 0.22); height: var(--ms-h); max-width: 25cqw; overflow: hidden; padding: 0 calc(var(--ms-h) * 0.42) 0 calc(var(--ms-h) * 0.26); border-radius: var(--radius-pill); background: rgba(22, 18, 28, 0.72); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14); line-height: 1; text-decoration: none; pointer-events: auto; }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}:hover { background: rgba(22, 18, 28, 0.86); }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CORNER_CLASS.tl} { top: var(--ms-in); left: var(--ms-in); right: auto; bottom: auto; }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CORNER_CLASS.tr} { top: var(--ms-in); bottom: auto; }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CORNER_CLASS.bl} { right: auto; left: var(--ms-in); }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.off} { display: none; }
.${STAMP_CLASS.link} .${STAMP_CLASS.mark} { display: block; flex: none; width: calc(var(--ms-h) * 0.7); height: calc(var(--ms-h) * 0.7); }
.${STAMP_CLASS.link} .${STAMP_CLASS.word} { display: block; flex: none; width: auto; height: calc(var(--ms-h) * 0.62); max-width: none; max-height: none; }
@container ms-pic (max-width: ${STAMP_NARROW_PX}px) { .${STAMP_CLASS.link} .${STAMP_CLASS.word} { display: none; } }
/* The own stamp (src/workspace-brand.ts): the same chip around the workspace's logo, with more room at the sides, so the round ends never cut a corner of the logo. Fixed sizes first, which a browser without container units keeps; then the sizes by the picture, written out with no custom property, so a browser that cannot read them drops them whole. Hidden until its logo has loaded (ms-ready). */
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.own} { height: auto; max-width: ${OWN_STAMP.fallbackChipPx}px; max-width: calc(100cqw / ${OWN_STAMP.widthShare}); padding: 4px 9px; padding: calc(var(--ms-h) * 0.22) calc(var(--ms-h) * 0.45); }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.own}:not(.${STAMP_CLASS.ready}) { visibility: hidden; }
.${STAMP_CLASS.link}.${STAMP_CLASS.own} .${STAMP_CLASS.logo} { display: block; flex: none; width: auto; height: auto; max-height: ${OWN_STAMP.logoMaxPx}px; max-width: ${OWN_STAMP.fallbackLogoPx}px; max-height: clamp(${OWN_STAMP.logoMinPx}px, calc(8px + 2cqw), ${OWN_STAMP.logoMaxPx}px); max-width: calc(100cqw / ${OWN_STAMP.widthShare} - ${OWN_STAMP.paddingPx}px); }
@container ms-pic (max-width: ${OWN_STAMP.minPicturePx - 0.02}px) { .${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.own} { display: none; } }
@supports not (container-type: size) { .${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.own} { max-width: ${OWN_STAMP.fallbackChipPx}px; padding: 4px 9px; } .${STAMP_CLASS.link}.${STAMP_CLASS.own} .${STAMP_CLASS.logo} { max-height: ${OWN_STAMP.logoMaxPx}px; max-width: ${OWN_STAMP.fallbackLogoPx}px; } }
/* The own stamp as a rectangle, the shape the workspace chose: 8px corners, and the side padding and the logo's room of before 0.1.92, fixed first and by the picture after, as above. */
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.own}.${STAMP_CLASS.rect} { border-radius: var(--radius-md); padding: 4px 6px; padding: calc(var(--ms-h) * 0.22) calc(var(--ms-h) * 0.3); }
.${STAMP_CLASS.link}.${STAMP_CLASS.own}.${STAMP_CLASS.rect} .${STAMP_CLASS.logo} { max-width: ${OWN_STAMP.fallbackLogoPx}px; max-width: calc(100cqw / ${OWN_STAMP.widthShare} - ${OWN_STAMP_RECT.paddingPx}px); }
@supports not (container-type: size) { .${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.own}.${STAMP_CLASS.rect} { padding: 4px 6px; } .${STAMP_CLASS.link}.${STAMP_CLASS.own}.${STAMP_CLASS.rect} .${STAMP_CLASS.logo} { max-width: ${OWN_STAMP.fallbackLogoPx}px; } }
`;

/**
 * The own stamp's script on an image or clip page (src/media-page.ts, served as /s/stamp.js and
 * linked only by a page with an own stamp; the page's script-src 'self' takes it): it shows the
 * chip once its logo has loaded (ms-ready; the stylesheet hides it until then, so no empty chip),
 * and a logo that cannot be loaded takes its stamp with it, so no broken one is left. Fixed text.
 */
export const OWN_STAMP_JS = `(function () {
  "use strict";
  var logos = document.getElementsByClassName("${STAMP_CLASS.logo}");
  for (var i = logos.length - 1; i >= 0; i--) {
    (function (logo) {
      var chip = logo.parentNode;
      var layer = chip && chip.parentNode;
      if (!chip || !layer || !chip.classList || !chip.classList.contains("${STAMP_CLASS.own}")) return;
      function ready() { chip.classList.add("${STAMP_CLASS.ready}"); }
      function gone() { if (layer.parentNode) layer.parentNode.removeChild(layer); }
      if (logo.complete) {
        if (logo.naturalWidth > 0) ready();
        else gone();
        return;
      }
      logo.addEventListener("load", ready);
      logo.addEventListener("error", gone);
    })(logos[i]);
  }
})();
`;
