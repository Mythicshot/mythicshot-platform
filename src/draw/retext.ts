// Replace text's own rules (Plan 21), with no canvas: the object made from the engine's reading of the
// old text (src/touch/text.ts), the size and weight guessed again when the typeface changes, the font
// it is drawn in, and where the new text goes so it keeps the old text's left edge, centre or right
// edge on the old baseline. The font's metrics come from the page's `Measure` (a canvas), so the rules
// are tested alone (test/touch-tools.test.ts).
import { BOLD_OFFSET, BOLD_SLOPE, CAP_RATIO, X_RATIO } from "../touch/constants.ts";
import type { TextAnalysis } from "../touch/text.ts";
import { fontPx } from "./text.ts";
import type { Box, FillMode, Keep, RetextItem, Style, Typeface } from "./shapes.ts";

/** Each typeface as the browser's own generic family (decision 9: the old face cannot be known from pixels). */
export const FAMILY: Readonly<Record<Typeface, string>> = { interface: "system-ui, sans-serif", serif: "serif", mono: "monospace" };

/** The sizes new text may be given, in CSS pixels: wider than the annotation text's, since old text is often small. */
export const RETEXT_SIZE_RANGE = { min: 6, max: 400 } as const;

/**
 * Replace text's size (CSS pixels) as the size control shows it: in the annotation size's own unit and
 * mapping (src/draw/text.ts, fontPx: an annotation of size S is drawn at fontPx(S) CSS pixels), so a number
 * means the same text size for Text and for Replace text.
 */
export const sizeShown = (px: number): number => px / fontPx(1);
/** The CSS pixels of a size typed or dragged in the size control (sizeShown's inverse). */
export const sizeFromShown = (v: number): number => fontPx(v);

/** Whether two values of a control are the same as shown (one decimal): a value left as it was changes nothing. */
export const sameShown = (a: number, b: number): boolean => Math.round(a * 10) === Math.round(b * 10);

/** Replace text's size range in the control's unit, one decimal, rounded inward so it never maps outside RETEXT_SIZE_RANGE. */
export const shownRange = () => ({ min: Math.ceil(sizeShown(RETEXT_SIZE_RANGE.min) * 10) / 10, max: Math.floor(sizeShown(RETEXT_SIZE_RANGE.max) * 10) / 10 });

/**
 * The engine's size in half pixels for a cap height (SPEC.md 8.20): cap height over the typeface's ratio,
 * rounded half up; `lower`, the cap height read as the x-height of lowercase text (X_RATIO).
 */
const halfSize = (cap: number, face: Typeface, lower = false) => {
  const ratio = lower ? X_RATIO[face] : CAP_RATIO[face];
  return Math.floor((cap * 4000 + ratio) / (2 * ratio));
};

/** The size the engine reads for this cap height in this typeface (its lowercase reading when `lower`). */
export const guessSize = (cap: number, face: Typeface, lower = false): number => halfSize(cap, face, lower) / 2;

/** Whether the engine reads this stroke as bold at that size in this typeface (SPEC.md 8.20; its lowercase reading when `lower`). */
export const guessBold = (strokeQ: number, cap: number, face: Typeface, lower = false): boolean => 2000 * strokeQ > BOLD_SLOPE[face] * 4096 * halfSize(cap, face, lower) + 2000 * BOLD_OFFSET[face];

/**
 * Which of the engine's two readings of the old text new text takes. With a tall letter seen (`tall`), the
 * capitals' (the old line surely had one). Without, the pixels cannot tell lowercase with no tall letter
 * ("menu") from capitals or digits of one height, and a replacement is nearly always the same kind of text
 * as the old: text typed of lowercase letters and spaces alone (ascenders allowed: "menu" may become
 * "table") takes the lowercase reading; anything else (a digit, a capital, punctuation, nothing typed yet)
 * the capitals'.
 */
export function readingFor(text: string, tall: boolean): "caps" | "lower" {
  if (tall) return "caps";
  return /\p{Ll}/u.test(text) && /^[\p{Ll} ]+$/u.test(text) ? "lower" : "caps";
}

/** The item with the size and weight the person has not set by hand guessed for its typeface and the reading its text takes. */
function guessed(it: RetextItem): RetextItem {
  const lower = readingFor(it.text, it.est.tall ?? true) === "lower";
  const size = it.sizeSet ? it.style.size : guessSize(it.est.cap, it.font, lower);
  const bold = it.boldSet ? it.bold : guessBold(it.est.strokeQ, it.est.cap, it.font, lower);
  return { ...it, bold, style: { ...it.style, size } };
}

/**
 * The item with `text` typed (as the page has it while typing, and when it is placed or edited again): the
 * guesses not set by hand follow the reading the text takes, live; the text placed again on the old baseline.
 */
export const typedRetext = (it: RetextItem, text: string, measure: Measure): RetextItem => layoutRetext(guessed({ ...it, text }), measure);

