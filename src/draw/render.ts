// Draws a picture and its items onto a canvas (Plan 18c). One renderer for the screen and the saved
// file, as on the desktop, so what the editor shows is what is saved: the page draws into a canvas
// the picture's own size and lets the browser scale it, and Save draws the same into a fresh one.
//
// Each item is drawn in list order, the desktop's way (render.rs), by its kind's own definition
// (src/draw/kinds.ts): an ordinary shape its shadow first when it has one (its silhouette in black,
// blurred, offset, at 0.45), then itself; a highlight multiplied over what is under it, with no shadow;
// a part to hide hides what is drawn under it at that moment (items below it are hidden too, items
// above it are not). The picture is the loaded one cut to its crop, which a crop changes.
//
// The touch-ups (Plan 21) are part of the picture: their filled patches are put into it (their pixels
// replaced exactly, transparency too) and Replace text's new text drawn, before every other item, so
// an annotation is never covered by one, and every part to hide hides them as it hides the picture.
import { kindOf, type Painter } from "./kinds.ts";
import { bounds, moved, type Box, type Crop, type Item } from "./model.ts";
import { PixelCache, SHADOW, SHADOW_CACHE_PIXELS, TOUCH_NEUTRAL, blocksOver, boxBlurAlpha, hideArea, pixelArea, shadowRect } from "./pixels.ts";

/** TOUCH_NEUTRAL as a canvas colour. */
const NEUTRAL_FILL = "#" + TOUCH_NEUTRAL.map((v) => v.toString(16).padStart(2, "0")).join("");
import type { WidthOf } from "./text.ts";
import type { Put } from "../image/touch.ts";

export type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type Surface = { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx };

/** What drawing needs from the page: a scratch canvas of a size, and the width of a line of annotation text. */
export type RenderEnv = { surface(w: number, h: number): Surface; widthOf: WidthOf };

const BLACK = "#000000ff";

const painter = (ctx: Ctx) => ctx as unknown as Painter;

type Layer = { canvas: HTMLCanvasElement | OffscreenCanvas; x: number; y: number };

/**
 * Shadow layers kept between draws, by what the item looks like relative to its layer (never its id or
 * its place, so a moved item reuses its layer), held to SHADOW_CACHE_PIXELS in all (PixelCache).
 */
export class ShadowCache {
  private cache = new PixelCache<HTMLCanvasElement | OffscreenCanvas>(SHADOW_CACHE_PIXELS);

  /** The item's shadow layer and where it goes on a W x H picture; `keep` false (an item being dragged) makes it without keeping it. */
  get(it: Item, env: RenderEnv, W: number, H: number, keep: boolean): Layer | null {
    const r = shadowRect(bounds(it, env.widthOf), it.style.width, W, H);
    if (r === null) return null;
    const { id: _id, ...look } = moved(it, -r.x, -r.y);
    const key = `${r.w}x${r.h}:${JSON.stringify(look)}`;
    const hit = keep ? this.cache.get(key) : undefined;
    if (hit !== undefined) return { canvas: hit, x: r.x, y: r.y };
    const layer = env.surface(r.w, r.h);
    const shifted = moved(it, -r.x, -r.y);
    kindOf(shifted).draw(painter(layer.ctx), shifted, env.widthOf, BLACK);
    const img = layer.ctx.getImageData(0, 0, r.w, r.h);
    boxBlurAlpha(img.data, r.w, r.h, SHADOW.radius, SHADOW.passes);
    layer.ctx.putImageData(img, 0, 0);
    if (keep) this.cache.set(key, layer.canvas, r.w * r.h);
    return { canvas: layer.canvas, x: r.x, y: r.y };
  }
}

/**
 * The size the hiding's blocks are scaled to: the loaded picture's, whatever part of it a crop shows, so
 * cropping a large picture small never makes what was hidden finer (and easier to read).
 */
export function hideScale(base: CanvasImageSource, W: number, H: number): { w: number; h: number } {
  const b = base as { width?: unknown; height?: unknown };
  return typeof b.width === "number" && typeof b.height === "number" && b.width > 0 && b.height > 0 ? { w: Math.max(b.width, W), h: Math.max(b.height, H) } : { w: W, h: H };
}

/** Hides the area of an item to hide in what `ctx` holds now (a W x H picture), in blocks scaled to `scale`. */
function hide(ctx: Ctx, it: Item & { kind: "obfuscate" }, W: number, H: number, scale: { w: number; h: number }): void {
  const a = pixelArea(it, W, H);
  if (a === null) return;
  const img = ctx.getImageData(a.x, a.y, a.w, a.h);
  hideArea(img.data, a.w, a.h, it.mode, scale.w, scale.h);
  ctx.putImageData(img, a.x, a.y);
}

