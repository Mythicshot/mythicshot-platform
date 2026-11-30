// Embedding a tour in another website (Plan 11): the snippet the Embed box in the Tours
// dashboard offers (src/dash/tours.ts), and the shape it gives the frame.
//
// The snippet is one plain iframe: no script of ours runs on the founder's site. The page in it
// notices it is framed and goes compact (src/player/main.ts); its address is the tour's public
// address, unchanged. The shape is worked out from the tour's first picture plus the compact
// chrome (EMBED_CHROME_PX, src/player/layout.ts) at a reference width, so at that width the
// picture fills the frame; at any other width the player fits the picture into the frame.
// Without a usable picture size the shape is 16/10.
//
// The Embed box also offers a fixed size (embedFixedSnippet): a width the founder types, the
// height following from the same shape. The box keeps that choice only while it is open.
//
// The Tours page's script carries its own copy of these functions (EMBED_JS below is put into
// it), and test/node-dash-tours-embed.test.ts holds the copy to these.
//
// Embedding is off unless the site switches it on with the setting EMBEDDING=on
// (embeddingSetting below; config.embedding, src/ports.ts). Off, a public tour's page and its
// not-found page may be framed only by the site's own dashboard (tourFrameAncestors,
// src/page.ts), and the Tours page has no Embed box (src/dash/tours.ts). On, both are as Plan 11
// built them, byte for byte.
import { EMBED_CHROME_PX } from "./player/layout.ts";

/** The site setting that switches embedding on. */
export const EMBEDDING_SETTING = "EMBEDDING";

/** The one line for an EMBEDDING that is neither `on` nor `off`. It names the setting and never repeats the value. */
export const EMBEDDING_UNUSABLE = "embedding: off, because EMBEDDING is neither on nor off. The site runs; no tour can be shown inside another website.";

/**
 * EMBEDDING: only the exact text `on` switches embedding on. Unset, empty and `off` are off and
 * say nothing; anything else (`On`, `yes`, ` on`, a value that is not text) is off too, never on,
 * with EMBEDDING_UNUSABLE as the line to write. It never stops the start: off is the safe side.
 */
export function embeddingSetting(raw: unknown): { on: boolean; problem: string | null } {
  if (raw === "on") return { on: true, problem: null };
  if (raw === undefined || raw === null || raw === "" || raw === "off") return { on: false, problem: null };
  return { on: false, problem: EMBEDDING_UNUSABLE };
}

/** The width the shape is worked out at: the approved mockup's wide size. */
export const EMBED_REFERENCE_WIDTH = 880;
/** The shape when the tour's picture size is not known. */
export const EMBED_FALLBACK = { w: 16, h: 10 } as const;
/** The padding beside the picture in the embedded look, left and right together. */
const SIDE_PAD = 16;

const gcd = (a: number, b: number): number => (b === 0 ? a : gcd(b, a % b));
const whole = (n: unknown): n is number => typeof n === "number" && Number.isInteger(n) && n > 0 && n <= 100_000;

/** The frame's shape, w/h in lowest terms, for a tour whose first picture is `picture` (or null). */
export function embedShape(picture: { width: unknown; height: unknown } | null): { w: number; h: number } {
  if (picture === null || !whole(picture.width) || !whole(picture.height)) return { ...EMBED_FALLBACK };
  const w = EMBED_REFERENCE_WIDTH;
  const h = Math.round(((w - SIDE_PAD) * picture.height) / picture.width) + EMBED_CHROME_PX;
  const d = gcd(w, h);
  return { w: w / d, h: h / d };
}

