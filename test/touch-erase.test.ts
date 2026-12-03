// The touch-up engine's Erase (src/touch/erase.ts, spec in src/touch/SPEC.md): exact on flat
// colour and linear gradients, lines carried through, boundaries kept straight, busy areas
// blended with grain and no streaks, every edge case answered without throwing, the same bytes
// every time, and a bounded amount of work. Pure logic: runs under both test configs (vitest.node.config.ts
// and vitest.cloudflare.config.ts), with the pictures of test/touch-pictures.ts drawn in memory.
import { describe, expect, it } from "vitest";
import { erase, eraseWithStats, HOW_ACROSS, HOW_BLENDED, HOW_DOWN, type Patch } from "../src/touch/erase.ts";
import { BAND, COARSE_MAX_PIXELS, COARSE_SWEEPS, PAD, REFINE_SWEEPS } from "../src/touch/constants.ts";
import { nextDraw, nextU32, seeded } from "../src/touch/random.ts";
import { blank, busyPicture, copyPic, eraseCases, paint, rect, type EraseCase, type Pic, type RGBA } from "./touch-pictures.ts";

const CASES = new Map(eraseCases().map((c) => [c.name, c] as const));
const get = (name: string): EraseCase => CASES.get(name)!;

/** Largest per-channel difference between the patch and the truth under it. */
function maxError(p: Patch, truth: Pic): number {
  let max = 0;
  for (let y = 0; y < p.h; y++) for (let x = 0; x < p.w; x++) for (let k = 0; k < 4; k++) max = Math.max(max, Math.abs(p.data[(y * p.w + x) * 4 + k] - truth.data[((p.y + y) * truth.width + p.x + x) * 4 + k]));
  return max;
}
const px = (p: Patch, x: number, y: number): number[] => [...p.data.subarray(((y - p.y) * p.w + (x - p.x)) * 4, ((y - p.y) * p.w + (x - p.x)) * 4 + 4)];

describe("erase: exact where the surroundings say exactly what is there", () => {
  it("a flat colour comes back exactly, in both modes", () => {
    const c = get("flat");
    for (const mode of ["lines", "smooth"] as const) expect(maxError(erase(c.picture, c.box, mode), c.truth), mode).toBe(0);
  });
  it("a gradient linear in integers comes back exactly, in both modes", () => {
    const c = get("gradient-exact");
    for (const mode of ["lines", "smooth"] as const) expect(maxError(erase(c.picture, c.box, mode), c.truth), mode).toBe(0);
  });
  it("a rounded (not quite linear) soft gradient comes back within 1 level over a large gap", () => {
    const c = get("gradient-soft");
    for (const mode of ["lines", "smooth"] as const) expect(maxError(erase(c.picture, c.box, mode), c.truth), mode).toBeLessThanOrEqual(1);
  });
  it("a flat colour at half opacity comes back exactly, alpha too", () => {
    const c = get("half-alpha");
    for (const mode of ["lines", "smooth"] as const) expect(maxError(erase(c.picture, c.box, mode), c.truth), mode).toBe(0);
  });
});

describe("erase: lines and boundaries", () => {
  it("table row lines cross the box unbroken in lines mode, and only the row lines are carried as lines", () => {
    const c = get("table-rows");
    const { patch, stats } = eraseWithStats(c.picture, c.box, "lines");
    expect(maxError(patch, c.truth)).toBe(0);
    expect(stats.across).toBeGreaterThan(0);
    expect(stats.noisy).toBe(false);
  });
  it("smooth mode does not carry the row lines: they fade inside the box", () => {
    const c = get("table-rows");
    const p = erase(c.picture, c.box, "smooth");
    const mid = c.box.x + (c.box.w >> 1);
    expect(px(p, mid, 19)).not.toEqual([226, 232, 240, 255]);
  });
  it("a horizontal boundary stays straight and sharp", () => {
    const c = get("boundary-h");
    expect(maxError(erase(c.picture, c.box, "lines"), c.truth)).toBe(0);
  });
  it("a vertical boundary stays straight and sharp (carried down the columns)", () => {
    const c = get("boundary-v");
    const { patch, stats } = eraseWithStats(c.picture, c.box, "lines");
    expect(maxError(patch, c.truth)).toBe(0);
    expect(stats.down).toBeGreaterThan(0);
  });
  it("two crossing 1-px lines both carry through: the line wins over the plain background around it", () => {
    const c = get("line-crossing");
    expect(maxError(erase(c.picture, c.box, "lines"), c.truth)).toBe(0);
  });
  it("a card's edge on a gradient continues across the box", () => {
    const c = get("card-edge");
    const p = erase(c.picture, c.box, "lines");
    for (let x = p.x; x < p.x + p.w; x++) expect(px(p, x, 14), `x ${x}`).toEqual([228, 230, 240, 255]);
    for (let x = p.x; x < p.x + p.w; x++) expect(px(p, x, 15), `x ${x}`).toEqual([255, 255, 255, 255]);
  });
});

