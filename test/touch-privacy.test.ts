// What a touch-up leaves in the saved picture (Plan 21), with the real engine and the editor's own
// renderer (src/draw/render.ts) on a canvas stand-in that keeps pixels: nothing of what was inside an
// erased box survives (two pictures that differ only inside it flatten to the same pixels) after the
// erase is made, moved, resized, undone and redone, and after a crop; two touch-ups that would read
// each other's boxes leak neither; an erase beside an Obfuscate area reads that area only as the
// Obfuscate tool shows it; a touch-up is part of the picture, under every annotation and always
// under the hiding, whatever the order; and a crop cuts the same pixels as flattening first.
import { describe, expect, it } from "vitest";
import { History } from "../src/draw/history.ts";
import { cropBy, defaultStyle, moved, movedWithin, resized, settled, type Crop, type Item } from "../src/draw/model.ts";
import { TOUCH_NEUTRAL, blocksOver, hideArea } from "../src/draw/pixels.ts";
import { ShadowCache, renderPicture, type RenderEnv } from "../src/draw/render.ts";
import { Fills, answerOffered, holesOf, planFills, textJob, type FillRequest, type Rect, type TextJob, type View } from "../src/image/touch.ts";
import { Mask4, blank, glyphs, noise, rect, type Pic } from "./touch-pictures.ts";
import { blockSize } from "../src/editor/picture.ts";

const style = defaultStyle();
const env: RenderEnv = { surface: () => { throw new Error("no layer is needed"); }, widthOf: (s) => s.length * 10 };

/** A canvas stand-in of W x H that keeps pixels: the picture drawn 1:1 from its crop, pixels put back exactly, every other call recorded. */
function pixelCtx(W: number, H: number) {
  const px = new Uint8ClampedArray(W * H * 4);
  const calls: string[] = [];
  const put = (data: Uint8ClampedArray, iw: number, x: number, y: number, dx: number, dy: number, dw: number, dh: number) => {
    for (let r = dy; r < dy + dh; r++) {
      for (let c = dx; c < dx + dw; c++) {
        const X = x + c, Y = y + r;
        if (X < 0 || Y < 0 || X >= W || Y >= H) continue;
        px.set(data.subarray((r * iw + c) * 4, (r * iw + c) * 4 + 4), (Y * W + X) * 4);
      }
    }
  };
  const record = (name: string) => () => void calls.push(name);
  const ctx = {
    globalAlpha: 1, globalCompositeOperation: "source-over", lineWidth: 1, lineCap: "", lineJoin: "", strokeStyle: "", fillStyle: "", font: "", textBaseline: "", textAlign: "",
    setTransform() {},
    clearRect() { px.fill(0); },
    drawImage(src: Pic, sx: number, sy: number, sw: number, sh: number) {
      calls.push("picture");
      for (let r = 0; r < sh; r++) px.set(src.data.subarray(((sy + r) * src.width + sx) * 4, ((sy + r) * src.width + sx + sw) * 4), r * W * 4);
    },
    getImageData(x: number, y: number, w: number, h: number) {
      const data = new Uint8ClampedArray(w * h * 4);
      for (let r = 0; r < h; r++) data.set(px.subarray(((y + r) * W + x) * 4, ((y + r) * W + x + w) * 4), r * w * 4);
      return { data, width: w, height: h };
    },
    putImageData(img: { data: Uint8ClampedArray; width: number; height: number }, x: number, y: number, dx = 0, dy = 0, dw = img.width, dh = img.height) {
      calls.push("put");
      put(img.data, img.width, x, y, dx, dy, dw, dh);
    },
    beginPath: record("path"), moveTo() {}, lineTo() {}, closePath() {}, bezierCurveTo() {}, arc() {}, ellipse() {}, rect() {}, setLineDash() {},
    stroke: record("stroke"), fill: record("fill"), fillText: record("text"),
    fillRect(x: number, y: number, w: number, h: number) {
      calls.push("fillRect");
      const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})?$/i.exec(String(ctx.fillStyle));
      if (m === null) return;
      const c = [1, 2, 3, 4].map((i) => (m[i] === undefined ? 255 : parseInt(m[i], 16)));
      for (let Y = Math.max(0, y); Y < Math.min(H, y + h); Y++) for (let X = Math.max(0, x); X < Math.min(W, x + w); X++) px.set(c, (Y * W + X) * 4);
    },
  };
  return { ctx: ctx as unknown as CanvasRenderingContext2D, px, calls };
}

