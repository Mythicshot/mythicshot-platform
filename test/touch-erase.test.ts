// The touch-up engine's Erase (src/touch/erase.ts, spec in src/touch/SPEC.md): exact on flat
// colour and linear gradients, lines carried through, boundaries kept straight, busy areas
// blended with grain and no streaks, every edge case answered without throwing, the thresholds
// exactly where the spec puts them, nothing inside the box reaching the result, the same bytes
// every time, and a bounded amount of work. Pure logic: runs under both test configs, with the
// pictures of test/touch-pictures.ts drawn in memory.
import { describe, expect, it } from "vitest";
import { erase, eraseWithStats, HOW_ACROSS, HOW_BLENDED, HOW_DOWN, type Box, type Patch } from "../src/touch/erase.ts";
import { BAND, COARSE_MAX_PIXELS, COARSE_SWEEPS, ERASE_MAX_WORK_PIXELS, FIXED_ONE, PAD, REFINE_SWEEPS } from "../src/touch/constants.ts";
import { nextDraw, nextU32, seeded } from "../src/touch/random.ts";
import { blank, busyPicture, copyPic, eraseCases, rect, type EraseCase, type Pic } from "./touch-pictures.ts";

const CASES = new Map(eraseCases().map((c) => [c.name, c] as const));
const get = (name: string): EraseCase => CASES.get(name)!;
const MODES = ["lines", "smooth"] as const;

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
    for (const mode of MODES) expect(maxError(erase(c.picture, c.box, mode), c.truth), mode).toBe(0);
  });
  it("a gradient linear in integers comes back exactly, in both modes", () => {
    const c = get("gradient-exact");
    for (const mode of MODES) expect(maxError(erase(c.picture, c.box, mode), c.truth), mode).toBe(0);
  });
  it("a rounded (not quite linear) soft gradient comes back within 1 level over a large gap", () => {
    const c = get("gradient-soft");
    for (const mode of MODES) expect(maxError(erase(c.picture, c.box, mode), c.truth), mode).toBeLessThanOrEqual(1);
  });
  it("a flat colour at half opacity comes back exactly, alpha too", () => {
    const c = get("half-alpha");
    for (const mode of MODES) expect(maxError(erase(c.picture, c.box, mode), c.truth), mode).toBe(0);
  });
});

describe("erase: lines and boundaries", () => {
  it("table row lines cross the box unbroken in lines mode", () => {
    const c = get("table-rows");
    const { patch, stats } = eraseWithStats(c.picture, c.box, "lines");
    expect(maxError(patch, c.truth)).toBe(0);
    expect(stats.across).toBeGreaterThan(0);
    expect(stats.noisy).toBe(false);
  });
  it("smooth mode does not carry the row lines: they fade inside the box", () => {
    const c = get("table-rows");
    const p = erase(c.picture, c.box, "smooth");
    expect(px(p, c.box.x + (c.box.w >> 1), 19)).not.toEqual([226, 232, 240, 255]);
  });
  it("a horizontal boundary stays straight and sharp", () => {
    expect(maxError(erase(get("boundary-h").picture, get("boundary-h").box, "lines"), get("boundary-h").truth)).toBe(0);
  });
  it("a vertical boundary stays straight and sharp (carried down the columns)", () => {
    const c = get("boundary-v");
    const { patch, stats } = eraseWithStats(c.picture, c.box, "lines");
    expect(maxError(patch, c.truth)).toBe(0);
    expect(stats.down).toBeGreaterThan(0);
  });
  it("two crossing 1-px lines both carry through: the line wins over the plain background around it", () => {
    expect(maxError(erase(get("line-crossing").picture, get("line-crossing").box, "lines"), get("line-crossing").truth)).toBe(0);
  });
  it("a card's edge on a gradient continues across the box", () => {
    const p = erase(get("card-edge").picture, get("card-edge").box, "lines");
    for (let x = p.x; x < p.x + p.w; x++) expect(px(p, x, 14), `x ${x}`).toEqual([228, 230, 240, 255]);
    for (let x = p.x; x < p.x + p.w; x++) expect(px(p, x, 15), `x ${x}`).toEqual([255, 255, 255, 255]);
  });
});

