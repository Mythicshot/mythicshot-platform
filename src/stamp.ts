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

/** Where the stamp leads: the product's site, in a new tab. */
export const STAMP_SITE = "https://mythicshot.com/";
/** The stamp's name for a screen reader (the mark and the picture of the name are hidden from it). */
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

/** The class names of the stamp's parts, the same on both kinds of page. */
export const STAMP_CLASS = { layer: "ms-trial", link: "ms-stamp", mark: "ms-mark", word: "ms-word", flip: "ms-flip", off: "ms-off" } as const;

/** The stamp's markup for a server-written page: fixed text, nothing of any item in it. */
export function stampHtml(): string {
  const shapes = STAMP_MARK.map((s) => `<${s.tag} ${Object.entries(s.attrs).map(([k, v]) => `${k}="${v}"`).join(" ")}/>`).join("");
  const mark = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 100 100" class="${STAMP_CLASS.mark}" width="16" height="16" aria-hidden="true" focusable="false">${shapes}</svg>`;
  const word = `<img class="${STAMP_CLASS.word}" src="${STAMP_WORDMARK_PATH}" alt="" width="${STAMP_WORD.width}" height="${STAMP_WORD.height}">`;
  return `<div class="${STAMP_CLASS.layer}"><a class="${STAMP_CLASS.link}" href="${STAMP_SITE}" target="_blank" rel="noopener noreferrer" aria-label="${STAMP_LABEL}">${mark}${word}</a></div>`;
}

/**
 * The stamp's rules, the same on both kinds of page: in the player's stylesheet (after
 * src/player/player.css, scripts/player-bundle.ts) and in the shared pages' /s/stamp.css
 * (src/media-page.ts). A layer over the picture, sized by the picture (container units): the chip
 * grows a little with the picture, is never wider than a quarter of it, and on a picture narrower
 * than STAMP_NARROW_PX shows the mark alone. `ms-flip` puts it in the bottom left corner (the
 * player, when the hotspot or the always-on button is in the bottom right one), `ms-off` hides it
 * (when neither bottom corner is clear). Two classes on the link, so the player's own
 * ".dp a { font: inherit; color: inherit }" and the shared pages' ".stage img" never win.
 */
export const STAMP_CSS = `/* The trial stamp (src/stamp.ts): a layer over the picture, sized by the picture. */
.${STAMP_CLASS.layer} { position: absolute; inset: 0; z-index: 5; pointer-events: none; container: ms-pic / size; }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link} { --ms-h: clamp(16px, calc(14px + 0.78cqw), 24px); --ms-in: calc(var(--ms-h) * 0.42); position: absolute; right: var(--ms-in); bottom: var(--ms-in); box-sizing: border-box; display: flex; align-items: center; gap: calc(var(--ms-h) * 0.22); height: var(--ms-h); max-width: 25cqw; overflow: hidden; padding: 0 calc(var(--ms-h) * 0.36) 0 calc(var(--ms-h) * 0.2); border-radius: var(--radius-md); background: rgba(22, 18, 28, 0.72); box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.14); line-height: 1; text-decoration: none; pointer-events: auto; }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}:hover { background: rgba(22, 18, 28, 0.86); }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}:focus-visible { outline: 2px solid var(--focus); outline-offset: 2px; }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.flip} { right: auto; left: var(--ms-in); }
.${STAMP_CLASS.layer} .${STAMP_CLASS.link}.${STAMP_CLASS.off} { display: none; }
.${STAMP_CLASS.link} .${STAMP_CLASS.mark} { display: block; flex: none; width: calc(var(--ms-h) * 0.7); height: calc(var(--ms-h) * 0.7); }
.${STAMP_CLASS.link} .${STAMP_CLASS.word} { display: block; flex: none; width: auto; height: calc(var(--ms-h) * 0.62); max-width: none; max-height: none; }
@container ms-pic (max-width: ${STAMP_NARROW_PX}px) { .${STAMP_CLASS.link} .${STAMP_CLASS.word} { display: none; } }
`;