describe("erase: busy surroundings", () => {
  it("noise switches line-following off and blends everything, with grain", () => {
    const c = get("noise");
    const { stats } = eraseWithStats(c.picture, c.box, "lines");
    expect(stats.noisy).toBe(true);
    expect(stats.across + stats.down).toBe(0);
    expect(stats.grain).toBe(true);
    expect(stats.noiseBin).toBeGreaterThanOrEqual(2);
  });
  it("the grain has a spread like the surroundings' and makes no streaks along rows or columns", () => {
    const c = get("noise");
    const p = erase(c.picture, c.box, "lines");
    // Spread of green across the patch, and the mean spread inside single rows and single columns.
    const g = (x: number, y: number) => p.data[(y * p.w + x) * 4 + 1];
    const spread = (vals: number[]) => {
      const m = vals.reduce((a, b) => a + b, 0) / vals.length;
      return Math.sqrt(vals.reduce((a, b) => a + (b - m) ** 2, 0) / vals.length);
    };
    const rows: number[] = [], cols: number[] = [];
    for (let y = 0; y < p.h; y++) rows.push(spread(Array.from({ length: p.w }, (_, x) => g(x, y))));
    for (let x = 0; x < p.w; x++) cols.push(spread(Array.from({ length: p.h }, (_, y) => g(x, y))));
    const inRows = rows.reduce((a, b) => a + b, 0) / rows.length, inCols = cols.reduce((a, b) => a + b, 0) / cols.length;
    expect(inRows).toBeGreaterThan(2);
    expect(inCols).toBeGreaterThan(2);
    // A streak is a row (or column) far smoother than the other direction.
    expect(inRows / inCols).toBeGreaterThan(0.5);
    expect(inRows / inCols).toBeLessThan(2);
  });
  it("plain screenshot surroundings measure no noise and get no grain", () => {
    for (const name of ["flat", "table-rows", "gradient-soft", "card-edge"]) expect(eraseWithStats(get(name).picture, get(name).box, "smooth").stats.grain, name).toBe(false);
  });
});

