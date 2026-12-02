// Cropping a step's picture in the web editor (Plan 18, card W3): the geometry of what a step keeps
// when its picture is cut to a rectangle. A step's pulse, spotlight, notes and card point are kept
// in percent of the picture, so each is moved to stay on the same content; what falls outside is
// dropped (the pulse, a spotlight or note with nothing left inside, the recording's own click) or
// held to the edge (the card's spot, a bubble's tail), and `lost` says which, so the editor can tell
// the author before Apply and the server applies exactly the same to every step that takes the
// cropped picture (src/draft-picture.ts). Pure: no picture is read, only numbers; imports types
// only, so the editor's script and the server share it.
import type { Box, Card, Note, Point } from "./manifest.ts";

/** The rectangle kept, in whole pixels of the picture as it is now. */
export type Crop = { x: number; y: number; w: number; h: number };

/** The fields of a step a crop moves. `recorded_click` is the server's own (absent on the editor's side when the server does not say). */
export type CropFields = { click: Point | null; spotlight: Box | null; notes: Note[]; card: Card | null; recorded_click?: Point | null };

/** What a crop dropped or held to the edge: the pulse, the spotlight, how many notes, whether the card's spot was moved to the edge, the recording's own click. */
export type CropLost = { pulse: boolean; spotlight: boolean; notes: number; cardPoint: boolean; recorded: boolean };

/** The longest side a step picture may have (STEP_IMAGE_RULE.maxSide, src/sniff.ts). */
const MAX_SIDE = 4096;

/** A percentage as the recorder writes it: within 0 and 100, to two decimals. */
const pct = (v: number) => Math.round(Math.min(100, Math.max(0, v)) * 100) / 100;
const whole = (v: number) => Number.isInteger(v);

/** Whether `c` is a rectangle of whole pixels inside a W x H picture, at least one pixel and at most MAX_SIDE on a side. */
export function cropOk(c: Crop, W: number, H: number): boolean {
  if (![c.x, c.y, c.w, c.h].every(whole)) return false;
  return c.x >= 0 && c.y >= 0 && c.w >= 1 && c.h >= 1 && c.w <= MAX_SIDE && c.h <= MAX_SIDE && c.x + c.w <= W && c.y + c.h <= H;
}

/** A point of the picture, in percent of the cropped one; null when it lies outside (an edge is inside). */
export function cropPoint(p: Point, c: Crop, W: number, H: number): Point | null {
  const px = (p.x / 100) * W;
  const py = (p.y / 100) * H;
  if (px < c.x || px > c.x + c.w || py < c.y || py > c.y + c.h) return null;
  return { x: pct(((px - c.x) / c.w) * 100), y: pct(((py - c.y) / c.h) * 100) };
}

/** A point held to the cropped picture's edge, in its percent. */
function clampPoint(p: Point, c: Crop, W: number, H: number): Point {
  const px = Math.min(c.x + c.w, Math.max(c.x, (p.x / 100) * W));
  const py = Math.min(c.y + c.h, Math.max(c.y, (p.y / 100) * H));
  return { x: pct(((px - c.x) / c.w) * 100), y: pct(((py - c.y) / c.h) * 100) };
}

/** A box of the picture cut to the crop, in percent of the cropped one; null when nothing of it is left. */
export function cropBox(b: Box, c: Crop, W: number, H: number): Box | null {
  const x0 = Math.max(c.x, (b.x / 100) * W);
  const y0 = Math.max(c.y, (b.y / 100) * H);
  const x1 = Math.min(c.x + c.w, ((b.x + b.w) / 100) * W);
  const y1 = Math.min(c.y + c.h, ((b.y + b.h) / 100) * H);
  if (x1 - x0 <= 0 || y1 - y0 <= 0) return null;
  const x = pct(((x0 - c.x) / c.w) * 100);
  const y = pct(((y0 - c.y) / c.h) * 100);
  // Never past the picture's edge once rounded.
  const w = Math.min(pct(((x1 - x0) / c.w) * 100), pct(100 - x));
  const h = Math.min(pct(((y1 - y0) / c.h) * 100), pct(100 - y));
  return w > 0 && h > 0 ? { x, y, w, h } : null;
}

/** A note's text size, a share of the picture's height, kept the same on the picture: above 0 and at most 100. */
const sizeOf = (size: number, c: Crop, H: number) => Math.max(0.01, Math.min(100, Math.round(((size * H) / c.h) * 100) / 100));

/**
 * A step's fields once its W x H picture is cropped to `c`: each moved onto the same content. A pulse
 * outside goes, and a card that pointed at the hotspot then points at nothing (a card may point at a
 * hotspot only while the step has one); a spotlight or a bubble is cut to the crop and goes when
 * nothing of it is left; a text note outside goes; the card's spot and a bubble's tail outside are
 * held to the edge; the recording's own click outside goes. The whole picture changes nothing.
 */
export function cropStep<T extends CropFields>(f: T, c: Crop, W: number, H: number): { fields: T; lost: CropLost } {
  const lost: CropLost = { pulse: false, spotlight: false, notes: 0, cardPoint: false, recorded: false };
  if (c.x === 0 && c.y === 0 && c.w === W && c.h === H) return { fields: { ...f }, lost };
  const click = f.click === null ? null : cropPoint(f.click, c, W, H);
  if (f.click !== null && click === null) lost.pulse = true;
  const spotlight = f.spotlight === null ? null : cropBox(f.spotlight, c, W, H);
  if (f.spotlight !== null && spotlight === null) lost.spotlight = true;
  const notes: Note[] = [];
  for (const n of f.notes) {
    if (n.kind === "text") {
      const at = cropPoint(n, c, W, H);
      if (at === null) lost.notes++;
      else notes.push({ ...n, x: at.x, y: at.y, size: sizeOf(n.size, c, H) });
      continue;
    }
    const box = cropBox(n, c, W, H);
    if (box === null) {
      lost.notes++;
      continue;
    }
    notes.push({ ...n, ...box, tail: cropPoint(n.tail, c, W, H) ?? clampPoint(n.tail, c, W, H), size: sizeOf(n.size, c, H) });
  }
  let card: Card | null = f.card;
  if (card !== null) {
    if (card.anchor === "point" && card.point !== null) {
      const at = cropPoint(card.point, c, W, H);
      if (at === null) lost.cardPoint = true;
      card = { ...card, point: at ?? clampPoint(card.point, c, W, H) };
    } else card = { ...card };
    if (card.anchor === "hotspot" && click === null) card = { ...card, anchor: "none", point: null };
  }
  const out = { ...f, click, spotlight, notes, card } as T;
  if (Object.hasOwn(f, "recorded_click")) {
    const rec = f.recorded_click ?? null;
    const moved = rec === null ? null : cropPoint(rec, c, W, H);
    if (rec !== null && moved === null) lost.recorded = true;
    out.recorded_click = moved;
  }
  return { fields: out, lost };
}