const ATTR: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
/** Text for a double-quoted HTML attribute value. */
const attr = (s: string) => s.replace(/[&<>"']/g, (c) => ATTR[c]);

/** The frame's height in pixels at the reference width, for a website that drops the style. */
export const embedHeight = (shape: { w: number; h: number }): number => Math.round((EMBED_REFERENCE_WIDTH * shape.h) / shape.w);

/**
 * The one line the founder pastes: the tour's public address, its title, the shape. The style
 * sizes the frame by the shape at any width. Many editors drop a style from pasted code, and a
 * frame with no size is drawn 300 by 150: the plain width and height attributes are what is left
 * then, the full width and the height the shape has at the reference width. With the style kept,
 * its "height:auto" lets the shape decide and the height attribute does nothing.
 */
export function embedSnippet(src: string, title: string, shape: { w: number; h: number }): string {
  return `<iframe src="${attr(src)}" title="${attr(title)}" width="100%" height="${embedHeight(shape)}" style="width:100%;height:auto;aspect-ratio:${shape.w}/${shape.h};border:0" loading="lazy" allowfullscreen></iframe>`;
}

/** The narrowest and the widest fixed size the Embed box takes, in pixels. */
export const EMBED_WIDTH_MIN = 240;
export const EMBED_WIDTH_MAX = 2400;

/** A typed width: a whole number from EMBED_WIDTH_MIN to EMBED_WIDTH_MAX in plain digits, spaces around it allowed; anything else is null. */
export function embedWidthOf(raw: unknown): number | null {
  if (typeof raw !== "string") return null;
  const t = raw.trim();
  if (!/^[0-9]{1,5}$/.test(t)) return null;
  const n = Number(t);
  return n >= EMBED_WIDTH_MIN && n <= EMBED_WIDTH_MAX ? n : null;
}

/** The height a fixed `width` gives the frame in the tour's shape. */
export const embedFixedHeight = (shape: { w: number; h: number }, width: number): number => Math.round((width * shape.h) / shape.w);

/**
 * The line for a fixed size: the frame is `width` wide where there is room and never wider than
 * its container (max-width) where the style is kept, its height following from the shape; where
 * a website drops the style, the width and height attributes keep it exactly that size. A width
 * embedWidthOf would refuse is a RangeError: the box never passes one.
 */
export function embedFixedSnippet(src: string, title: string, shape: { w: number; h: number }, width: number): string {
  if (!Number.isInteger(width) || width < EMBED_WIDTH_MIN || width > EMBED_WIDTH_MAX) throw new RangeError("embedFixedSnippet: width");
  return `<iframe src="${attr(src)}" title="${attr(title)}" width="${width}" height="${embedFixedHeight(shape, width)}" style="width:${width}px;max-width:100%;height:auto;aspect-ratio:${shape.w}/${shape.h};border:0" loading="lazy" allowfullscreen></iframe>`;
}

/** The same functions for the Tours page's script (plain ES5, no module). */
export const EMBED_JS = `  // ---- The Embed box's snippet (src/embed.ts) ----
  var EMBED_WIDTH = ${EMBED_REFERENCE_WIDTH};
  var EMBED_CHROME = ${EMBED_CHROME_PX};
  var EMBED_SIDE = ${SIDE_PAD};
  var EMBED_FALLBACK = { w: ${EMBED_FALLBACK.w}, h: ${EMBED_FALLBACK.h} };

  function embedWhole(n) {
    return typeof n === "number" && isFinite(n) && Math.floor(n) === n && n > 0 && n <= 100000;
  }

  function embedGcd(a, b) {
    return b === 0 ? a : embedGcd(b, a % b);
  }

  function embedShape(p) {
    if (p === null || typeof p !== "object" || !embedWhole(p.width) || !embedWhole(p.height)) return { w: EMBED_FALLBACK.w, h: EMBED_FALLBACK.h };
    var w = EMBED_WIDTH;
    var h = Math.round(((w - EMBED_SIDE) * p.height) / p.width) + EMBED_CHROME;
    var d = embedGcd(w, h);
    return { w: w / d, h: h / d };
  }

  function embedAttr(s) {
    return String(s).replace(/[&<>"']/g, function (c) {
      return c === "&" ? "&amp;" : c === "<" ? "&lt;" : c === ">" ? "&gt;" : c === '"' ? "&quot;" : "&#39;";
    });
  }

  function embedSnippet(src, title, shape) {
    return "<iframe src=\\"" + embedAttr(src) + "\\" title=\\"" + embedAttr(title) + "\\" width=\\"100%\\" height=\\"" + Math.round((EMBED_WIDTH * shape.h) / shape.w) + "\\" style=\\"width:100%;height:auto;aspect-ratio:" + shape.w + "/" + shape.h + ";border:0\\" loading=\\"lazy\\" allowfullscreen></iframe>";
  }

  var EMBED_WIDTH_MIN = ${EMBED_WIDTH_MIN};
  var EMBED_WIDTH_MAX = ${EMBED_WIDTH_MAX};

  function embedWidthOf(raw) {
    if (typeof raw !== "string") return null;
    var t = raw.trim();
    if (!/^[0-9]{1,5}$/.test(t)) return null;
    var n = Number(t);
    return n >= EMBED_WIDTH_MIN && n <= EMBED_WIDTH_MAX ? n : null;
  }

  function embedFixedHeight(shape, width) {
    return Math.round((width * shape.h) / shape.w);
  }

  function embedFixedSnippet(src, title, shape, width) {
    if (typeof width !== "number" || Math.floor(width) !== width || width < EMBED_WIDTH_MIN || width > EMBED_WIDTH_MAX) throw new RangeError("width");
    return "<iframe src=\\"" + embedAttr(src) + "\\" title=\\"" + embedAttr(title) + "\\" width=\\"" + width + "\\" height=\\"" + embedFixedHeight(shape, width) + "\\" style=\\"width:" + width + "px;max-width:100%;height:auto;aspect-ratio:" + shape.w + "/" + shape.h + ";border:0\\" loading=\\"lazy\\" allowfullscreen></iframe>";
  }
`;
