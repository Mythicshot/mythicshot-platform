// Where the always-on button goes on a step. Pure geometry, so it is tested without a
// browser (test/player-layout.test.ts).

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

/** Room kept between the trial stamp and what it must never cover. */
export const STAMP_GAP = 4;

/**
 * The bottom corner for the trial stamp (src/stamp.ts), whose box in the bottom right corner of
 * a picture `W` pixels wide is `right`: "right" when that box is clear of every box in
 * `keepClear` (the hotspot's click target, the always-on button) by STAMP_GAP, else "left" when
 * the same box mirrored into the bottom left corner is, else null: the stamp is not shown.
 */
export function stampSide(W: number, right: Rect, keepClear: (Rect | null)[]): "right" | "left" | null {
  const clear = (b: Rect) => keepClear.every((a) => !hits(a, b, STAMP_GAP));
  if (clear(right)) return "right";
  return clear({ x0: W - right.x1, y0: right.y0, x1: W - right.x0, y1: right.y1 }) ? "left" : null;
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