/** The canvas font of a Replace text object: regular or bold (decision 8), its size, its family. */
export const retextFont = (it: Pick<RetextItem, "bold" | "font" | "style">): string => `${it.bold ? 700 : 400} ${it.style.size}px ${FAMILY[it.font]}`;

/** The text settings of a canvas context that change how a line is drawn or measured (the optional ones exist in every current browser). */
export type TextState = {
  font: string;
  textAlign: string;
  textBaseline: string;
  fontKerning?: string;
  letterSpacing?: string;
  wordSpacing?: string;
  direction?: string;
  fontStretch?: string;
  fontVariantCaps?: string;
  textRendering?: string;
};

/**
 * Sets every text setting of `g` for Replace text's new text in `font`, the same on the screen's canvas, the
 * canvas a save flattens into and the canvas that measures it, whatever was drawn there before (an
 * annotation's text turns kerning off on the same context): kerning on, no extra spacing, left to right.
 */
export function retextState(g: TextState, font: string): void {
  g.font = font;
  g.textAlign = "left";
  g.textBaseline = "alphabetic";
  const set = (k: keyof TextState, v: string) => {
    if (k in g) (g as Record<string, string>)[k] = v;
  };
  set("fontKerning", "normal");
  set("letterSpacing", "0px");
  set("wordSpacing", "0px");
  set("direction", "ltr");
  set("fontStretch", "normal");
  set("fontVariantCaps", "normal");
  set("textRendering", "auto");
}

/** A line's ink measured in a font, as a canvas's measureText gives it: left and right of the start, above and below the baseline. */
export type Measure = (text: string, font: string) => { left: number; right: number; ascent: number; descent: number };

/** The item with its new text placed: its baseline start (`at`) and drawn box (`ink`), keeping the chosen edge of the old text. */
export function layoutRetext(it: RetextItem, measure: Measure): RetextItem {
  const m = measure(it.text, retextFont(it));
  const e = it.est;
  const anchor = (it.keep === "right" ? e.right : it.keep === "centre" ? (e.left + e.right) / 2 : e.left) + it.dx;
  const y = e.baseline + it.dy;
  const l = m.left;
  const r = m.right;
  const x = it.keep === "right" ? anchor - r : it.keep === "centre" ? anchor - (r - l) / 2 : anchor + l;
  const size = it.style.size;
  const ascent = Math.max(m.ascent, size * 0.7);
  const descent = Math.max(m.descent, size * 0.2);
  return { ...it, at: { x, y }, ink: { x: x - l, y: y - ascent, w: Math.max(4, l + r), h: ascent + descent } };
}

const hex2 = (v: number) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0");

/**
 * A Replace text object from a reading of the box `box` (picture pixels, as dragged), not yet typed: the
 * area erased is the box and the old ink with a pixel around it, in whole pixels; the colour, size and
 * weight are the reading's guesses for Interface (the typeface every new one starts in); the edge kept
 * is `keep` (the last one chosen).
 */
export function retextFrom(a: TextAnalysis, box: Box, mode: FillMode, keep: Keep, id: number, style: Style, measure: Measure): RetextItem {
  const x0 = Math.min(Math.floor(Math.min(box.x, box.x + box.w)), a.ink.left - 1);
  const y0 = Math.min(Math.floor(Math.min(box.y, box.y + box.h)), a.ink.top - 1);
  const x1 = Math.max(Math.ceil(Math.max(box.x, box.x + box.w)), a.ink.right + 1);
  const y1 = Math.max(Math.ceil(Math.max(box.y, box.y + box.h)), a.ink.bottom + 1);
  const face: Typeface = "interface";
  const it: RetextItem = {
    id,
    kind: "retext",
    area: { x: x0, y: y0, w: x1 - x0, h: y1 - y0 },
    mode,
    text: "",
    font: face,
    bold: guessBold(a.strokeQ, a.capHeight, face),
    keep,
    sizeSet: false,
    boldSet: false,
    est: { left: a.ink.left, right: a.ink.right, baseline: a.ink.baseline, cap: a.capHeight, strokeQ: a.strokeQ, tall: a.tall },
    dx: 0,
    dy: 0,
    at: { x: a.ink.left, y: a.ink.baseline },
    ink: { x: a.ink.left, y: a.ink.top, w: Math.max(1, a.ink.right - a.ink.left), h: Math.max(1, a.ink.bottom - a.ink.top) },
    style: { ...style, stroke: `#${hex2(a.textColour[0])}${hex2(a.textColour[1])}${hex2(a.textColour[2])}ff`, fill: null, shadow: false, size: guessSize(a.capHeight, face) },
  };
  return layoutRetext(it, measure);
}

/**
 * The item in another typeface: the size and weight the person has not chosen are guessed again from the
 * old text for it (decision 9), so switching to the closer face also corrects them.
 */
export function withTypeface(it: RetextItem, face: Typeface, measure: Measure): RetextItem {
  return layoutRetext(guessed({ ...it, font: face }), measure);
}
