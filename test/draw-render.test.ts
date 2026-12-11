// The picture renderer (src/draw/render.ts, type-checked with tsconfig.image.json for its canvas types) against a recording stand-in for a canvas: what a crop does
// to the hiding's blocks, and which shadow layers it keeps.
import { describe, expect, it } from "vitest";
import { blockSize, pixelate } from "../src/editor/picture.ts";
import { cropBy, defaultStyle, type Item } from "../src/draw/model.ts";
import { ShadowCache, hideScale, renderPicture, type RenderEnv } from "../src/draw/render.ts";

/** A canvas stand-in of W x H whose pixels are one-pixel black and white columns; it keeps what is put back. */
function stripedCtx(W: number, H: number) {
  const px = new Uint8ClampedArray(W * H * 4);
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) px.set(x % 2 === 0 ? [0, 0, 0, 255] : [255, 255, 255, 255], (y * W + x) * 4);
  const ctx = {
    globalAlpha: 1,
    globalCompositeOperation: "source-over",
    setTransform() {},
    clearRect() {},
    drawImage() {},
    getImageData(x: number, y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let r = 0; r < h; r++) data.set(px.subarray(((y + r) * W + x) * 4, ((y + r) * W + x + w) * 4), r * w * 4);
      return { data, width: w, height: h };
    },
    putImageData(img: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number) {
      for (let r = 0; r < img.height; r++) px.set(img.data.subarray(r * img.width * 4, (r + 1) * img.width * 4), ((y + r) * W + x) * 4);
    },
  };
  return { ctx, px };
}

const env: RenderEnv = { surface: () => { throw new Error("no layer is needed"); }, widthOf: (s) => s.length * 10 };

describe("the renderer", () => {
  it("hides in blocks scaled to the loaded picture, so a crop never makes what was hidden finer", () => {
    // A 1600 x 1000 picture (blocks of 25) cropped to 200 x 120 (which alone would give blocks of 8).
    const base = { width: 1600, height: 1000 } as unknown as CanvasImageSource;
    const cut = cropBy({ x: 0, y: 0, w: 1600, h: 1000 }, { x: 300, y: 200, w: 200, h: 120 }, 1600, 1000)!;
    expect([cut.crop.w, cut.crop.h]).toEqual([200, 120]);
    expect(hideScale(base, 1600, 1000)).toEqual(hideScale(base, cut.crop.w, cut.crop.h));
    expect([blockSize(1600, 1000), blockSize(200, 120)]).toEqual([25, 8]);
    const area: Item = { id: 1, kind: "obfuscate", mode: "pixelate", x: 10, y: 10, w: 100, h: 50, style: defaultStyle() };
    const { ctx, px } = stripedCtx(200, 120);
    renderPicture(ctx as unknown as CanvasRenderingContext2D, base, 200, 120, [area], env, new ShadowCache(), null, cut.crop);
    const expected = stripedCtx(200, 120);
    const part = expected.ctx.getImageData(10, 10, 100, 50);
    pixelate(part.data, 100, { x: 0, y: 0, w: 100, h: 50 }, 25);
    expected.ctx.putImageData(part, 10, 10);
    expect(Array.from(px)).toEqual(Array.from(expected.px));
  });
});

describe("shadow layers", () => {
  it("keeps a circle's and an ellipse's shadow apart even with the same box", () => {
    let made = 0;
    const layerEnv: RenderEnv = {
      surface(w, h) {
        made++;
        const ctx = {
          ...stripedCtx(w, h).ctx,
          lineWidth: 1,
          lineCap: "",
          lineJoin: "",
          strokeStyle: "",
          fillStyle: "",
          setLineDash() {},
          beginPath() {},
          arc() {},
          ellipse() {},
          fill() {},
          stroke() {},
        };
        return { canvas: { width: w, height: h } as unknown as HTMLCanvasElement, ctx: ctx as unknown as CanvasRenderingContext2D };
      },
      widthOf: env.widthOf,
    };
    const cache = new ShadowCache();
    const box = { x: 10, y: 10, w: 40, h: 40, style: { ...defaultStyle(), shadow: true } };
    const circle: Item = { id: 1, kind: "circle", ...box };
    const ellipse: Item = { id: 2, kind: "ellipse", ...box };
    const a = cache.get(circle, layerEnv, 200, 200, true);
    const b = cache.get(ellipse, layerEnv, 200, 200, true);
    expect(made).toBe(2);
    expect(a!.canvas).not.toBe(b!.canvas);
    // The same circle again (moved, another id) reuses its layer.
    cache.get({ ...circle, id: 3, x: 60 }, layerEnv, 200, 200, true);
    expect(made).toBe(2);
  });
});