describe("erase: the thresholds sit exactly where the spec puts them", () => {
  const st = (name: string) => eraseWithStats(get(name).picture, get(name).box, "lines").stats;
  it("MATCH_TOLERANCE: sides 10 apart are carried, 11 apart are not", () => {
    expect(st("match-10").across).toBe(st("match-10").unknown);
    expect(st("match-11").across).toBe(0);
    expect(st("match-11").blended).toBe(st("match-11").unknown);
  });
  it("EVEN_TOLERANCE: a band pixel exactly 12 from the band's mean keeps it even; 12.25 does not", () => {
    expect(st("even-12").across).toBe(st("even-12").unknown);
    expect(st("even-13").across).toBe(0);
  });
  it("LINE_WINS_TOLERANCE: row and column 16 apart are averaged; 17 apart, the line that stands out wins", () => {
    const c16 = get("wins-16"), c17 = get("wins-17");
    expect(px(erase(c16.picture, c16.box, "lines"), 12, 12)).toEqual([108, 108, 108, 255]);
    expect(px(erase(c17.picture, c17.box, "lines"), 12, 12)).toEqual([117, 117, 117, 255]);
    expect(st("wins-16").sweeps).toBe(0); // no conflict, no trial fill
    expect(st("wins-17").sweeps).toBeGreaterThan(0);
  });
  it("a tie between row and column (dh = dv) goes to the row", () => {
    const c = get("tie"), { patch, how } = eraseWithStats(c.picture, c.box, "lines");
    expect(px(patch, 12, 12)).toEqual([200, 0, 100, 255]);
    expect(how[(12 - patch.y) * patch.w + (12 - patch.x)]).toBe(HOW_ACROSS);
  });
  it("a band of 1 pixel at the picture's edge counts as outside: the other side is carried flat", () => {
    const c = get("band-k1"), p = erase(c.picture, c.box, "lines");
    // Left band: x 17..14 of 100 + x, mean 115.5, floored in Q12; carried unchanged to the right edge.
    for (let x = p.x; x < p.x + p.w; x++) expect(px(p, x, 2), `x ${x}`).toEqual([116, 120, 140, 255]);
  });
  it("noise exactly at the first value of bin 2 is busy; just below it (bin 1) is calm", () => {
    expect([st("noise-bin2").noiseBin, st("noise-bin2").noisy, st("noise-bin2").grain]).toEqual([2, true, true]);
    expect([st("noise-bin1").noiseBin, st("noise-bin1").noisy, st("noise-bin1").across > 0]).toEqual([1, false, true]);
  });
  it("NOISE_MIN_SAMPLES: 15 ring samples count as calm, 16 are measured", () => {
    expect(st("samples-15").noiseBin).toBe(0);
    expect(st("samples-16").noiseBin).toBeGreaterThanOrEqual(2);
  });
});

describe("erase: busy surroundings", () => {
  it("noise switches line-following off and blends everything, with grain", () => {
    const { stats } = eraseWithStats(get("noise").picture, get("noise").box, "lines");
    expect(stats.noisy).toBe(true);
    expect(stats.across + stats.down).toBe(0);
    expect(stats.grain).toBe(true);
  });
  it("the grain has a spread like the surroundings' and makes no streaks along rows or columns", () => {
    const p = erase(get("noise").picture, get("noise").box, "lines");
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
    expect(inRows / inCols).toBeGreaterThan(0.5);
    expect(inRows / inCols).toBeLessThan(2);
  });
  it("plain screenshot surroundings measure no noise and get no grain", () => {
    for (const name of ["flat", "table-rows", "gradient-soft", "card-edge"]) expect(eraseWithStats(get(name).picture, get(name).box, "smooth").stats.grain, name).toBe(false);
  });
  it("grain on a patch fading to transparency: fully transparent pixels stay (0, 0, 0, 0), semi-transparent ones are grained", () => {
    const c = get("grain-alpha"), { patch, stats } = eraseWithStats(c.picture, c.box, "smooth");
    expect(stats.grain).toBe(true);
    let zero = 0, mid = 0;
    for (let i = 0; i < patch.w * patch.h; i++) {
      const a = patch.data[i * 4 + 3];
      if (a === 0) { zero++; expect([...patch.data.subarray(i * 4, i * 4 + 4)]).toEqual([0, 0, 0, 0]); } else if (a < 255) mid++;
    }
    expect(zero).toBeGreaterThan(0);
    expect(mid).toBeGreaterThan(0);
  });
});

