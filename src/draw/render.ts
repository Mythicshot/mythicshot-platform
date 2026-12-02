// Draws a picture and its items onto a canvas (Plan 18c). One renderer for the screen and the saved
// file, as on the desktop, so what the editor shows is what is saved: the page draws into a canvas
// the picture's own size and lets the browser scale it, and Save draws the same into a fresh one.
//
// Each item is drawn in list order, the desktop's way (render.rs): its shadow first when it has one
// (its silhouette in black, blurred, offset, at 0.45), then the shape. An obfuscate item hides what
// is drawn under it at that moment, so items below it are hidden too and items above it are not.
import { ascentOf, canvasFont, lineHeight, linesOf, measureText, type WidthOf } from "./text.ts";
import { bounds, moved, stepRadius, type Item } from "./model.ts";
import { PixelCache, SHADOW, SHADOW_CACHE_PIXELS, boxBlurAlpha, hideArea, pixelArea, shadowRect } from "./pixels.ts";

export type Ctx = CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D;
export type Surface = { canvas: HTMLCanvasElement | OffscreenCanvas; ctx: Ctx };

/** What drawing needs from the page: a scratch canvas of a size, and the width of a line of annotation text. */
export type RenderEnv = { surface(w: number, h: number): Surface; widthOf: WidthOf };

const BLACK = "#000000ff";
const WHITE = "#ffffffff";

/** Draws one item's shape; with `mono`, every colour is replaced by it (a shadow's silhouette). */
function drawShape(ctx: Ctx, it: Item, env: RenderEnv, mono: string | null): void {
  const col = (c: string) => mono ?? c;
  const s = it.style;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";
  ctx.lineWidth = Math.max(0.5, s.width);
  switch (it.kind) {
    case "rect": {
      const x = Math.min(it.x, it.x + it.w);
      const y = Math.min(it.y, it.y + it.h);
      const w = Math.max(0.5, Math.abs(it.w));
      const h = Math.max(0.5, Math.abs(it.h));
      if (s.fill !== null) {
        ctx.fillStyle = col(s.fill);
        ctx.fillRect(x, y, w, h);
      }
      ctx.strokeStyle = col(s.stroke);
      ctx.strokeRect(x, y, w, h);
      return;
    }
    case "arrow": {
      const dx = it.x2 - it.x1;
      const dy = it.y2 - it.y1;
      const len = Math.hypot(dx, dy);
      if (len < 1) return;
      const ux = dx / len;
      const uy = dy / len;
      // The desktop's head: min(width x 3.5 + 8, 0.6 of the length) long, 0.55 of that each side.
      const head = Math.min(s.width * 3.5 + 8, len * 0.6);
      const half = head * 0.55;
      const bx = it.x2 - ux * head;
      const by = it.y2 - uy * head;
      ctx.strokeStyle = col(s.stroke);
      ctx.beginPath();
      ctx.moveTo(it.x1, it.y1);
      ctx.lineTo(bx + ux, by + uy);
      ctx.stroke();
      ctx.fillStyle = col(s.stroke);
      ctx.beginPath();
      ctx.moveTo(it.x2, it.y2);
      ctx.lineTo(bx - uy * half, by + ux * half);
      ctx.lineTo(bx + uy * half, by - ux * half);
      ctx.closePath();
      ctx.fill();
      return;
    }
    case "text": {
      const m = measureText(it.text, s.size, env.widthOf);
      if (s.fill !== null) {
        ctx.fillStyle = col(s.fill);
        ctx.fillRect(it.x - 4, it.y - 2, m.w + 8, m.h + 4);
      }
      textLines(ctx, linesOf(it.text), it.x, it.y, s.size, col(s.stroke));
      return;
    }
    case "step": {
      ctx.fillStyle = col(s.stroke);
      ctx.beginPath();
      ctx.arc(it.x, it.y, stepRadius(s.size), 0, Math.PI * 2);
      ctx.fill();
      const label = String(it.n);
      const w = measureText(label, s.size, env.widthOf).w;
      textLines(ctx, [label], it.x - w / 2, it.y - lineHeight(s.size) / 2, s.size, col(WHITE));
      return;
    }
    case "obfuscate":
      return;
  }
}

/** Lines of annotation text with their top left at (x, y), as the desktop's draw_lines. */
function textLines(ctx: Ctx, lines: readonly string[], x: number, y: number, size: number, colour: string): void {
  ctx.font = canvasFont(size);
  if ("fontKerning" in ctx) ctx.fontKerning = "none";
  ctx.textBaseline = "alphabetic";
  ctx.textAlign = "left";
  ctx.fillStyle = colour;
  const lh = lineHeight(size);
  const base = ascentOf(size);
  lines.forEach((l, i) => ctx.fillText(l, x, y + base + i * lh));
}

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
    drawShape(layer.ctx, moved(it, -r.x, -r.y), env, BLACK);
    const img = layer.ctx.getImageData(0, 0, r.w, r.h);
    boxBlurAlpha(img.data, r.w, r.h, SHADOW.radius, SHADOW.passes);
    layer.ctx.putImageData(img, 0, 0);
    if (keep) this.cache.set(key, layer.canvas, r.w * r.h);
    return { canvas: layer.canvas, x: r.x, y: r.y };
  }
}

/** Hides the area of an obfuscate item in what `ctx` holds now (a W x H picture). */
function hide(ctx: Ctx, it: Item & { kind: "obfuscate" }, W: number, H: number): void {
  const a = pixelArea(it, W, H);
  if (a === null) return;
  const img = ctx.getImageData(a.x, a.y, a.w, a.h);
  hideArea(img.data, a.w, a.h, it.mode, W, H);
  ctx.putImageData(img, a.x, a.y);
}

/** Draws `base` (W x H) and every item onto `ctx`, which is W x H; the item `live` (being dragged) has its shadow made fresh and not kept. */
export function renderPicture(ctx: Ctx, base: CanvasImageSource, W: number, H: number, items: readonly Item[], env: RenderEnv, shadows = new ShadowCache(), live: number | null = null): void {
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.globalAlpha = 1;
  ctx.globalCompositeOperation = "source-over";
  ctx.clearRect(0, 0, W, H);
  ctx.drawImage(base, 0, 0, W, H);
  for (const it of items) {
    if (it.kind === "obfuscate") {
      hide(ctx, it, W, H);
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
    drawShape(ctx, it, env, null);
  }
}

/** The picture with its items drawn in, on a fresh canvas of its own: what Save sends. */
export function flatten(base: CanvasImageSource, W: number, H: number, items: readonly Item[], env: RenderEnv): Surface {
  const out = env.surface(W, H);
  renderPicture(out.ctx, base, W, H, items, env);
  return out;
}