/** An editor's picture state on one loaded picture: its items and crop, its fills (the real engine, answered at once), flattened as Save flattens. */
function editor(original: Pic, opts: { paddedMax?: number } = {}) {
  // Readings included (Replace text's privacy rules are kept for when it is offered again).
  const run = (r: FillRequest) => answerOffered(r, opts.paddedMax);
  let crop: Crop = { x: 0, y: 0, w: original.width, h: original.height };
  let items: Item[] = [];
  const queue: FillRequest[] = [];
  const read = (r: Rect) => {
    const out = new Uint8ClampedArray(r.w * r.h * 4);
    for (let y = 0; y < r.h; y++) out.set(original.data.subarray(((r.y + y) * original.width + r.x) * 4, ((r.y + y) * original.width + r.x + r.w) * 4), y * r.w * 4);
    return out;
  };
  const fills = new Fills({ post: (r) => queue.push(r), read, image: (data, width, height) => ({ data, width, height }), changed: () => {} });
  const view = (): View => ({ crop, W: crop.w, H: crop.h, picture: { w: original.width, h: original.height }, generation: 1 });
  let plan = planFills([], view());
  const set = (next: Item[], c: Crop = crop) => {
    items = next;
    crop = c;
    plan = planFills(items, view());
    expect(plan.refused.size, "nothing refused").toBe(0);
    fills.plan(plan);
    while (queue.length > 0) fills.answer(run(queue.shift()!));
  };
  const flatten = async () => {
    await fills.idle();
    expect(fills.failed()).toBe(false);
    const out = pixelCtx(crop.w, crop.h);
    renderPicture(out.ctx, original as unknown as CanvasImageSource, crop.w, crop.h, items, env, new ShadowCache(), null, crop, fills.puts(), holesOf(plan), plan.firstPass, new Set(items.filter((i) => fills.state(i.id) === "failed").map((i) => i.id)));
    return out;
  };
  /** Reads old text in a box on the picture shown, as the page does. */
  const readText = async (box: Rect) => {
    const job = textJob(box, items, view(), "interface");
    if ("refused" in job) return job;
    const p = fills.readText(job as TextJob);
    while (queue.length > 0) fills.answer(run(queue.shift()!));
    return p;
  };
  return { set, flatten, read: readText, puts: () => fills.puts(), busy: () => items.some((i) => fills.busy(i.id)), get items() { return items; }, get crop() { return crop; } };
}

/** A screenshot-like picture: a plain card on a ground, rows with lines, and "words" (dark blocks). */
function screenshot(width = 180, height = 120): Pic {
  const p = blank(width, height, [244, 245, 248, 255]);
  rect(p, 10, 10, 160, 100, [255, 255, 255, 255]);
  for (let y = 28; y < 110; y += 16) rect(p, 10, y, 160, 1, [210, 214, 220, 255]);
  rect(p, 90, 10, 1, 100, [225, 225, 230, 255]);
  for (const [x, y, w] of [[16, 15, 30], [16, 33, 50], [96, 33, 40], [16, 49, 22], [96, 65, 60], [16, 81, 44]]) rect(p, x, y, w, 7, [40, 48, 60, 255]);
  return p;
}

/** The picture with every pixel inside `boxes` (picture pixels) replaced by noise: what must not survive. */
function secretIn(p: Pic, boxes: Rect[], seed: number): Pic {
  const out = { ...p, data: new Uint8ClampedArray(p.data) };
  const n = blank(p.width, p.height, [0, 0, 0, 255]);
  noise(n, seed, [128, 128, 128, 255], 127);
  for (const b of boxes) {
    for (let y = Math.max(0, b.y); y < Math.min(p.height, b.y + b.h); y++) {
      for (let x = Math.max(0, b.x); x < Math.min(p.width, b.x + b.w); x++) out.data.set(n.data.subarray((y * p.width + x) * 4, (y * p.width + x) * 4 + 4), (y * p.width + x) * 4);
    }
  }
  return out;
}

const erasing = (id: number, x: number, y: number, w: number, h: number, mode: "lines" | "smooth" = "lines"): Item => ({ id, kind: "erase", x, y, w, h, mode, style });

/** Runs the same edits on two pictures that differ only inside `secret` and answers both flattened results. */
async function both(secret: (final: Item[], crop: Crop) => Rect[], edits: (ed: ReturnType<typeof editor>) => void): Promise<[Uint8ClampedArray, Uint8ClampedArray, Uint8ClampedArray]> {
  // First on the plain picture, to learn where the boxes end up; then on two pictures with different secrets there.
  const plain = editor(screenshot());
  edits(plain);
  const boxes = secret(plain.items, plain.crop);
  const a = editor(secretIn(screenshot(), boxes, 1));
  const b = editor(secretIn(screenshot(), boxes, 2));
  edits(a);
  edits(b);
  return [(await a.flatten()).px, (await b.flatten()).px, (await plain.flatten()).px];
}

/** An erase's box in the loaded picture's pixels. */
const boxOf = (it: Item, crop: Crop): Rect => {
  const e = it as { x: number; y: number; w: number; h: number };
  return { x: e.x + crop.x, y: e.y + crop.y, w: e.w, h: e.h };
};