describe("erase: the pyramid (work areas over COARSE_MAX_PIXELS)", () => {
  it("one, two and three coarser levels fill gradients within 1 level", () => {
    for (const [name, mode, levels] of [["pyramid-70", "lines", 2], ["pyramid-70", "smooth", 2], ["pyramid-150", "smooth", 3], ["pyramid-odd", "lines", 2]] as const) {
      const c = get(name), { patch, stats } = eraseWithStats(c.picture, c.box, mode);
      expect(stats.levels, name).toBe(levels);
      expect(maxError(patch, c.truth), `${name} ${mode}`).toBeLessThanOrEqual(1);
    }
  });
  it("odd sizes at every level: 129 x 65 halves to 65 x 33", () => {
    const { stats } = eraseWithStats(get("pyramid-odd").picture, get("pyramid-odd").box, "lines");
    expect([stats.workWidth, stats.workHeight]).toEqual([129, 65]);
  });
  it("a long thin strip coarsens and stays bounded", () => {
    const { stats } = eraseWithStats(get("strip-x").picture, get("strip-x").box, "smooth");
    expect(stats.levels).toBe(3);
  });
  it("the near-white strip's coarsest level sums more than 2^31 per channel (the spec's 64-bit step)", () => {
    const c = get("strip-white"), { stats } = eraseWithStats(c.picture, c.box, "smooth");
    // Every known value is at least 250 levels.
    expect(stats.coarseKnown * 250 * FIXED_ONE).toBeGreaterThan(2 ** 31);
  });
  it("no fixture reaches the solver's clamps: they are a safety net", () => {
    for (const c of CASES.values()) for (const mode of c.modes) expect(eraseWithStats(c.picture, c.box, mode).stats.clamped, `${c.name} ${mode}`).toBe(0);
  });
});

