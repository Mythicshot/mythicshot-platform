// Where the always-on button goes on a step, and where a stamp goes around it. Pure geometry, so
// it is tested without a browser (test/player-layout.test.ts).
import { OWN_STAMP, OWN_STAMP_RECT, type StampCorner, type StampShape } from "../stamp.ts";

/** A box in the picture's displayed pixels: left, top, right, bottom. */
export type Rect = { x0: number; y0: number; x1: number; y1: number };
export type Corner = { left: boolean; bottom: boolean };

/** Room kept between the button and the card, so the card's pointer and shadow stay clear too. */
export const CTA_CARD_GAP = 8;
/** Half the side of the square kept clear around the click hotspot (the ring is 30 px, its pulse a little more). */
export const HOTSPOT_HALF = 22;

const CORNERS: Corner[] = [
  { left: false, bottom: false },
  { left: true, bottom: false },
  { left: false, bottom: true },
  { left: true, bottom: true },
];

const hits = (a: Rect | null, b: Rect, gap = 0) => a !== null && b.x0 < a.x1 + gap && b.x1 > a.x0 - gap && b.y0 < a.y1 + gap && b.y1 > a.y0 - gap;

/** The button's box in a W x H picture at `corner`, `inset` pixels from the edges. */
export function ctaBox(W: number, H: number, w: number, h: number, inset: number, corner: Corner): Rect {
  const x0 = corner.left ? inset : W - inset - w;
  const y0 = corner.bottom ? H - inset - h : inset;
  return { x0, y0, x1: x0 + w, y1: y0 + h };
}

/** Room kept between a stamp and what it must never cover. */
export const STAMP_GAP = 4;

const isLeft = (c: StampCorner) => c === "tl" || c === "bl";
const isTop = (c: StampCorner) => c === "tl" || c === "tr";
const ACROSS: Readonly<Record<StampCorner, StampCorner>> = { tl: "tr", tr: "tl", bl: "br", br: "bl" };
const OPPOSITE: Readonly<Record<StampCorner, StampCorner>> = { tl: "bl", tr: "br", bl: "tl", br: "tr" };

/**
 * The corners a stamp at home in `home` tries, in order: its home; the other end of the same
 * edge (top left to top right, bottom right to bottom left, and so on); then the opposite edge,
 * the corner on its own side first, then the last one.
 */
export function stampOrder(home: StampCorner): StampCorner[] {
  return [home, ACROSS[home], OPPOSITE[home], ACROSS[OPPOSITE[home]]];
}

/** A stamp's box `b`, standing in corner `from` of a W x H picture, moved to corner `to` at the same distance from its edges. */
export function stampBoxAt(W: number, H: number, b: Rect, from: StampCorner, to: StampCorner): Rect {
  const x = isLeft(from) === isLeft(to) ? { x0: b.x0, x1: b.x1 } : { x0: W - b.x1, x1: W - b.x0 };
  const y = isTop(from) === isTop(to) ? { y0: b.y0, y1: b.y1 } : { y0: H - b.y1, y1: H - b.y0 };
  return { x0: x.x0, y0: y.y0, x1: x.x1, y1: y.y1 };
}

/**
 * The corner for a stamp (src/stamp.ts: the trial stamp at home bottom right, the own stamp in the
 * corner the workspace chose) whose box in its home corner of a W x H picture is `box`: the first
 * corner of stampOrder(home) where the box is clear of every box in `keepClear` (the hotspot's
 * ring, the highlighted area, the always-on button) by STAMP_GAP, else null: no corner is free,
 * and the stamp is not shown for that step.
 */
export function stampCorner(W: number, H: number, box: Rect, home: StampCorner, keepClear: (Rect | null)[]): StampCorner | null {
  const clear = (b: Rect) => keepClear.every((a) => !hits(a, b, STAMP_GAP));
  return stampOrder(home).find((c) => clear(stampBoxAt(W, H, box, home, c))) ?? null;
}

/**
 * The embedded look (src/player/main.ts, `html.dp-embed` in src/player/player.css): the heights
 * of the page's chrome, the one place they are written. The slim header, the body's padding
 * above and below the picture, the footer row and the credit line, each a fixed height with its
 * border and padding inside it (box-sizing: border-box). EMBED_CHROME_CSS writes them into the
 * player's stylesheet as custom properties (scripts/player-bundle.ts), and the stylesheet's
 * rules use only those properties, so the picture's room there and here cannot drift apart;
 * test/player-layout.test.ts holds the rules to the properties.
 */
export const EMBED_CHROME = { head: 40, pad: 8, foot: 34, credit: 26 } as const;

/** Which of the optional rows the embedded page shows: the footer row (html.dp-nofoot when not) and the credit line (html.dp-nocredit when not). */
export type EmbedRows = { foot: boolean; credit: boolean };
const ALL_ROWS: EmbedRows = { foot: true, credit: true };

/** The chrome's height together, for the rows shown: the room the picture is not given. */
export function embedChromePx(rows: EmbedRows = ALL_ROWS): number {
  return EMBED_CHROME.head + 2 * EMBED_CHROME.pad + (rows.foot ? EMBED_CHROME.foot : 0) + (rows.credit ? EMBED_CHROME.credit : 0);
}
/** With every row shown: what the Embed box's shape reserves (src/embed.ts). */
export const EMBED_CHROME_PX = embedChromePx();

