// Annotation text, measured as the desktop editor measures it, so a line wraps and a box sizes the
// same in both (Plan 18c). The desktop draws annotation text with one font file (served here as
// /dash/annotation.<hash>.ttf, src/image/assets.ts) at a "size" that is the height from the font's
// ascent to its descent in pixels, not the em box a browser's font size names; each line is that
// font's ascent, descent and line gap apart, its first baseline one ascent below the top, and no
// kerning is applied. The numbers below are that font file's own (its hhea table: ascent 932,
// descent -189, line gap 28, 1000 units to the em), so the browser draws it at the same scale.
//
// Nothing here touches a document: the width of a line comes from the caller's `widthOf` (a canvas
// measuring the font at the size `fontPx` gives, with kerning off), so the rules are tested alone.

/** The annotation font's family name as the editor's stylesheet declares it (@font-face). */
export const ANNOTATION_FAMILY = "Annotation";

const UNITS_PER_EM = 1000;
const ASCENT = 932;
const DESCENT = 189;
const LINE_GAP = 28;
const HEIGHT = ASCENT + DESCENT;

/** The CSS font size, in pixels, that draws the font at the desktop's `size` (ascent to descent). */
export function fontPx(size: number): number {
  return (size * UNITS_PER_EM) / HEIGHT;
}

/** The distance between two lines' tops at `size`. */
export function lineHeight(size: number): number {
  return (size * (HEIGHT + LINE_GAP)) / HEIGHT;
}

/** The distance from a line's top to its baseline at `size`. */
export function ascentOf(size: number): number {
  return (size * ASCENT) / HEIGHT;
}

/** The canvas font string for `size` (the font's one weight, light, as the file holds it). */
export function canvasFont(size: number): string {
  return `${fontPx(size)}px ${ANNOTATION_FAMILY}`;
}

/** The width of one line at the canvas font `canvasFont(size)`, with kerning off. */
export type WidthOf = (line: string, size: number) => number;

/** The lines of a text: split at its line breaks only (the Text tool does not wrap). */
export function linesOf(text: string): string[] {
  return text === "" ? [""] : text.split("\n");
}

/** Width and height of a (possibly multi-line) text, as the desktop's measure_text: at least 0.3 of the size wide. */
export function measureText(text: string, size: number, widthOf: WidthOf): { w: number; h: number } {
  const lines = linesOf(text);
  const w = lines.reduce((m, l) => Math.max(m, widthOf(l, size)), 0);
  return { w: Math.max(w, size * 0.3), h: lines.length * lineHeight(size) };
}

/** Lines no wider than `maxW`, keeping the text's own line breaks: the desktop's wrap_text, for the speech bubble of a later slice. */
export function wrapText(text: string, size: number, maxW: number, widthOf: WidthOf): string[] {
  const out: string[] = [];
  for (const para of text.split("\n")) {
    let line = "";
    for (const word of para.split(" ")) {
      const candidate = line === "" ? word : `${line} ${word}`;
      if (line !== "" && widthOf(candidate, size) > maxW) {
        out.push(line);
        line = word;
      } else line = candidate;
    }
    out.push(line);
  }
  return out;
}