const same = (a: Uint8ClampedArray, b: Uint8ClampedArray) => a.length === b.length && a.every((v, i) => v === b[i]);

describe("nothing of an erased box survives", () => {
  it("made: the saved pixels are the same whatever was inside the box", async () => {
    const [a, b, plain] = await both((items, crop) => [boxOf(items[0], crop)], (ed) => ed.set([erasing(1, 14, 31, 54, 10)]));
    expect(same(a, b)).toBe(true);
    // And as if neither secret was ever there: the same as erasing the plain picture.
    expect(same(a, plain)).toBe(true);
  });

  it("moved, resized, undone and redone", async () => {
    const steps = (ed: ReturnType<typeof editor>) => {
      const history = new History<Item[]>();
      ed.set([erasing(1, 14, 31, 54, 10)]);
      history.record(ed.items);
      ed.set([movedWithin(ed.items[0], 81.6, 33.2, 180, 120, () => 0)]);
      history.record(ed.items);
      ed.set([settled(resized(ed.items[0], 4, { x: 160.4, y: 75.3 }))]);
      ed.set(history.undo(ed.items)!);
      ed.set(history.redo(ed.items)!);
      history.record(ed.items);
      ed.set([settled(resized(ed.items[0], 4, { x: 170, y: 78 }))]);
      // The undo history holds the objects alone: no pixels of the picture, of a patch or of a box.
      const kept = JSON.stringify(history);
      expect(kept).not.toMatch(/"data"|\[(?:\d+,){64}/);
      expect(kept.length).toBeLessThan(2_000);
    };
    const [a, b] = await both((items, crop) => [boxOf(items[0], crop)], steps);
    expect(same(a, b)).toBe(true);
    // Undo back to the first box: the same holds there.
    const back = (ed: ReturnType<typeof editor>) => {
      const history = new History<Item[]>();
      ed.set([erasing(1, 14, 31, 54, 10)]);
      history.record(ed.items);
      ed.set([moved(ed.items[0], 80, 30)]);
      ed.set(history.undo(ed.items)!);
    };
    const [c, d] = await both((items, crop) => [boxOf(items[0], crop)], back);
    expect(same(c, d)).toBe(true);
  });

  it("after a crop", async () => {
    const steps = (ed: ReturnType<typeof editor>) => {
      ed.set([erasing(1, 94, 63, 64, 11)]);
      const cut = cropBy(ed.crop, { x: 40.4, y: 20.2, w: 130, h: 90 }, 180, 120)!;
      ed.set(ed.items.map((i) => moved(i, cut.dx, cut.dy)), cut.crop);
    };
    const [a, b] = await both((items, crop) => [boxOf(items[0], crop)], steps);
    expect(same(a, b)).toBe(true);
  });

  it("two touch-ups that would read each other's boxes: neither box's content survives, in either order", async () => {
    for (const order of [0, 1]) {
      const pair = [erasing(1, 14, 31, 54, 10), erasing(2, 70, 31, 30, 10, "smooth")];
      const [a, b] = await both((items, crop) => items.map((i) => boxOf(i, crop)), (ed) => ed.set(order === 0 ? pair : [pair[1], pair[0]]));
      expect(same(a, b), `order ${order}`).toBe(true);
    }
    // A Replace text's erased area beside an erase, too.
    const r = { id: 3, kind: "retext", area: { x: 72, y: 31, w: 40, h: 10 }, mode: "lines", text: "", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: 74, right: 110, baseline: 40, cap: 7, strokeQ: 8000 }, dx: 0, dy: 0, at: { x: 74, y: 40 }, ink: { x: 74, y: 33, w: 4, h: 8 }, style } as Item;
    const [c, d] = await both(() => [{ x: 14, y: 31, w: 54, h: 10 }, { x: 72, y: 31, w: 40, h: 10 }], (ed) => ed.set([erasing(1, 14, 31, 54, 10), r]));
    expect(same(c, d)).toBe(true);
  });
});