/** The custom properties the embedded rules of src/player/player.css use, written from EMBED_CHROME. */
export const EMBED_CHROME_CSS = `/* The embedded look's heights (src/player/layout.ts, EMBED_CHROME): the one place they are set. */
html.dp-embed { --dp-head-h: ${EMBED_CHROME.head}px; --dp-pad: ${EMBED_CHROME.pad}px; --dp-foot-h: ${EMBED_CHROME.foot}px; --dp-credit-h: ${EMBED_CHROME.credit}px; --dp-chrome: calc(var(--dp-head-h) + 2 * var(--dp-pad) + var(--dp-foot-h) + var(--dp-credit-h)); }
html.dp-embed.dp-nofoot { --dp-foot-h: 0px; }
html.dp-embed.dp-nocredit { --dp-credit-h: 0px; }
`;

/**
 * The picture's displayed size inside a `frameW` x `frameH` frame in the embedded look: the
 * picture's own size at most, else scaled down, shape kept, to the frame's width less the body's
 * padding and to its height less the chrome of the rows shown (the stylesheet's max-width and max-height).
 */
export function embeddedPicture(frameW: number, frameH: number, picW: number, picH: number, rows: EmbedRows = ALL_ROWS): { w: number; h: number } {
  const k = Math.min(1, Math.max(0, frameW - 2 * EMBED_CHROME.pad) / picW, Math.max(0, frameH - embedChromePx(rows)) / picH);
  return { w: picW * k, h: picH * k };
}

/**
 * The trial stamp's box in the bottom right corner of a `W` x `H` picture, as STAMP_CSS
 * (src/stamp.ts) draws it: a chip `clamp(16px, 14px + 0.78cqw, 24px)` tall, inset 0.42 of that,
 * the mark alone on a picture at most `narrowPx` wide, else the mark and the 102 x 16 wordmark,
 * never wider than a quarter of the picture. Pure geometry, for the tests at small sizes.
 */
export function stampBox(W: number, H: number, narrowPx: number): Rect {
  const h = Math.min(24, Math.max(16, 14 + 0.0078 * W));
  const inset = h * 0.42;
  const mark = h * 0.2 + h * 0.7 + h * 0.36;
  const w = Math.min(W / 4, W <= narrowPx ? mark : mark + h * 0.22 + (102 / 16) * h * 0.62);
  return { x0: W - inset - w, y0: H - inset - h, x1: W - inset, y1: H - inset };
}

/**
 * The own stamp's box in corner `corner` of a `W` x `H` picture, as STAMP_CSS (src/stamp.ts) draws
 * it for a `logo` of that size in pixels: the logo at most `clamp(12px, 8px + 2cqw, 28px)` tall
 * and a third of the picture wide less OWN_STAMP.paddingPx, never larger than itself, shape kept;
 * the chip's padding 0.22 and 0.3 of the trial chip's height, inset 0.42 of it. Null on a picture
 * under OWN_STAMP.minPicturePx wide: the stamp is left out. A rectangle (`shape`) has the logo's
 * room of before 0.1.92, a third of the picture less OWN_STAMP_RECT.paddingPx. Pure geometry, for
 * the tests.
 */
export function ownStampBox(W: number, H: number, logo: { width: number; height: number }, corner: StampCorner, shape: StampShape = "pill"): Rect | null {
  if (W < OWN_STAMP.minPicturePx) return null;
  const chip = Math.min(24, Math.max(16, 14 + 0.0078 * W));
  const tall = Math.min(OWN_STAMP.logoMaxPx, Math.max(OWN_STAMP.logoMinPx, 8 + 0.02 * W));
  const wide = W / OWN_STAMP.widthShare - (shape === "rectangle" ? OWN_STAMP_RECT.paddingPx : OWN_STAMP.paddingPx);
  const k = Math.min(1, tall / logo.height, wide / logo.width);
  const w = logo.width * k + chip * 0.6;
  const h = logo.height * k + chip * 0.44;
  const inset = chip * 0.42;
  return stampBoxAt(W, H, { x0: W - inset - w, y0: H - inset - h, x1: W - inset, y1: H - inset }, "br", corner);
}

/** The square kept clear around a hotspot at (x, y) in displayed pixels, `zoom` its scale. */
export function hotspotBox(x: number, y: number, zoom = 1): Rect {
  const half = Math.max(HOTSPOT_HALF, 15 * zoom + 7);
  return { x0: x - half, y0: y - half, x1: x + half, y1: y + half };
}

/**
 * The corner for a `w` x `h` button in a W x H picture: top right as before, then top
 * left, bottom right and bottom left. It never overlaps the card (with CTA_CARD_GAP to
 * spare). Among the corners clear of the card it takes the first that is also clear of
 * every box in `avoid` (the hotspot, then the spotlight); failing that, the first clear of
 * as many of them as possible, in that order of importance. Null when every corner would
 * touch the card: the caller then docks the card under the picture, where it cannot meet
 * the button.
 */
export function ctaCorner(W: number, H: number, w: number, h: number, inset: number, card: Rect | null, avoid: (Rect | null)[]): Corner | null {
  const clear = CORNERS.filter((c) => !hits(card, ctaBox(W, H, w, h, inset, c), CTA_CARD_GAP));
  if (clear.length === 0) return null;
  for (let n = avoid.length; n > 0; n--) {
    const found = clear.find((c) => avoid.slice(0, n).every((a) => !hits(a, ctaBox(W, H, w, h, inset, c))));
    if (found) return found;
  }
  return clear[0];
}