describe("erase: edge cases", () => {
  it("the patch is the box grown by PAD, clipped to the picture", () => {
    const c = get("flat");
    const p = erase(c.picture, c.box, "lines");
    expect([p.x, p.y, p.w, p.h]).toEqual([c.box.x - PAD, c.box.y - PAD, c.box.w + 2 * PAD, c.box.h + 2 * PAD]);
    expect(p.data.length).toBe(p.w * p.h * 4);
    expect(p.data).toBeInstanceOf(Uint8ClampedArray);
  });
  it("boxes crossing the right and bottom, or the left and top, edges are clipped and filled from what is inside", () => {
    for (const name of ["edge-right", "edge-left"]) {
      const c = get(name);
      for (const mode of ["lines", "smooth"] as const) {
        const p = erase(c.picture, c.box, mode);
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(p.x + p.w).toBeLessThanOrEqual(c.picture.width);
        expect(p.y + p.h).toBeLessThanOrEqual(c.picture.height);
        // The surroundings are a gradient (3 levels a column, 2 a row). With nothing beyond the picture's
        // edge the fill holds the last known value there (no extrapolation), so the error grows
        // toward that edge by at most the gradient's step times the distance from the band read.
        expect(maxError(p, c.truth), `${name} ${mode}`).toBeLessThanOrEqual(3 * (p.w + BAND));
      }
    }
  });
  it("a 1-pixel box is grown to 5 x 5 and the line through it is carried", () => {
    const c = get("one-pixel");
    const p = erase(c.picture, c.box, "lines");
    expect([p.w, p.h]).toEqual([1 + 2 * PAD, 1 + 2 * PAD]);
    expect(maxError(p, c.truth)).toBe(0);
  });
  it("a box covering the whole picture answers a fully transparent patch of the whole picture", () => {
    const c = get("whole");
    for (const mode of ["lines", "smooth"] as const) {
      const p = erase(c.picture, c.box, mode);
      expect([p.x, p.y, p.w, p.h]).toEqual([0, 0, 12, 10]);
      expect(p.data.every((v) => v === 0)).toBe(true);
    }
  });
  it("a box outside the picture, empty, or not a number answers an empty patch", () => {
    const pic = get("flat").picture;
    for (const box of [{ x: 100, y: 100, w: 5, h: 5 }, { x: -50, y: 5, w: 10, h: 5 }, { x: 5, y: 5, w: 0, h: 5 }, { x: 5, y: 5, w: 5, h: 0 }, { x: Number.NaN, y: 5, w: 5, h: 5 }, { x: 5, y: 5, w: Number.POSITIVE_INFINITY, h: 5 }]) {
      const p = erase(pic, box, "lines");
      expect(p.w * p.h, JSON.stringify(box)).toBe(0);
      expect(p.data.length).toBe(0);
    }
  });
  it("a picture whose data is too short, or whose size is not a positive integer, answers an empty patch", () => {
    expect(erase({ data: new Uint8Array(10), width: 4, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }, "lines").w).toBe(0);
    expect(erase({ data: new Uint8Array(64), width: 4.5, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }, "lines").w).toBe(0);
    expect(erase({ data: new Uint8Array(0), width: 0, height: 0 }, { x: 0, y: 0, w: 2, h: 2 }, "lines").w).toBe(0);
  });
  it("a box with a negative width or height (dragged up or left) is the same as the box it spans", () => {
    const c = get("flat"), b = c.box;
    expect(erase(c.picture, { x: b.x + b.w, y: b.y + b.h, w: -b.w, h: -b.h }, "lines")).toEqual(erase(c.picture, b, "lines"));
  });
  it("fractional box edges round outward", () => {
    const c = get("flat");
    const p = erase(c.picture, { x: 14.6, y: 10.2, w: 3.1, h: 2.9 }, "lines");
    expect([p.x, p.y, p.w, p.h]).toEqual([14 - PAD, 10 - PAD, 18 - 14 + 2 * PAD, 14 - 10 + 2 * PAD]);
  });
  it("a fully transparent picture stays fully transparent where the blob was", () => {
    const c = get("transparent");
    for (const mode of ["lines", "smooth"] as const) expect(erase(c.picture, c.box, mode).data.every((v) => v === 0), mode).toBe(true);
  });
  it("alpha is filled from the surroundings too: opaque on the opaque side, transparent on the transparent side, colour kept", () => {
    const c = get("alpha-boundary");
    for (const mode of ["lines", "smooth"] as const) {
      const p = erase(c.picture, c.box, mode);
      if (mode === "lines") {
        // Carried down the columns: exact on both sides of the edge.
        expect(maxError(p, c.truth)).toBe(0);
      } else {
        // Blended: mostly opaque near the opaque side, mostly transparent near the other.
        expect(px(p, p.x, p.y + 3)[3]).toBeGreaterThanOrEqual(200);
        expect(px(p, p.x + p.w - 1, p.y + 3)[3]).toBeLessThanOrEqual(60);
      }
      // Wherever any alpha remains, the colour is the opaque side's (no darkening toward the transparent black).
      for (let i = 0; i < p.w * p.h; i++) if (p.data[i * 4 + 3] >= 8) expect([p.data[i * 4], p.data[i * 4 + 1], p.data[i * 4 + 2]].map((v, k) => Math.abs(v - [40, 120, 200][k]) <= 3)).toEqual([true, true, true]);
    }
  });
  it("a picture one pixel tall or wide is handled", () => {
    const row = blank(30, 1, [10, 20, 30, 255]);
    paint(row, (x) => [10 + x, 20, 30, 255]);
    const p = erase(row, { x: 10, y: 0, w: 5, h: 1 }, "lines");
    expect([p.y, p.h]).toEqual([0, 1]);
    expect(maxError(p, row)).toBeLessThanOrEqual(1);
    const col = blank(1, 30, [10, 20, 30, 255]);
    expect(maxError(erase(col, { x: 0, y: 10, w: 1, h: 5 }, "smooth"), col)).toBe(0);
  });
});