describe("an erase and the hiding", () => {
  /** A picture with a secret in an area, and the same picture with that area as Obfuscate shows it (pixelated): the same once hidden. */
  function hiddenPair(area: Rect): [Pic, Pic] {
    const a = secretIn(screenshot(), [area], 5);
    const b = { ...a, data: new Uint8ClampedArray(a.data) };
    const part = new Uint8ClampedArray(area.w * area.h * 4);
    for (let y = 0; y < area.h; y++) part.set(a.data.subarray(((area.y + y) * a.width + area.x) * 4, ((area.y + y) * a.width + area.x + area.w) * 4), y * area.w * 4);
    hideArea(part, area.w, area.h, "pixelate", a.width, a.height);
    for (let y = 0; y < area.h; y++) b.data.set(part.subarray(y * area.w * 4, (y + 1) * area.w * 4), ((area.y + y) * a.width + area.x) * 4);
    return [a, b];
  }

  it("an erase beside or over an Obfuscate area reads it only as hidden: nothing hidden shows through", async () => {
    const area = { x: 60, y: 28, w: 48, h: 32 };
    const [a, b] = hiddenPair(area);
    const obf: Item = { id: 1, kind: "obfuscate", ...area, mode: "pixelate", style };
    for (const box of [erasing(2, 30, 40, 28, 12), erasing(2, 80, 40, 50, 12)]) {
      for (const items of [[obf, box], [box, obf]]) {
        const ea = editor(a);
        const eb = editor(b);
        ea.set(items);
        eb.set(items);
        expect(same((await ea.flatten()).px, (await eb.flatten()).px), JSON.stringify(box)).toBe(true);
      }
    }
  });

  it("the hiding hides what the touch-ups made under it, over or under it in the list alike", async () => {
    const p = screenshot();
    const obf: Item = { id: 1, kind: "obfuscate", x: 40, y: 20, w: 60, h: 40, mode: "blur", style };
    const e = erasing(2, 14, 31, 54, 10);
    const over = editor(p);
    over.set([e, obf]);
    const under = editor(p);
    under.set([obf, e]);
    const o = (await over.flatten()).px;
    expect(same(o, (await under.flatten()).px)).toBe(true);
    // The hidden area: the plain picture with the touch-up's patch and every block it reaches made neutral,
    // hidden; the patch put in; all of it hidden again.
    const part = new Uint8ClampedArray(60 * 40 * 4);
    for (let y = 0; y < 40; y++) part.set(p.data.subarray(((20 + y) * 180 + 40) * 4, ((20 + y) * 180 + 100) * 4), y * 60 * 4);
    const cover = blocksOver({ x: 40, y: 20, w: 60, h: 40 }, { x: 12, y: 29, w: 58, h: 14 }, 180, 120)!;
    for (let y = cover.y; y < cover.y + cover.h; y++) for (let x = cover.x; x < cover.x + cover.w; x++) part.set(TOUCH_NEUTRAL, ((y - 20) * 60 + (x - 40)) * 4);
    hideArea(part, 60, 40, "blur", 180, 120);
    const [q] = over.puts() as unknown as { image: { data: Uint8ClampedArray; width: number }; x: number; y: number; dx: number; dy: number; dw: number; dh: number }[];
    for (let y = q.y + q.dy; y < q.y + q.dy + q.dh; y++) {
      for (let x = q.x + q.dx; x < q.x + q.dx + q.dw; x++) {
        if (x < 40 || x >= 100 || y < 20 || y >= 60) continue;
        part.set(q.image.data.subarray(((y - q.y) * q.image.width + (x - q.x)) * 4, ((y - q.y) * q.image.width + (x - q.x)) * 4 + 4), ((y - 20) * 60 + (x - 40)) * 4);
      }
    }
    hideArea(part, 60, 40, "blur", 180, 120);
    for (let y = 0; y < 40; y++) expect(Array.from(o.subarray(((20 + y) * 180 + 40) * 4, ((20 + y) * 180 + 100) * 4)), `row ${y}`).toEqual(Array.from(part.subarray(y * 60 * 4, (y + 1) * 60 * 4)));
  });
});

describe("a touch-up is part of the picture", () => {
  it("is put before every annotation, so an arrow drawn across it (before or after it in the list) stays an arrow", async () => {
    const arrow: Item = { id: 1, kind: "arrow", x1: 5, y1: 5, x2: 90, y2: 60, style: { ...style, shadow: false } };
    for (const items of [[arrow, erasing(2, 14, 31, 54, 10)], [erasing(2, 14, 31, 54, 10), arrow]]) {
      const ed = editor(screenshot());
      ed.set(items);
      const { calls } = await ed.flatten();
      expect(calls.indexOf("put")).toBeGreaterThan(calls.indexOf("picture"));
      expect(calls.indexOf("put")).toBeLessThan(calls.indexOf("stroke"));
    }
  });

  it("a crop away from the touch-ups cuts the same pixels as flattening first and cutting after", async () => {
    // Plain areas (a busy one's grain is seeded from the patch's place on the picture, which a crop moves).
    const items = [erasing(1, 110, 46, 40, 8), erasing(2, 100, 86, 50, 10, "smooth"), { id: 3, kind: "obfuscate", x: 120, y: 80, w: 30, h: 20, mode: "pixelate", style } as Item];
    const whole = editor(screenshot());
    whole.set(items);
    const full = (await whole.flatten()).px;
    // The touch-ups' work areas lie inside the crop, and the picture is plain (no grain): the same pixels.
    const cut = cropBy(whole.crop, { x: 5, y: 5, w: 170, h: 110 }, 180, 120)!;
    const cropped = editor(screenshot());
    cropped.set(items);
    cropped.set(items.map((i) => moved(i, cut.dx, cut.dy)), cut.crop);
    const part = (await cropped.flatten()).px;
    expect(whole.busy()).toBe(false);
    const c = cut.crop;
    for (let y = 0; y < c.h; y++) expect(same(part.subarray(y * c.w * 4, (y + 1) * c.w * 4), full.subarray(((c.y + y) * 180 + c.x) * 4, ((c.y + y) * 180 + c.x + c.w) * 4)), `row ${y}`).toBe(true);
  });
});