describe("erase: edge cases", () => {
  it("the patch is the box grown by PAD, clipped to the picture, straight alpha, reason ok", () => {
    const c = get("flat"), p = erase(c.picture, c.box, "lines");
    expect([p.x, p.y, p.w, p.h, p.reason]).toEqual([c.box.x - PAD, c.box.y - PAD, c.box.w + 2 * PAD, c.box.h + 2 * PAD, "ok"]);
    expect(p.data.length).toBe(p.w * p.h * 4);
    expect(p.data).toBeInstanceOf(Uint8ClampedArray);
  });
  it("boxes crossing one or two edges are clipped and filled from what is inside", () => {
    for (const name of ["edge-right", "edge-left", "clip-left", "clip-right", "clip-top", "clip-bottom"]) {
      const c = get(name);
      for (const mode of MODES) {
        const p = erase(c.picture, c.box, mode);
        expect(p.x).toBeGreaterThanOrEqual(0);
        expect(p.y).toBeGreaterThanOrEqual(0);
        expect(p.x + p.w).toBeLessThanOrEqual(c.picture.width);
        expect(p.y + p.h).toBeLessThanOrEqual(c.picture.height);
        // With nothing beyond the edge the fill holds the last known value (no extrapolation): the
        // error grows toward that edge by at most the gradient's step (3 a column) times the distance.
        expect(maxError(p, c.truth), `${name} ${mode}`).toBeLessThanOrEqual(3 * (p.w + BAND));
      }
    }
  });
  it("a 1-pixel box is grown to 5 x 5 and the line through it is carried", () => {
    const c = get("one-pixel"), p = erase(c.picture, c.box, "lines");
    expect([p.w, p.h]).toEqual([1 + 2 * PAD, 1 + 2 * PAD]);
    expect(maxError(p, c.truth)).toBe(0);
  });
  it("pictures 1 pixel tall or wide", () => {
    for (const name of ["picture-1px-tall", "picture-1px-wide"]) for (const mode of MODES) expect(maxError(erase(get(name).picture, get(name).box, mode), get(name).truth), `${name} ${mode}`).toBeLessThanOrEqual(1);
  });
  it("a box covering the whole picture: a fully transparent patch, reason no-surroundings, and no solve at all", () => {
    const c = get("whole");
    for (const mode of MODES) {
      const { patch, stats } = eraseWithStats(c.picture, c.box, mode);
      expect([patch.x, patch.y, patch.w, patch.h, patch.reason]).toEqual([0, 0, 12, 10, "no-surroundings"]);
      expect(patch.data.every((v) => v === 0)).toBe(true);
      expect(stats.updates).toBe(0);
    }
  });
  it("a box that does not touch the picture before growing is refused, even within PAD of an edge", () => {
    const pic = get("flat").picture;
    for (const box of [{ x: 40, y: 5, w: 1, h: 3 }, { x: -1, y: 5, w: 1, h: 3 }, { x: 5, y: 30, w: 3, h: 2 }, { x: 5, y: -2, w: 3, h: 2 }, { x: 100, y: 100, w: 5, h: 5 }, { x: 40.5, y: 5, w: -0.5, h: 3 }]) {
      const p = erase(pic, box, "lines");
      expect([p.w, p.h, p.data.length, p.reason], JSON.stringify(box)).toEqual([0, 0, 0, "outside"]);
    }
    // Touching by a fraction of a pixel is touching.
    expect(erase(pic, { x: 39.5, y: 5, w: 1, h: 3 }, "lines").reason).toBe("ok");
  });
  it("empty, non-numeric or missing input answers an empty patch, reason invalid, never throws", () => {
    const pic = get("flat").picture;
    const bad: unknown[][] = [
      [pic, { x: 5, y: 5, w: 0, h: 5 }], [pic, { x: 5, y: 5, w: 5, h: 0 }], [pic, { x: Number.NaN, y: 5, w: 5, h: 5 }], [pic, { x: 5, y: 5, w: Number.POSITIVE_INFINITY, h: 5 }],
      [pic, null], [pic, undefined], [null, { x: 1, y: 1, w: 2, h: 2 }], [undefined, { x: 1, y: 1, w: 2, h: 2 }], [pic, { x: "5", y: 5, w: 5, h: 5 }],
      [{ data: new Uint8Array(10), width: 4, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }], [{ data: new Uint8Array(64), width: 4.5, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }],
      [{ data: new Uint8Array(0), width: 0, height: 0 }, { x: 0, y: 0, w: 2, h: 2 }], [{ data: null, width: 4, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }], [{ width: 4, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }],
      // Only byte arrays (Uint8Array, Uint8ClampedArray) are pictures: a plain array, a string or a wider typed array is not.
      [{ data: new Array(64).fill(200), width: 4, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }], [{ data: new Uint16Array(64), width: 4, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }],
      [{ data: "x".repeat(64), width: 4, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }], [{ data: { length: 64 }, width: 4, height: 4 }, { x: 1, y: 1, w: 2, h: 2 }],
      // x + w == x in doubles (the width is lost to rounding): no box, not a 4-pixel-wide erase.
      [pic, { x: 14, y: 10, w: 1e-320, h: 9 }], [pic, { x: 14, y: 10, w: 9, h: -1e-320 }], [pic, { x: 1e17, y: 10, w: 1, h: 9 }],
    ];
    for (const [p, b] of bad) {
      const r = erase(p as Pic, b as Box, "lines");
      expect([r.w, r.h, r.reason], JSON.stringify(b)).toEqual([0, 0, "invalid"]);
    }
  });
  it("the refusal fixtures: large, invalid data and invalid boxes answer empty patches", () => {
    for (const [name, reason] of [["large", "large"], ["invalid-short-data", "invalid"], ["invalid-zero-width", "invalid"], ["invalid-absorbed-width", "invalid"]] as const) {
      const c = get(name), p = erase(c.picture, c.box, "lines");
      expect([p.x, p.y, p.w, p.h, p.data.length, p.reason], name).toEqual([0, 0, 0, 0, 0, reason]);
    }
    expect(get("large").generated).toBeDefined();
  });
  it("longer data is fine: rows are width x 4 bytes apart and trailing bytes are ignored", () => {
    const c = get("table-rows"), longer = new Uint8ClampedArray(c.picture.data.length + 7);
    longer.set(c.picture.data);
    longer.fill(99, c.picture.data.length);
    expect(erase({ data: longer, width: c.picture.width, height: c.picture.height }, c.box, "lines")).toEqual(erase(c.picture, c.box, "lines"));
  });
  it("a fake byte array (its own Symbol.toStringTag) or a false own length is invalid; width and height are read once", () => {
    const c = get("flat"), d = c.picture.data;
    const fake = { length: d.length, [Symbol.toStringTag]: "Uint8ClampedArray" } as unknown as Record<number, number>;
    for (let i = 0; i < d.length; i++) fake[i] = d[i];
    expect(erase({ data: fake as unknown as Uint8Array, width: c.picture.width, height: c.picture.height }, c.box, "lines").reason).toBe("invalid");
    const short = d.slice(0, 10);
    Object.defineProperty(short, "length", { value: d.length });
    expect(erase({ data: short, width: c.picture.width, height: c.picture.height }, c.box, "lines").reason).toBe("invalid");
    let reads = 0;
    const pic = { data: d, width: c.picture.width, get height() { reads++; return reads === 1 ? c.picture.height : c.picture.height * 50; } };
    expect(erase(pic as Pic, c.box, "lines")).toEqual(erase(c.picture, c.box, "lines"));
    expect(reads).toBe(1);
  });
  it("a negative width or height spans back from x or y, and a huge negative size keeps the box's edge", () => {
    const c = get("flat"), b = c.box;
    expect(erase(c.picture, { x: b.x + b.w, y: b.y + b.h, w: -b.w, h: -b.h }, "lines")).toEqual(erase(c.picture, b, "lines"));
    // lo = x + w, hi = x: the right edge is x itself, not (x + w) - w, which a huge w would lose to rounding.
    const p = erase(c.picture, { x: 12, y: 5, w: -1e17, h: 4 }, "lines");
    expect([p.x, p.x + p.w]).toEqual([0, 12 + PAD]);
  });
  it("fractional box edges round outward", () => {
    const p = erase(get("flat").picture, { x: 14.6, y: 10.2, w: 3.1, h: 2.9 }, "lines");
    expect([p.x, p.y, p.w, p.h]).toEqual([14 - PAD, 10 - PAD, 18 - 14 + 2 * PAD, 14 - 10 + 2 * PAD]);
  });
  it("a fully transparent picture stays fully transparent where the blob was", () => {
    for (const mode of MODES) expect(erase(get("transparent").picture, get("transparent").box, mode).data.every((v) => v === 0), mode).toBe(true);
  });
  it("alpha is filled from the surroundings too, and the colour is kept where alpha remains", () => {
    const c = get("alpha-boundary");
    expect(maxError(erase(c.picture, c.box, "lines"), c.truth)).toBe(0);
    const p = erase(c.picture, c.box, "smooth");
    expect(px(p, p.x, p.y + 3)[3]).toBeGreaterThanOrEqual(200);
    expect(px(p, p.x + p.w - 1, p.y + 3)[3]).toBeLessThanOrEqual(60);
    for (let i = 0; i < p.w * p.h; i++) if (p.data[i * 4 + 3] >= 8) expect([p.data[i * 4], p.data[i * 4 + 1], p.data[i * 4 + 2]].map((v, k) => Math.abs(v - [40, 120, 200][k]) <= 3)).toEqual([true, true, true]);
  });
  it("an unknown mode is treated as lines", () => {
    const c = get("table-rows");
    expect(erase(c.picture, c.box, "other" as never)).toEqual(erase(c.picture, c.box, "lines"));
  });
});