/**
 * Draws `base` cut to `crop` (W x H, its default the whole of a W x H base) and every item onto `ctx`,
 * which is W x H; the item `live` (being dragged) has its shadow made fresh and not kept.
 */
export function renderPicture(ctx: Ctx, base: CanvasImageSource, W: number, H: number, items: readonly Item[], env: RenderEnv, shadows = new ShadowCache(), live: number | null = null, crop: Crop = { x: 0, y: 0, w: W, h: H }, puts: readonly Put<unknown>[] = [], holes: readonly Box[] = [], firstPass: ReadonlySet<number> = new Set(), failed: ReadonlySet<number> = new Set()): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(base, crop.x, crop.y, crop.w, crop.h, 0, 0, W, H);
  const scale = hideScale(base, W, H);
  // Every touch-up's patch is first made a fixed neutral colour: nothing inside a touch-up reaches any
  // hiding below, and one not filled yet (or failed) shows only that colour, never what it erases.
  if (holes.length > 0) {
    ctx.fillStyle = NEUTRAL_FILL;
    for (const h of holes) ctx.fillRect(h.x, h.y, h.w, h.h);
  }
  // The hiding done before the touch-ups are put in, by the one rule the fills read it by (firstPassOf,
  // src/image/touch.ts: every part to hide meeting a touch-up's work area, and those overlapping it): so
  // the engine reads exactly what is drawn, and the hiding below never mixes a patch with pixels it did not
  // hide (a block half patched would tell the sum of its other half). Every block of it that a touch-up
  // reaches is made neutral as a whole first, so a hidden block shows either its whole mean, as before, or
  // nothing at all: never the mean of a part of it.
  for (const it of items) {
    if (kindOf(it).layer !== "hide" || !firstPass.has(it.id)) continue;
    const a = pixelArea(it as Item & { kind: "obfuscate" }, W, H);
    if (a === null) continue;
    const covers = holes.map((h) => blocksOver(a, h, scale.w, scale.h)).filter((c) => c !== null);
    ctx.fillStyle = NEUTRAL_FILL;
    for (const c of covers) ctx.fillRect(c.x, c.y, c.w, c.h);
    hide(ctx, it as Item & { kind: "obfuscate" }, W, H, scale);
  }
  // The touch-ups' patches, then Replace text's new text: over its patch, or over the neutral one while it is
  // being filled (the person's own text, nothing of the picture), or alone where its area was cropped away
  // (it keeps the guesses the person accepted: the one exception to "nothing outside the crop"); never over
  // a fill that failed.
  for (const p of puts) ctx.putImageData(p.image as ImageData, p.x, p.y, p.dx, p.dy, p.dw, p.dh);
  for (const it of items) if (kindOf(it).layer === "touch" && !failed.has(it.id)) kindOf(it).draw(painter(ctx), it, env.widthOf, null);
  for (const it of items) {
    const def = kindOf(it);
    if (def.layer === "touch") continue;
    if (def.layer === "hide") {
      hide(ctx, it as Item & { kind: "obfuscate" }, W, H, scale);
      continue;
    }
    if (def.layer === "multiply") {
      ctx.globalCompositeOperation = "multiply";
      def.draw(painter(ctx), it, env.widthOf, null);
      ctx.globalCompositeOperation = "source-over";
      continue;
    }
    if (it.style.shadow) {
      const sh = shadows.get(it, env, W, H, it.id !== live);
      if (sh !== null) {
        ctx.globalAlpha = SHADOW.alpha;
        ctx.drawImage(sh.canvas, sh.x + SHADOW.offset, sh.y + SHADOW.offset);
        ctx.globalAlpha = 1;
      }
    }
    def.draw(painter(ctx), it, env.widthOf, null);
  }
}

/** The picture cut to `crop` with its touch-ups put in and its items drawn in, on a fresh canvas of its own: what Save and Download make (the crop is never left out). */
export function flatten(base: CanvasImageSource, W: number, H: number, items: readonly Item[], env: RenderEnv, crop: Crop, puts: readonly Put<unknown>[] = [], holes: readonly Box[] = [], firstPass: ReadonlySet<number> = new Set()): Surface {
  const out = env.surface(W, H);
  renderPicture(out.ctx, base, W, H, items, env, new ShadowCache(), null, crop, puts, holes, firstPass);
  return out;
}
