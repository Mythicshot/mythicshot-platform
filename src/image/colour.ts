// Colours with their opacity for the image editor's colour picker (card I1), as the desktop's picker
// gives them (any sRGB colour with alpha): "#rrggbbaa", and the hue, saturation and value the picker's
// square and slider show. Pure, so tested on its own (test/draw-model.test.ts).

export type Rgba = { r: number; g: number; b: number; a: number };
export type Hsv = { h: number; s: number; v: number };

const hex2 = (n: number) => Math.round(Math.min(255, Math.max(0, n))).toString(16).padStart(2, "0");

/** "#rrggbbaa" (lower case) for a colour. */
export function toHex(c: Rgba): string {
  return `#${hex2(c.r)}${hex2(c.g)}${hex2(c.b)}${hex2(c.a)}`;
}

/** A colour typed or stored as #rgb, #rgba, #rrggbb or #rrggbbaa (the # may be left out); null for anything else. */
export function parseHex(text: string): Rgba | null {
  const m = /^#?([0-9a-f]{3,8})$/i.exec(text.trim());
  if (m === null || ![3, 4, 6, 8].includes(m[1].length)) return null;
  let h = m[1].toLowerCase();
  if (h.length <= 4) h = [...h].map((c) => c + c).join("");
  if (h.length === 6) h += "ff";
  const n = (i: number) => parseInt(h.slice(i, i + 2), 16);
  return { r: n(0), g: n(2), b: n(4), a: n(6) };
}

/** The canonical form of a colour text, or null when it is none. */
export const normalHex = (text: string): string | null => {
  const c = parseHex(text);
  return c === null ? null : toHex(c);
};

export function rgbToHsv(c: Rgba): Hsv {
  const r = c.r / 255;
  const g = c.g / 255;
  const b = c.b / 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  return { h, s: max === 0 ? 0 : d / max, v: max };
}

export function hsvToRgb(hsv: Hsv, a: number): Rgba {
  const h = (((hsv.h % 360) + 360) % 360) / 60;
  const c = hsv.v * hsv.s;
  const x = c * (1 - Math.abs((h % 2) - 1));
  const m = hsv.v - c;
  const [r, g, b] = h < 1 ? [c, x, 0] : h < 2 ? [x, c, 0] : h < 3 ? [0, c, x] : h < 4 ? [0, x, c] : h < 5 ? [x, 0, c] : [c, 0, x];
  return { r: Math.round((r + m) * 255), g: Math.round((g + m) * 255), b: Math.round((b + m) * 255), a };
}