/** The pair of pictures that differ only inside `boxes`, and the flattened result of the same edits on each. */
async function pair(boxes: Rect[], edits: (ed: ReturnType<typeof editor>) => void | Promise<void>, seedB = 2, size: [number, number] = [180, 120], paddedMax?: number): Promise<[Uint8ClampedArray, Uint8ClampedArray]> {
  const a = editor(secretIn(screenshot(...size), boxes, 1), { paddedMax });
  const b = editor(secretIn(screenshot(...size), boxes, seedB), { paddedMax });
  await edits(a);
  await edits(b);
  return [(await a.flatten()).px, (await b.flatten()).px];
}

describe("nothing inside a touch-up reaches a hidden area, nor through one (P1)", () => {
  const box = { x: 70, y: 46, w: 40, h: 12 };
  const e = (b: Rect = box, id = 2) => erasing(id, b.x, b.y, b.w, b.h);
  const obf = (x: number, y: number, w: number, h: number, mode: "pixelate" | "blur"): Item => ({ id: 1, kind: "obfuscate", x, y, w, h, mode, style });
  for (const mode of ["pixelate", "blur"] as const) {
    const cases: [string, Item][] = [
      ["partly over the erase", obf(90, 30, 60, 40, mode)],
      ["containing it", obf(40, 20, 110, 70, mode)],
      ["partly under the erase (erase reaching into it)", obf(20, 50, 60, 40, mode)],
    ];
    for (const [what, o] of cases) {
      it(`${mode}, an Obfuscate area ${what}, either first: the same bytes whatever was in the box (blocks of 8 and 15, and the region given alone)`, async () => {
        for (const [size, paddedMax] of [[[180, 120], undefined], [[900, 600], undefined], [[180, 120], 0]] as [[number, number], number | undefined][]) {
          for (const items of [[o, e()], [e(), o]]) {
            const [a, b] = await pair([box], (ed) => ed.set(items), 2, size, paddedMax);
            expect(same(a, b), JSON.stringify([size, paddedMax, items.map((i) => i.kind)])).toBe(true);
          }
        }
      });
    }
  }

  it("two erases inside one Obfuscate area, apart (not filled together): a secret in one changes nothing of the other nor of the picture", async () => {
    const A = { x: 20, y: 46, w: 30, h: 12 };
    const B = { x: 110, y: 46, w: 30, h: 12 };
    for (const mode of ["pixelate", "blur"] as const) {
      const items = [obf(10, 30, 160, 60, mode), e(A, 2), e(B, 3)];
      const [a, b] = await pair([B], (ed) => ed.set(items));
      expect(same(a, b), mode).toBe(true);
    }
  });

  it("after the Obfuscate area is moved, resized or deleted", async () => {
    const o = obf(90, 30, 60, 40, "pixelate");
    for (const next of [[moved(o, -25, 8), e()], [settled(resized(o, 4, { x: 175, y: 95 })), e()], [e()]] as Item[][]) {
      const [a, b] = await pair([box], (ed) => {
        ed.set([o, e()]);
        ed.set(next);
      });
      expect(same(a, b)).toBe(true);
    }
  });
});