describe("erase: nothing inside the patch reaches the result", () => {
  /** Fills the patch's rectangle of a copy of the picture with seeded random bytes. */
  function scramble(pic: Pic, p: { x: number; y: number; w: number; h: number }, seed: number): Pic {
    const out = copyPic(pic), r = seeded(seed, p.x, p.w, p.h);
    for (let y = p.y; y < p.y + p.h; y++) for (let x = p.x; x < p.x + p.w; x++) {
      const u = nextU32(r);
      out.data.set([u & 255, (u >>> 8) & 255, (u >>> 16) & 255, u >>> 24], (y * pic.width + x) * 4);
    }
    return out;
  }
  const same = (pic: Pic, box: Box, mode: "lines" | "smooth", seed: number, label: string) => {
    const a = eraseWithStats(pic, box, mode);
    if (a.patch.w === 0) return;
    const b = eraseWithStats(scramble(pic, a.patch, seed), box, mode);
    expect(b.patch, label).toEqual(a.patch);
    expect(b.how, label).toEqual(a.how);
    expect(b.stats, label).toEqual(a.stats);
  };
  it("every case and mode: random bytes inside the patch change no byte, no how-map entry and no statistic", () => {
    let seed = 1;
    for (const c of CASES.values()) for (const mode of c.modes) same(c.picture, c.box, mode, seed++, `${c.name} ${mode}`);
  });
  it("random fractional, negative, clipped and partly-outside boxes (seeded) on several pictures", () => {
    const r = seeded(4, 5, 6, 7);
    const frac = (n: number) => (nextU32(r) % (n * 8)) / 8;
    let n = 0;
    for (const name of ["table-rows", "line-crossing", "noise", "gradient-soft", "alpha-boundary", "rounded-corner", "card-edge"]) {
      const pic = get(name).picture;
      for (let k = 0; k < 30; k++) {
        const w = (frac(24) + 0.125) * (nextU32(r) & 1 ? -1 : 1), h = (frac(24) + 0.125) * (nextU32(r) & 1 ? -1 : 1);
        const box = { x: frac(pic.width + 16) - 8, y: frac(pic.height + 16) - 8, w, h };
        for (const mode of MODES) { same(pic, box, mode, ++n, `${name} ${JSON.stringify(box)} ${mode}`); }
      }
    }
    expect(n).toBe(7 * 30 * 2);
  });
  it("control: changing one pixel just outside the patch does change the result (the comparison can fail)", () => {
    let changed = 0;
    for (const name of ["flat", "gradient-soft", "table-rows", "noise"]) {
      const c = get(name), a = erase(c.picture, c.box, "smooth"), other = copyPic(c.picture);
      const x = a.x - 1, y = a.y + (a.h >> 1);
      other.data.set([0, 255, 0, 255], (y * other.width + x) * 4);
      if (JSON.stringify([...erase(other, c.box, "smooth").data]) !== JSON.stringify([...a.data])) changed++;
    }
    expect(changed).toBeGreaterThan(0);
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

describe("erase: work budget and the size cap", () => {
  /** The documented ceiling (SPEC.md section 10). */
  const ceiling = (unknown: number) => 2 * (COARSE_SWEEPS * COARSE_MAX_PIXELS + REFINE_SWEEPS * 2 * unknown);

  it("a large box stays within the documented number of pixel updates", () => {
    const pic = busyPicture(420, 300, 7);
    for (const mode of MODES) {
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
  it("at the cap: a work area of exactly ERASE_MAX_WORK_PIXELS is filled within the ceiling; one pixel more is refused", () => {
    expect(ERASE_MAX_WORK_PIXELS).toBe(1_000_000);
    const pic = busyPicture(1000, 1000, 11);
    const { patch, stats } = eraseWithStats(pic, { x: 6, y: 6, w: 988, h: 988 }, "smooth");
    expect([stats.workWidth * stats.workHeight, patch.reason]).toEqual([1_000_000, "ok"]);
    expect(stats.updates).toBeLessThanOrEqual(ceiling(stats.unknown));
    const over = erase(busyPicture(1001, 1000, 11), { x: 6, y: 6, w: 989, h: 988 }, "smooth");
    expect([over.w, over.h, over.data.length, over.reason]).toEqual([0, 0, 0, "large"]);
  }, 60_000);
});