describe("erase: determinism", () => {
  it("the same input gives the same bytes twice, for every case and mode", () => {
    for (const c of CASES.values()) for (const mode of c.modes) expect(erase(c.picture, c.box, mode).data, `${c.name} ${mode}`).toEqual(erase(c.picture, c.box, mode).data);
  });
  it("a Uint8Array and a Uint8ClampedArray with the same bytes give the same patch", () => {
    for (const c of CASES.values()) {
      const plain = { data: new Uint8Array(c.picture.data), width: c.picture.width, height: c.picture.height };
      for (const mode of c.modes) expect(erase(plain, c.box, mode), `${c.name} ${mode}`).toEqual(erase(c.picture, c.box, mode));
    }
  });
  it("the input picture is left untouched", () => {
    for (const c of CASES.values()) {
      const before = copyPic(c.picture);
      for (const mode of c.modes) erase(c.picture, c.box, mode);
      expect(c.picture.data, c.name).toEqual(before.data);
    }
  });
  it("what is inside the box never reaches the fill: changing it changes nothing", () => {
    for (const name of ["flat", "table-rows", "noise", "gradient-soft"]) {
      const c = get(name), other = copyPic(c.picture);
      rect(other, c.box.x - PAD, c.box.y - PAD, c.box.w + 2 * PAD, c.box.h + 2 * PAD, [0, 255, 0, 255] as RGBA);
      for (const mode of c.modes) expect(erase(other, c.box, mode), `${name} ${mode}`).toEqual(erase(c.picture, c.box, mode));
    }
  });
  it("the map of how each pixel was made covers the patch: across, down or blended", () => {
    const { patch, how } = eraseWithStats(get("line-crossing").picture, get("line-crossing").box, "lines");
    expect(how.length).toBe(patch.w * patch.h);
    expect([...new Set(how)].sort()).toEqual([HOW_ACROSS, HOW_DOWN].sort());
    expect(new Set(eraseWithStats(get("noise").picture, get("noise").box, "lines").how)).toEqual(new Set([HOW_BLENDED]));
  });
});

describe("the generator (SPEC.md section 7)", () => {
  it("gives the documented outputs", () => {
    const r = { state: 0 };
    expect([nextU32(r), nextU32(r), nextU32(r)]).toEqual([1144304738, 1416247, 958946056]);
    const s = seeded(10, 20, 30, 40);
    expect(s.state).toBe(2925490324);
    expect([nextDraw(s), nextDraw(s), nextDraw(s)]).toEqual([-87, -26, 171]);
  });
  it("draws stay within -510..510 and centre on 0", () => {
    const r = seeded(1, 2, 3, 4);
    let sum = 0, lo = 0, hi = 0;
    for (let i = 0; i < 20000; i++) { const d = nextDraw(r); sum += d; lo = Math.min(lo, d); hi = Math.max(hi, d); }
    expect(lo).toBeGreaterThanOrEqual(-510);
    expect(hi).toBeLessThanOrEqual(510);
    expect(Math.abs(sum / 20000)).toBeLessThan(5);
  });
});

describe("erase: work budget", () => {
  /** The documented ceiling: the coarsest level's sweeps, plus each finer level's, over at most twice the patch's unknown pixels, twice over if a line conflict needs a trial fill. */
  const ceiling = (unknown: number) => 2 * (COARSE_SWEEPS * COARSE_MAX_PIXELS + REFINE_SWEEPS * 2 * unknown);

  it("a large box stays within the documented number of pixel updates", () => {
    const pic = busyPicture(420, 300, 7);
    for (const mode of ["lines", "smooth"] as const) {
      const { stats } = eraseWithStats(pic, { x: 10, y: 10, w: 400, h: 280 }, mode);
      expect(stats.unknown).toBe((400 + 2 * PAD) * (280 + 2 * PAD));
      expect(stats.updates).toBeLessThanOrEqual(ceiling(stats.unknown));
      expect(stats.levels).toBeGreaterThan(1);
    }
  });
  it("a calm large box with lines stays within the ceiling too", () => {
    const pic = blank(400, 300, [245, 247, 250, 255]);
    for (let y = 10; y < 300; y += 23) rect(pic, 0, y, 400, 1, [226, 232, 240, 255]);
    rect(pic, 200, 0, 1, 300, [226, 232, 240, 255]);
    const { stats } = eraseWithStats(pic, { x: 20, y: 20, w: 360, h: 260 }, "lines");
    expect(stats.updates).toBeLessThanOrEqual(ceiling(stats.unknown));
  });
  it("the work area is the patch plus a BAND-pixel ring, whatever the picture's size", () => {
    const box = { x: 50, y: 40, w: 30, h: 20 };
    const small = eraseWithStats(busyPicture(200, 150, 1), box, "lines").stats;
    const large = eraseWithStats(busyPicture(1600, 1200, 1), box, "lines").stats;
    expect([small.workWidth, small.workHeight]).toEqual([30 + 2 * PAD + 2 * BAND, 20 + 2 * PAD + 2 * BAND]);
    expect([large.workWidth, large.workHeight]).toEqual([small.workWidth, small.workHeight]);
  });
  it("a long thin box is coarsened along its long side only and stays bounded", () => {
    const pic = blank(2000, 12, [200, 200, 200, 255]);
    paint(pic, (x) => [100 + (x % 50), 150, 200, 255]);
    const { stats } = eraseWithStats(pic, { x: 2, y: 4, w: 1990, h: 3 }, "smooth");
    expect(stats.levels).toBeGreaterThan(1);
    expect(stats.updates).toBeLessThanOrEqual(ceiling(stats.unknown));
  });
});