describe("what a crop removed never reaches the saved picture (P2)", () => {
  // The crop keeps 30..150 by 20..100 of the 180 x 120 picture; everything outside it differs between the two.
  const crop = { x: 30, y: 20, w: 120, h: 80 };
  const outside = [{ x: 0, y: 0, w: 180, h: 20 }, { x: 0, y: 100, w: 180, h: 20 }, { x: 0, y: 20, w: 30, h: 80 }, { x: 150, y: 20, w: 30, h: 80 }];
  const atEdges = (): Item[] => [erasing(1, 0, 10, 20, 8), erasing(2, 100, 30, 20, 8), erasing(3, 40, 0, 20, 6), erasing(4, 40, 74, 20, 6)];
  const retextAtEdge: Item = { id: 5, kind: "retext", area: { x: 0, y: 50, w: 24, h: 10 }, mode: "lines", text: "", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: 1, right: 20, baseline: 58, cap: 7, strokeQ: 8000 }, dx: 0, dy: 0, at: { x: 1, y: 58 }, ink: { x: 1, y: 51, w: 4, h: 8 }, style } as Item;

  it("touch-ups at every edge of an applied crop, the crop applied before them or after them", async () => {
    for (const order of ["crop first", "touch-ups first"]) {
      const [a, b] = await pair(outside, (ed) => {
        const shown = [...atEdges(), retextAtEdge];
        if (order === "crop first") {
          ed.set([], crop);
          ed.set(shown);
        } else {
          ed.set(shown.map((i) => moved(i, crop.x, crop.y)));
          ed.set(shown, crop);
        }
      });
      expect(same(a, b), order).toBe(true);
    }
  });

  it("a Replace text reading at the crop's edge reads nothing past it", async () => {
    const a = editor(secretIn(screenshot(), outside, 1));
    const b = editor(secretIn(screenshot(), outside, 2));
    for (const ed of [a, b]) ed.set([], crop);
    const box = { x: 0, y: 12, w: 40, h: 12 };
    expect(await a.read(box)).toEqual(await b.read(box));
  });

  it("an undone crop fills from the whole picture again", async () => {
    const plain = editor(screenshot());
    plain.set([erasing(1, 40, 30, 20, 8)]);
    const undone = editor(screenshot());
    undone.set([erasing(1, 40, 30, 20, 8)]);
    undone.set([erasing(1, 10, 10, 20, 8)], crop);
    undone.set([erasing(1, 40, 30, 20, 8)], { x: 0, y: 0, w: 180, h: 120 });
    expect(same((await plain.flatten()).px, (await undone.flatten()).px)).toBe(true);
  });
});

describe("a reading never reads what an earlier touch-up removed (round 2, M1)", () => {
  /** A white picture with a "word" (glyphs) to read at 115..., and a secret word under an earlier erase at 20..., its colour and length the secret. */
  function words(colour: [number, number, number, number], secret: string): Pic {
    const p = blank(300, 120, [255, 255, 255, 255]);
    const m = new Mask4(300, 120);
    glyphs(m, "TILE", 115 * 4, 56 * 4, 64, 6);
    m.paintOn(p, [26, 32, 44, 255]);
    const s = new Mask4(300, 120);
    glyphs(s, secret, 20 * 4, 56 * 4, 64, 8);
    s.paintOn(p, colour);
    return p;
  }
  const A = () => words([200, 20, 20, 255], "HELLO");
  const B = () => words([20, 20, 200, 255], "HI");
  const erase = erasing(1, 18, 36, 92, 24);
  const earlierText: Item = { id: 1, kind: "retext", area: { x: 18, y: 36, w: 92, h: 24 }, mode: "lines", text: "x", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: 20, right: 60, baseline: 56, cap: 16, strokeQ: 8000 }, dx: 0, dy: 0, at: { x: 20, y: 56 }, ink: { x: 20, y: 40, w: 4, h: 16 }, style } as Item;

  for (const [what, earlier] of [["an erase", erase], ["an earlier Replace text's area", earlierText]] as const) {
    for (const [where, box, crop] of [
      ["over the erased word", { x: 16, y: 34, w: 96, h: 28 }, null],
      ["straddling it and its neighbour", { x: 90, y: 34, w: 90, h: 28 }, null],
      ["with only its ring touching it", { x: 113, y: 36, w: 66, h: 24 }, null],
      ["inside an applied crop, ring touching", { x: 103, y: 26, w: 66, h: 24 }, { x: 10, y: 10, w: 280, h: 100 }],
    ] as const) {
      it(`${what}, the reading box ${where}: the same answer whatever was erased`, async () => {
        const answers = [];
        for (const pic of [A(), B()]) {
          const ed = editor(pic);
          const c = crop ?? { x: 0, y: 0, w: 300, h: 120 };
          ed.set([moved(earlier, -c.x, -c.y)], c);
          answers.push(await ed.read(box));
        }
        expect(answers[0]).toEqual(answers[1]);
        if (where.startsWith("over") || where.startsWith("straddling")) expect(answers[0]).toEqual({ refused: "covered" });
      });
    }
  }
});

describe("nothing beyond what Obfuscate alone shows (round 2, m2)", () => {
  /** The picture with the pixels of every block cell of `area` reversed in order: the same block means, nothing else the same. */
  function permuted(p: Pic, area: Rect): Pic {
    const out = { ...p, data: new Uint8ClampedArray(p.data) };
    const b = blockSize(p.width, p.height);
    const cuts = (len: number) => {
      const n = Math.max(1, Math.floor(len / b));
      return Array.from({ length: n }, (_, i) => [i * b, i === n - 1 ? len : (i + 1) * b]);
    };
    for (const [y0, y1] of cuts(area.h)) for (const [x0, x1] of cuts(area.w)) {
      const cell: number[] = [];
      for (let y = y0; y < y1; y++) for (let x = x0; x < x1; x++) cell.push(((area.y + y) * p.width + area.x + x) * 4);
      const vals = cell.map((i) => p.data.slice(i, i + 4)).reverse();
      cell.forEach((i, k) => out.data.set(vals[k], i));
    }
    return out;
  }
  const area = { x: 60, y: 28, w: 48, h: 32 };
  for (const mode of ["pixelate", "blur"] as const) {
    it(`${mode}: an erase or a Replace text's area adjacent, over or inside, in both orders`, async () => {
      const obf: Item = { id: 1, kind: "obfuscate", ...area, mode, style };
      const retextArea = (r: Rect): Item => ({ id: 2, kind: "retext", area: r, mode: "lines", text: "", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: r.x, right: r.x + r.w, baseline: r.y + r.h, cap: 7, strokeQ: 8000 }, dx: 0, dy: 0, at: { x: r.x, y: r.y + r.h }, ink: { x: r.x, y: r.y, w: 4, h: 4 }, style }) as Item;
      const touches = [erasing(2, 30, 40, 28, 12), erasing(2, 90, 40, 40, 12), erasing(2, 70, 36, 20, 10), retextArea({ x: 90, y: 40, w: 40, h: 12 })];
      for (const size of [[180, 120], [900, 600]] as [number, number][]) {
        const a = secretIn(screenshot(...size), [area], 7);
        const b = permuted(a, area);
        for (const t of touches) {
          for (const items of [[obf, t], [t, obf]]) {
            const ea = editor(a);
            const eb = editor(b);
            ea.set(items);
            eb.set(items);
            expect(same((await ea.flatten()).px, (await eb.flatten()).px), JSON.stringify([size, t, items[0].kind])).toBe(true);
          }
        }
      }
    });
  }
});

describe("Replace text's new text and its area's fill (round 2, minors 4 and 6)", () => {
  const r = (over: Partial<Item> = {}): Item => ({ id: 3, kind: "retext", area: { x: 20, y: 20, w: 40, h: 12 }, mode: "lines", text: "New", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: 22, right: 58, baseline: 30, cap: 7, strokeQ: 8000 }, dx: 0, dy: 0, at: { x: 22, y: 30 }, ink: { x: 22, y: 22, w: 20, h: 9 }, style, ...over }) as Item;
  const texts = (items: Item[], failed: number[]) => {
    const out = pixelCtx(180, 120);
    renderPicture(out.ctx, screenshot() as unknown as CanvasImageSource, 180, 120, items, env, new ShadowCache(), null, { x: 0, y: 0, w: 180, h: 120 }, [], [{ x: 18, y: 18, w: 44, h: 16 }], new Set(), new Set(failed));
    return out.calls.filter((c) => c === "text").length;
  };
  it("drawn over the neutral patch while its fill is made; never over a failed one; drawn when its area was cropped away", () => {
    expect(texts([r()], [])).toBe(1);
    expect(texts([r()], [3])).toBe(0);
    expect(texts([r({ area: { x: -80, y: 20, w: 40, h: 12 } } as Partial<Item>)], [])).toBe(1);
  });
});

describe("the reviewers' further cases (round 3, minor 10)", () => {
  /** As in the M1 tests: a word to read at 115, a secret word (colour and length) at 20. */
  function words(colour: [number, number, number, number], secret: string): Pic {
    const p = blank(300, 120, [255, 255, 255, 255]);
    const m = new Mask4(300, 120);
    glyphs(m, "TILE", 115 * 4, 56 * 4, 64, 6);
    m.paintOn(p, [26, 32, 44, 255]);
    const s = new Mask4(300, 120);
    glyphs(s, secret, 20 * 4, 56 * 4, 64, 8);
    s.paintOn(p, colour);
    return p;
  }
  const A = () => words([200, 20, 20, 255], "HELLO");
  const B = () => words([20, 20, 200, 255], "HI");
  const placedText = (id: number, area: Rect): Item => ({ id, kind: "retext", area, mode: "lines", text: "Hey", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: area.x + 2, right: area.x + 40, baseline: area.y + area.h - 4, cap: 14, strokeQ: 8000 }, dx: 0, dy: 0, at: { x: area.x + 2, y: area.y + area.h - 4 }, ink: { x: area.x + 2, y: area.y + 2, w: 30, h: 14 }, style }) as Item;

  async function bothRead(items: Item[], box: Rect, crop?: Rect) {
    const out = [];
    for (const pic of [A(), B()]) {
      const ed = editor(pic);
      ed.set(items, crop ?? { x: 0, y: 0, w: 300, h: 120 });
      out.push(await ed.read(box));
    }
    return out;
  }
  async function bothFlat(items: Item[][], crops?: Rect[]) {
    const out = [];
    for (const pic of [A(), B()]) {
      const ed = editor(pic);
      items.forEach((it, i) => ed.set(it, crops?.[i] ?? ed.crop));
      out.push((await ed.flatten()).px);
    }
    return out;
  }

  it("a reading 1 or 2 pixels under an erase reads the text, the same whatever was erased (minor 7)", async () => {
    for (const x of [111, 110]) {
      const [a, b] = await bothRead([erasing(1, 18, 36, 92, 24)], { x, y: 36, w: 70, h: 24 });
      expect(a, String(x)).toEqual(b);
      expect((a as { found?: boolean }).found, String(x)).toBe(true);
    }
  });

  it("readings inside an Obfuscate area and among several erases", async () => {
    const obf: Item = { id: 7, kind: "obfuscate", x: 100, y: 20, w: 120, h: 60, mode: "blur", style };
    for (const items of [[erasing(1, 18, 36, 92, 24), obf], [erasing(1, 18, 36, 92, 24), erasing(2, 185, 36, 40, 24), erasing(3, 115, 64, 60, 10)]]) {
      const [a, b] = await bothRead(items, { x: 113, y: 36, w: 66, h: 24 });
      expect(a).toEqual(b);
    }
  });

  it("the other way round: a secret under a placed Replace text, then an erase or a reading beside it", async () => {
    const t = placedText(1, { x: 18, y: 36, w: 92, h: 24 });
    const [a, b] = await bothFlat([[t], [t, erasing(2, 112, 36, 30, 24)]]);
    expect(same(a, b)).toBe(true);
    const [c, d] = await bothRead([t], { x: 113, y: 36, w: 66, h: 24 });
    expect(c).toEqual(d);
  });

  it("secrets outside the crop with an Obfuscate crossing its edge; a smaller crop turning a job from the picture's own to the crop's", async () => {
    const outside = [{ x: 0, y: 0, w: 300, h: 10 }, { x: 0, y: 110, w: 300, h: 10 }, { x: 0, y: 10, w: 10, h: 100 }, { x: 290, y: 10, w: 10, h: 100 }];
    const crop = { x: 10, y: 10, w: 280, h: 100 };
    const obf: Item = { id: 7, kind: "obfuscate", x: -5, y: 20, w: 40, h: 40, mode: "pixelate", style };
    const [a, b] = await pair(outside, (ed) => ed.set([obf, erasing(1, 30, 30, 30, 10)], crop), 2, [300, 120]);
    expect(same(a, b)).toBe(true);
    // An erase well inside the first crop (the picture's own job), at the edge of a smaller one.
    const small = { x: 40, y: 20, w: 200, h: 80 };
    const inner = [{ x: 0, y: 0, w: 300, h: 20 }, { x: 0, y: 100, w: 300, h: 20 }, { x: 0, y: 20, w: 40, h: 80 }, { x: 240, y: 20, w: 60, h: 80 }];
    const [c, d] = await pair(inner, (ed) => {
      ed.set([erasing(1, 40, 30, 30, 10)], crop);
      ed.set([erasing(1, 10, 20, 30, 10)], small);
    }, 2, [300, 120]);
    expect(same(c, d)).toBe(true);
  });

  it("a crop undone and redone twice: the same bytes whatever was in the box, and as never cropped once undone", async () => {
    const box = { x: 100, y: 46, w: 40, h: 12 };
    const crop = { x: 20, y: 10, w: 140, h: 100 };
    const whole = { x: 0, y: 0, w: 180, h: 120 };
    const e0 = erasing(1, box.x, box.y, box.w, box.h);
    const steps = (ed: ReturnType<typeof editor>) => {
      for (let i = 0; i < 2; i++) {
        ed.set([moved(e0, -crop.x, -crop.y)], crop);
        ed.set([e0], whole);
      }
    };
    const [a, b] = await pair([box], steps);
    expect(same(a, b)).toBe(true);
    const never = editor(screenshot());
    never.set([e0]);
    const again = editor(screenshot());
    steps(again);
    expect(same((await never.flatten()).px, (await again.flatten()).px)).toBe(true);
  });

  it("a chain of three Obfuscate areas of mixed kinds, an erase reaching the first", async () => {
    const box = { x: 20, y: 46, w: 30, h: 12 };
    const chain: Item[] = [
      { id: 1, kind: "obfuscate", x: 40, y: 30, w: 40, h: 40, mode: "pixelate", style },
      { id: 2, kind: "obfuscate", x: 70, y: 40, w: 40, h: 40, mode: "blur", style },
      { id: 3, kind: "obfuscate", x: 100, y: 50, w: 40, h: 40, mode: "pixelate", style },
    ];
    for (const items of [[...chain, erasing(9, box.x, box.y, box.w, box.h)], [erasing(9, box.x, box.y, box.w, box.h), ...chain]]) {
      const [a, b] = await pair([box], (ed) => ed.set(items));
      expect(same(a, b)).toBe(true);
    }
  });
});
