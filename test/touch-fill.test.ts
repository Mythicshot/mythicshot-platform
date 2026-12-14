// How the image editor fills its touch-ups off the main thread (Plan 21, src/image/touch.ts and
// src/image/touch-worker.ts), with the real engine (src/touch/): the editor's own reading of a box
// (what the engine would refuse, and the part of the picture it reads) agrees with the engine on
// every box; the worker is sent only that part and answers exactly what the engine answers on the
// whole picture; touch-ups that would read each other's boxes are filled as one; every Obfuscate area
// is hidden in what the engine reads; and the queue sends one job at a time, newest first, drops what
// is no longer wanted, keeps answers for Undo, and says when a fill failed. Pure: runs on both targets.
import { describe, expect, it } from "vitest";
import { defaultStyle, type Item } from "../src/draw/model.ts";
import { blocksOver, hideArea } from "../src/draw/pixels.ts";
import { Fills, FillPolicy, KEPT_BYTES, NEUTRAL, PADDED_MAX_PIXELS, answer, answerOffered, eraseArea, offeredItems, firstPassOf, holesOf, planFills, sourceOf, textJob, textRegion, transferOf, type FillAnswer, type FillRequest, type Rect, type TextJob, type View } from "../src/image/touch.ts";
import { serveTouch } from "../src/image/touch-worker.ts";
import { ERASE_MAX_WORK_PIXELS } from "../src/touch/constants.ts";
import { erase, eraseWithStats, readable, type Box } from "../src/touch/erase.ts";
import { analyseText } from "../src/touch/text.ts";
import { blank, noise, rect, textCases, type Pic } from "./touch-pictures.ts";

const style = defaultStyle();
const erased = (id: number, x: number, y: number, w: number, h: number, mode: "lines" | "smooth" = "lines"): Item => ({ id, kind: "erase", x, y, w, h, mode, style });
const hidden = (id: number, x: number, y: number, w: number, h: number): Item => ({ id, kind: "obfuscate", x, y, w, h, mode: "pixelate", style });

/** A deterministic sequence in [0, 1). */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** A table-like picture: grey rows with lines, some text-like blocks, a little noise. */
function table(width: number, height: number, seed = 1): Pic {
  const p = blank(width, height, [250, 250, 252, 255]);
  for (let y = 10; y < height; y += 18) rect(p, 0, y, width, 1, [200, 204, 210, 255]);
  for (let x = 30; x < width; x += 47) rect(p, x, 0, 1, height, [215, 215, 220, 255]);
  const r = rng(seed);
  for (let i = 0; i < 12; i++) rect(p, Math.floor(r() * (width - 20)), Math.floor(r() * (height - 8)), 4 + Math.floor(r() * 16), 3 + Math.floor(r() * 5), [30, 40, 60, 255]);
  return p;
}

/** The pixels of `r` of a picture. */
function readOf(p: Pic) {
  return (r: Rect): Uint8ClampedArray => {
    const out = new Uint8ClampedArray(r.w * r.h * 4);
    for (let y = 0; y < r.h; y++) out.set(p.data.subarray(((r.y + y) * p.width + r.x) * 4, ((r.y + y) * p.width + r.x + r.w) * 4), y * r.w * 4);
    return out;
  };
}

const view = (p: Pic, crop?: Rect): View => ({ crop: crop ?? { x: 0, y: 0, w: p.width, h: p.height }, W: crop?.w ?? p.width, H: crop?.h ?? p.height, picture: { w: p.width, h: p.height }, generation: 1 });

describe("the editor's reading of a box agrees with the engine", () => {
  it("refuses exactly what the engine refuses (invalid, outside, large), and names the engine's patch and work area", () => {
    const r = rng(7);
    const pics = [blank(1, 1, [9, 9, 9, 255]), blank(37, 23, [9, 9, 9, 255]), blank(1500, 1100, [9, 9, 9, 255])];
    const boxes: Box[] = [
      { x: 0, y: 0, w: 0, h: 5 }, { x: 1, y: 1, w: 1e-320, h: 3 }, { x: 1e17, y: 0, w: 1, h: 1 }, { x: NaN, y: 0, w: 3, h: 3 },
      { x: -3, y: -3, w: 2, h: 2 }, { x: -3, y: -3, w: 3.5, h: 3.5 }, { x: 5, y: 5, w: -10, h: -10 }, { x: 0, y: 0, w: 1500, h: 1100 },
      { x: 2, y: 2, w: 1000, h: 990 }, { x: 2, y: 2, w: 990, h: 990 }, { x: 4.5, y: 4.5, w: 988, h: 988 }, { x: 1600, y: 0, w: 5, h: 5 },
      // Over the cap: a wide box, a tall one, one given from its far corner, one past the picture's edges.
      { x: 0, y: 0, w: 1400, h: 760 }, { x: 10, y: 0, w: 920, h: 1100 }, { x: 1300, y: 1050, w: -1250, h: -1000 }, { x: -200, y: -200, w: 1300, h: 1100 },
    ];
    for (let i = 0; i < 300; i++) boxes.push({ x: r() * 1600 - 50, y: r() * 1200 - 50, w: (r() - 0.2) * (i % 3 === 0 ? 1700 : 60), h: (r() - 0.2) * (i % 4 === 0 ? 1500 : 40) });
    const want = (reason: string) => (reason === "no-surroundings" ? "ok" : reason);
    let large = 0;
    for (const p of pics) {
      for (const b of boxes) {
        const mine = eraseArea(b, p.width, p.height);
        // A refusal costs the engine nothing; a fill is run only where it is small, to keep the test quick.
        if (mine.reason === "ok" && mine.work.w * mine.work.h > 40_000) continue;
        const theirs = eraseWithStats(p, b, "smooth");
        expect(mine.reason, JSON.stringify(b)).toBe(want(theirs.patch.reason));
        if (mine.reason === "ok") {
          expect(mine.patch, JSON.stringify(b)).toEqual({ x: theirs.patch.x, y: theirs.patch.y, w: theirs.patch.w, h: theirs.patch.h });
          expect([mine.work.w, mine.work.h], JSON.stringify(b)).toEqual([theirs.stats.workWidth, theirs.stats.workHeight]);
        }
        if (mine.reason === "large") {
          large++;
          expect(erase(p, b, "lines").reason, JSON.stringify(b)).toBe("large");
        }
      }
    }
    expect(large).toBeGreaterThanOrEqual(6);
  });

  it("an erase computed from its work area alone is the engine's on the whole picture, byte for byte, its grain included", () => {
    const r = rng(3);
    const p = table(160, 120, 5);
    noise(p, 9, [120, 130, 140, 255], 60);
    for (let i = 0; i < 40; i++) {
      const b = { x: Math.floor(r() * 170) - 5, y: Math.floor(r() * 130) - 5, w: 1 + Math.floor(r() * 40), h: 1 + Math.floor(r() * 30) };
      const area = eraseArea(b, p.width, p.height);
      if (area.reason !== "ok") continue;
      for (const mode of ["lines", "smooth"] as const) {
        const req: FillRequest = { id: i, job: "erase", region: area.work, data: readOf(p)(area.work).buffer as ArrayBuffer, box: b, mode };
        const a = answer(req);
        const whole = eraseWithStats(p, b, mode);
        expect(a.ok && a.job === "erase").toBe(true);
        if (!a.ok || a.job !== "erase") continue;
        expect([a.patch.x, a.patch.y, a.patch.w, a.patch.h, a.patch.reason, a.busy]).toEqual([whole.patch.x, whole.patch.y, whole.patch.w, whole.patch.h, whole.patch.reason, whole.stats.noisy]);
        expect(Buffer.from(new Uint8Array(a.patch.data)).equals(Buffer.from(whole.patch.data)), JSON.stringify(b)).toBe(true);
        expect(transferOf(a)).toEqual([a.patch.data]);
      }
    }
  });

  it("a text reading from the box and its ring alone is the engine's on the whole picture", () => {
    let n = 0;
    // The editor's picture is always a whole one: the engine's cases of a broken picture are not the editor's to read.
    for (const c of textCases().filter((t) => readable(t.picture))) {
      const region = textRegion(c.box, c.picture.width, c.picture.height);
      const whole = analyseText(c.picture, c.box, c.typeface);
      if (region.reason !== "ok") {
        expect(region.reason, c.name).toBe(whole.reason);
        continue;
      }
      const a = answerOffered({ id: 1, job: "text", region: region.ring, data: readOf(c.picture)(region.ring).buffer as ArrayBuffer, box: c.box, typeface: c.typeface });
      expect(a.ok && a.job === "text" ? a.analysis : null, c.name).toEqual(whole);
      n++;
    }
    expect(n).toBeGreaterThan(40);
  });
});

describe("planning the fills", () => {
  it("one erase is one job: its box on the picture shown (an applied crop is the picture), read from the loaded picture at the crop's place, its patch its part", () => {
    const p = table(300, 200);
    const plan = planFills([erased(4, 20, 30, 40, 10)], view(p, { x: 50, y: 40, w: 200, h: 150 }));
    expect(plan.refused.size).toBe(0);
    const part = plan.parts.get(4)!;
    const job = plan.jobs.get(part.key)!;
    // Away from the crop's edges the job is the loaded picture's own (round 2): read there, put back shifted.
    expect([job.box, job.mode, job.hides, job.patch, part.part, job.origin, job.shift]).toEqual([{ x: 70, y: 70, w: 40, h: 10 }, "lines", [], { x: 68, y: 68, w: 44, h: 14 }, { x: 18, y: 28, w: 44, h: 14 }, { x: 0, y: 0 }, { x: 50, y: 40 }]);
    expect(job.work).toEqual({ x: 64, y: 64, w: 52, h: 22 });
  });

  it("an applied crop is the picture's edge: a box at it reads nothing past it, and the crop is part of the job", () => {
    const p = table(300, 200);
    const crop = { x: 50, y: 40, w: 200, h: 150 };
    const plan = planFills([erased(1, 0, 10, 20, 10), erased(2, 180, 140, 20, 10)], view(p, crop));
    const a = plan.jobs.get(plan.parts.get(1)!.key)!;
    const b = plan.jobs.get(plan.parts.get(2)!.key)!;
    expect([a.patch.x, a.work.x, b.work.x + b.work.w, b.work.y + b.work.h]).toEqual([0, 0, 200, 150]);
    // The same box on the whole picture (no crop) is another job.
    const whole = planFills([erased(1, 50, 50, 20, 10)], view(p));
    expect(whole.parts.get(1)!.key).not.toBe(planFills([erased(1, 0, 10, 20, 10)], view(p, crop)).parts.get(1)!.key);
    // A touch-up wholly outside the picture shown (cropped away) is neither filled nor refused: there is nothing of it to fill.
    const away = planFills([erased(3, -60, 10, 20, 10)], view(p, crop));
    expect([away.parts.size, away.refused.size, [...away.outside]]).toEqual([0, 0, [3]]);
  });

  it("names, for every job, the other touch-ups' patches inside the areas it reads hidden (they are made neutral before any hiding)", () => {
    const p = table(300, 200);
    const plan = planFills([hidden(1, 10, 10, 200, 60), erased(2, 20, 30, 30, 10), erased(3, 120, 30, 30, 10)], view(p));
    const j2 = plan.jobs.get(plan.parts.get(2)!.key)!;
    expect(j2.holes).toEqual([{ x: 18, y: 28, w: 34, h: 14 }, { x: 118, y: 28, w: 34, h: 14 }]);
    expect(holesOf(plan)).toEqual([{ x: 18, y: 28, w: 34, h: 14 }, { x: 118, y: 28, w: 34, h: 14 }]);
    expect(NEUTRAL).toHaveLength(4);
  });

  it("touch-ups that would read each other's boxes are filled as one box, chains too; apart, each alone; smooth if any is", () => {
    const p = table(400, 300);
    const apart = planFills([erased(1, 10, 10, 20, 10), erased(2, 50, 10, 20, 10)], view(p));
    expect(new Set([apart.parts.get(1)!.key, apart.parts.get(2)!.key]).size).toBe(2);
    // 6 pixels apart: the first's work area reaches the second's patch.
    const near = planFills([erased(1, 10, 10, 20, 10), erased(2, 36, 10, 20, 10, "smooth"), erased(3, 62, 10, 20, 10), erased(9, 200, 200, 10, 10)], view(p));
    const k = near.parts.get(1)!.key;
    expect([near.parts.get(2)!.key, near.parts.get(3)!.key]).toEqual([k, k]);
    expect(near.parts.get(9)!.key).not.toBe(k);
    const job = near.jobs.get(k)!;
    expect([job.box, job.mode]).toEqual([{ x: 10, y: 10, w: 72, h: 10 }, "smooth"]);
    // Each draws its own part of the shared patch.
    expect(near.parts.get(2)!.part).toEqual({ x: 34, y: 8, w: 24, h: 14 });
    // A Replace text's erased area takes part like an erase.
    const r: Item = { ...erased(5, 0, 0, 1, 1), kind: "retext", area: { x: 84, y: 10, w: 20, h: 10 }, text: "x", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: 0, right: 0, baseline: 0, cap: 1, strokeQ: 1 }, dx: 0, dy: 0, at: { x: 0, y: 0 }, ink: { x: 0, y: 0, w: 1, h: 1 } } as Item;
    const withText = planFills([erased(3, 62, 10, 20, 10), r], view(p));
    expect(withText.parts.get(5)!.key).toBe(withText.parts.get(3)!.key);
  });

  it("refuses what the engine would refuse: a box too large alone, or touch-ups grown too large together", () => {
    const p = blank(1100, 1000, [1, 2, 3, 255]);
    expect(planFills([erased(1, 2, 2, 1050, 990)], view(p)).refused.get(1)).toBe("large");
    const two = planFills([erased(1, 0, 0, 600, 990), erased(2, 604, 0, 490, 990)], view(p));
    // Too large only together: said apart from a box too large alone.
    expect([two.refused.get(1), two.refused.get(2)]).toEqual(["joint", "joint"]);
    expect(two.parts.size).toBe(0);
    expect(ERASE_MAX_WORK_PIXELS).toBe(1_000_000);
  });

  it("names every Obfuscate area whose hidden pixels the fill would read, as the picture shows it (clipped to the crop), and no other", () => {
    const p = table(300, 200);
    const items = [hidden(1, 60, 25, 30, 30), hidden(2, 250, 150, 20, 20), erased(3, 20, 30, 40, 10)];
    const job = (it: Item[], v: View) => {
      const plan = planFills(it, v);
      return plan.jobs.get(plan.parts.get(3)!.key)!;
    };
    expect(job(items, view(p)).hides).toEqual([{ x: 60, y: 25, w: 30, h: 30, mode: "pixelate" }]);
    // The blocks are the loaded picture's, as the renderer's.
    expect(job(items, view(p)).block).toEqual({ w: 300, h: 200 });
    // An unrelated item changes nothing; moving the hidden area changes the job.
    const base = job(items, view(p));
    expect(job([...items, { id: 7, kind: "rect", x: 0, y: 0, w: 5, h: 5, style }], view(p)).key).toBe(base.key);
    expect(job([hidden(1, 61, 25, 30, 30), items[1], items[2]], view(p)).key).not.toBe(base.key);
    // Under a crop away from it, the same job (round 2); at the crop's edge, the crop's own.
    const shifted = items.map((i) => ({ ...i, x: (i as { x: number }).x - 10, y: (i as { y: number }).y - 5 })) as Item[];
    expect(job(shifted, view(p, { x: 10, y: 5, w: 290, h: 195 })).key).toBe(base.key);
    const edge = items.map((i) => ({ ...i, x: (i as { x: number }).x - 18, y: (i as { y: number }).y - 5 })) as Item[];
    const cut = job(edge, view(p, { x: 18, y: 5, w: 282, h: 195 }));
    expect(cut.hides).toEqual([{ x: 42, y: 20, w: 30, h: 30, mode: "pixelate" }]);
    expect(cut.key).not.toBe(base.key);
  });
});

describe("what the engine reads", () => {
  it("is the original picture with every Obfuscate area hidden in it, as the renderer hides it", () => {
    const p = table(120, 80);
    noise(p, 4, [100, 100, 100, 255], 90);
    const region = { x: 10, y: 10, w: 60, h: 40 };
    const hides = [{ x: 30, y: 20, w: 50, h: 30, mode: "blur" as const }];
    const src = sourceOf(region, hides, [], { w: 120, h: 80 }, readOf(p));
    const area = readOf(p)(hides[0]);
    hideArea(area, 50, 30, "blur", 120, 80);
    for (let y = 0; y < region.h; y++) {
      for (let x = 0; x < region.w; x++) {
        const px = region.x + x, py = region.y + y;
        const inHide = px >= 30 && px < 80 && py >= 20 && py < 50;
        const want = inHide ? area.subarray(((py - 20) * 50 + (px - 30)) * 4, ((py - 20) * 50 + (px - 30)) * 4 + 4) : p.data.subarray((py * 120 + px) * 4, (py * 120 + px) * 4 + 4);
        expect(Array.from(src.subarray((y * region.w + x) * 4, (y * region.w + x) * 4 + 4)), `${px},${py}`).toEqual(Array.from(want));
      }
    }
  });

  it("a text reading names the hidden areas over its ring", () => {
    const p = table(300, 200);
    const t = textJob({ x: 20, y: 20, w: 50, h: 20 }, [hidden(1, 60, 25, 30, 30), hidden(2, 250, 150, 20, 20)], view(p, { x: 10, y: 10, w: 280, h: 180 }), "serif") as TextJob;
    expect([t.box, t.typeface, t.hides, t.region, t.origin]).toEqual([{ x: 20, y: 20, w: 50, h: 20 }, "serif", [{ x: 60, y: 25, w: 30, h: 30, mode: "pixelate" }], { x: 17, y: 17, w: 56, h: 26 }, { x: 10, y: 10 }]);
    // What the engine would refuse before reading is said without asking the worker.
    expect(textJob({ x: 20, y: 20, w: 2, h: 20 }, [], view(p), "interface")).toEqual({ refused: "small" });
    expect(textJob({ x: 0, y: 0, w: 600, h: 500 }, [], view(blank(700, 600, [0, 0, 0, 255])), "interface")).toEqual({ refused: "large" });
  });
});

/** A queue with a worker stand-in that keeps what it was sent. */
function harness(p: Pic) {
  const sent: FillRequest[] = [];
  const changed: string[][] = [];
  const fills = new Fills<{ w: number; h: number; data: Uint8ClampedArray }>({
    post: (req) => sent.push(req),
    read: readOf(p),
    image: (data, w, h) => ({ data, w, h }),
    changed: (keys) => changed.push(keys),
  });
  // Readings included: the queue's own rules are kept for when Replace text is offered again.
  const reply = (i = sent.length - 1) => fills.answer(answerOffered(sent[i]));
  return { sent, changed, fills, reply };
}

describe("the queue of fills", () => {
  const p = table(200, 150);

  it("sends one job at a time; an answer is kept, said, and the next sent", async () => {
    const { sent, changed, fills, reply } = harness(p);
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)));
    expect(sent).toHaveLength(1);
    expect([fills.state(1), fills.state(2)]).toEqual(["pending", "pending"]);
    reply();
    expect(sent).toHaveLength(2);
    expect(changed).toHaveLength(1);
    reply();
    expect([fills.state(1), fills.state(2)]).toEqual(["ready", "ready"]);
    await fills.idle();
    // Each ready item puts its part of its patch, at its place on the picture shown (the crop taken off).
    const puts = fills.puts();
    expect(puts.map((q) => [q.id, q.x, q.y, q.dx, q.dy, q.dw, q.dh])).toEqual([
      [1, 8, 8, 0, 0, 24, 14],
      [2, 98, 98, 0, 0, 24, 14],
    ]);
    expect(fills.puts(new Set([1]))).toHaveLength(1);
  });

  it("a newer request for the same object supersedes an older one still waiting; an answer no longer wanted is kept for Undo but not shown", () => {
    const { sent, fills, reply } = harness(p);
    fills.plan(planFills([erased(1, 10, 10, 20, 10)], view(p)));
    fills.plan(planFills([erased(1, 40, 10, 20, 10)], view(p)));
    fills.plan(planFills([erased(1, 70, 10, 20, 10)], view(p)));
    expect(sent).toHaveLength(1);
    reply();
    // The middle request was never sent: the last one goes next.
    expect(sent).toHaveLength(2);
    expect(sent[1].job === "erase" && sent[1].box).toEqual({ x: 70, y: 10, w: 20, h: 10 });
    expect(fills.state(1)).toBe("pending");
    reply();
    expect(fills.state(1)).toBe("ready");
    // Undo back to the first place: its answer is still kept, nothing is sent.
    fills.plan(planFills([erased(1, 10, 10, 20, 10)], view(p)));
    expect([fills.state(1), sent.length]).toEqual(["ready", 2]);
  });

  it("a failed fill is said and stays failed while nothing is committed; a committed change (Undo, a move) tries it again; a lost worker fails only the job it held", async () => {
    const { sent, changed, fills, reply } = harness(p);
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)));
    fills.answer({ id: sent[0].id, ok: false });
    expect([fills.state(1), fills.failed(), changed.length]).toEqual(["failed", true, 1]);
    fills.lost();
    expect(fills.state(2)).toBe("failed");
    // Drawn again with nothing changed: not tried again.
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)));
    expect(sent).toHaveLength(2);
    // Something else wanted, then back (an Undo): committed changes, so both are tried again.
    fills.plan(planFills([erased(1, 10, 10, 20, 10)], view(p)), { retry: true });
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)), { retry: true });
    expect(sent.length).toBe(3);
    expect([fills.state(1), fills.state(2)]).toEqual(["pending", "pending"]);
    reply();
    reply();
    expect([fills.state(1), fills.state(2)]).toEqual(["ready", "ready"]);
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)));
    fills.answer({ id: sent[0].id, ok: false });
    expect(sent).toHaveLength(4);
    await fills.idle();
    fills.plan(planFills([erased(1, 12, 10, 20, 10)], view(p)));
    expect([fills.state(1), fills.failed(), sent.length]).toEqual(["pending", false, 5]);
    reply();
    expect(fills.state(1)).toBe("ready");
    // An answer to nothing asked is ignored.
    expect(() => fills.answer({ id: 999, ok: false })).not.toThrow();
  });

  it("idle waits for every wanted fill; a text reading goes before waiting fills", async () => {
    const { sent, fills, reply } = harness(p);
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)));
    let done = false;
    const idle = fills.idle().then(() => (done = true));
    const job = textJob({ x: 20, y: 20, w: 40, h: 16 }, [], view(p), "interface") as TextJob;
    const read = fills.readText(job);
    reply();
    expect(sent[1].job).toBe("text");
    reply();
    const analysis = await read;
    expect(analysis).toEqual(analyseText(p, { x: 20, y: 20, w: 40, h: 16 }, "interface"));
    await Promise.resolve();
    expect(done).toBe(false);
    reply();
    await idle;
    expect(done).toBe(true);
  });

  it("a text reading that fails answers null", async () => {
    const { sent, fills } = harness(p);
    const read = fills.readText(textJob({ x: 20, y: 20, w: 40, h: 16 }, [], view(p), "interface") as TextJob);
    fills.answer({ id: sent[0].id, ok: false });
    expect(await read).toBeNull();
  });
});

describe("a Replace text reading next to earlier touch-ups (round 2, M1)", () => {
  const p = table(300, 200);
  const retext = (id: number, area: Rect): Item => ({ id, kind: "retext", area, mode: "lines", text: "x", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: area.x, right: area.x + area.w, baseline: area.y + area.h, cap: 7, strokeQ: 8000 }, dx: 0, dy: 0, at: { x: area.x, y: area.y + area.h }, ink: { x: area.x, y: area.y, w: 4, h: 4 }, style }) as Item;

  it("a box over an earlier touch-up's patch (more than a sliver) has nothing honest to read: refused, nothing read", () => {
    for (const earlier of [erased(1, 40, 40, 60, 14), retext(1, { x: 40, y: 40, w: 60, h: 14 })]) {
      for (const box of [{ x: 38, y: 38, w: 70, h: 20 }, { x: 80, y: 36, w: 70, h: 20 }]) {
        expect(textJob(box, [earlier], view(p), "interface"), JSON.stringify([earlier.kind, box])).toEqual({ refused: "covered" });
      }
    }
    // Within a crop too.
    expect(textJob({ x: 28, y: 28, w: 70, h: 20 }, [erased(1, 30, 30, 60, 14)], view(p, { x: 10, y: 10, w: 280, h: 180 }), "interface")).toEqual({ refused: "covered" });
  });

  it("a box whose ring only touches an earlier patch (or a sliver of the box) reads with that patch made neutral", () => {
    const e = erased(1, 40, 40, 60, 14);
    const ringOnly = textJob({ x: 103, y: 40, w: 60, h: 14 }, [e], view(p), "interface") as TextJob;
    expect(ringOnly.holes).toEqual([{ x: 38, y: 38, w: 64, h: 18 }]);
    const sliver = textJob({ x: 101, y: 40, w: 60, h: 14 }, [e], view(p), "interface") as TextJob;
    expect("refused" in sliver).toBe(false);
  });
});

describe("slivers of a reading's box under a touch-up (round 3, minors 7 and 10)", () => {
  const p = table(300, 200);
  // An erase whose patch is 38..102 by 38..56.
  const e = erased(1, 40, 40, 60, 14);
  it("1 or 2 pixels under the patch from any side: read, the box made smaller by the overlap; 3: refused", () => {
    const sides = (o: number) => [
      { x: 102 - o, y: 40, w: 60, h: 14 }, // its left edge under the patch's right side
      { x: 38 + o - 40, y: 40, w: 40, h: 14 }, // its right edge under the patch's left side
      { x: 40, y: 56 - o, w: 60, h: 20 }, // its top under the patch's bottom
      { x: 40, y: 38 + o - 20, w: 60, h: 20 }, // its bottom under the patch's top
    ];
    for (const o of [1, 2]) {
      for (const box of sides(o)) {
        const j = textJob(box, [e], view(p), "interface") as TextJob;
        expect("refused" in j, JSON.stringify([o, box])).toBe(false);
        // The box read never holds the neutral strip.
        const b = j.box as Rect;
        expect(b.x >= 102 || b.x + b.w <= 38 || b.y >= 56 || b.y + b.h <= 38, JSON.stringify([o, b])).toBe(true);
      }
    }
    for (const box of sides(3)) expect(textJob(box, [e], view(p), "interface"), JSON.stringify(box)).toEqual({ refused: "covered" });
  });

  it("a small erase inside a large reading box is covered", () => {
    expect(textJob({ x: 10, y: 10, w: 200, h: 100 }, [erased(1, 90, 50, 10, 6)], view(p), "interface")).toEqual({ refused: "covered" });
  });
});

describe("patches shown during a drag (round 3, minor 8)", () => {
  it("a patch whose job is not in the current plan is not put (it shows neutral)", () => {
    const p = table(200, 150);
    const { fills, reply } = harness(p);
    const plan = planFills([erased(1, 10, 10, 20, 10)], view(p));
    fills.plan(plan);
    reply();
    expect(fills.puts(new Set(), new Set(plan.jobs.keys()))).toHaveLength(1);
    expect(fills.puts(new Set(), new Set(planFills([erased(1, 40, 10, 20, 10)], view(p)).jobs.keys()))).toHaveLength(0);
  });
});

describe("one rule for what is hidden before the touch-ups (round 2, m2)", () => {
  it("every hidden area that meets a touch-up's work area, and every one overlapping those; the same list the jobs read", () => {
    const hides = [
      { id: 1, x: 10, y: 10, w: 30, h: 30 },
      { id: 2, x: 35, y: 35, w: 30, h: 30 },
      { id: 3, x: 200, y: 10, w: 20, h: 20 },
      { id: 4, x: 60, y: 60, w: 10, h: 10 },
    ];
    expect([...firstPassOf(hides, [{ x: 0, y: 0, w: 12, h: 12 }])].sort()).toEqual([1, 2, 4]);
    expect([...firstPassOf(hides, [])]).toEqual([]);
    const p = table(300, 200);
    const items = [hidden(1, 10, 10, 30, 30), hidden(2, 35, 35, 30, 30), erased(3, 0, 0, 8, 8)];
    const plan = planFills(items, view(p));
    expect([...plan.firstPass].sort()).toEqual([1, 2]);
    expect(plan.jobs.get(plan.parts.get(3)!.key)!.hides.length).toBe(2);
  });
});

describe("a crop and the jobs away from its edges (round 2, minor 5)", () => {
  it("a job whose work area meets no edge of the crop is the same job, the same bytes, before and after it", () => {
    const p = table(300, 200);
    noise(p, 5, [128, 128, 128, 255], 80);
    const box = { x: 120, y: 80, w: 40, h: 12 };
    const before = planFills([erased(1, box.x, box.y, box.w, box.h)], view(p));
    const crop = { x: 50, y: 40, w: 200, h: 150 };
    const after = planFills([erased(1, box.x - crop.x, box.y - crop.y, box.w, box.h)], view(p, crop));
    expect(after.parts.get(1)!.key).toBe(before.parts.get(1)!.key);
    const { sent, fills, reply } = harness(p);
    fills.plan(before);
    reply();
    const a = fills.puts()[0];
    fills.plan(after);
    expect(sent).toHaveLength(1);
    const b = fills.puts()[0];
    expect([b.x, b.y, b.dw, b.dh]).toEqual([a.x - crop.x, a.y - crop.y, a.dw, a.dh]);
    expect(b.image).toBe(a.image);
    // A job at the crop's edge is still the crop's own.
    const edge = planFills([erased(1, 2, 60, 20, 10)], view(p, crop));
    expect(edge.jobs.get(edge.parts.get(1)!.key)!.origin).toEqual({ x: 50, y: 40 });
  });
});

describe("when failed fills are tried again (round 2, minor 2)", () => {
  const p = table(200, 150);
  it("only when asked (a committed change), and behind new jobs", () => {
    const { sent, fills, reply } = harness(p);
    const failedOne = planFills([erased(1, 10, 10, 20, 10)], view(p));
    fills.plan(failedOne);
    fills.answer({ id: sent[0].id, ok: false });
    // Drawn again many times with another item changing (not committed): never tried again.
    for (const x of [100, 101, 102]) fills.plan(planFills([erased(1, 10, 10, 20, 10), { ...erased(5, x, 100, 5, 5), kind: "rect" } as Item], view(p)));
    expect(sent).toHaveLength(1);
    // Committed, with a new erase made at the same time: the new one first, then the retry.
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)), { retry: true });
    expect(sent).toHaveLength(2);
    expect(sent[1].job === "erase" && sent[1].box).toEqual({ x: 100, y: 100, w: 20, h: 10 });
    reply();
    expect(sent[2].job === "erase" && sent[2].box).toEqual({ x: 10, y: 10, w: 20, h: 10 });
  });

  it("the page's policy: nothing planned while anything is dragged; one retry once a change is committed", () => {
    const f = new FillPolicy();
    expect(f.tick(false, 1)).toEqual({ plan: true, retry: true });
    expect(f.tick(false, 1)).toEqual({ plan: true, retry: false });
    expect(f.tick(true, 2)).toEqual({ plan: false, retry: false });
    expect(f.tick(true, 2)).toEqual({ plan: false, retry: false });
    expect(f.tick(false, 2)).toEqual({ plan: true, retry: true });
    expect(f.tick(false, 2)).toEqual({ plan: true, retry: false });
    expect(f.tick(false, 3)).toEqual({ plan: true, retry: true });
  });
});

describe("the hiding's blocks a touch-up reaches", () => {
  it("are exactly the blocks the hiding makes that hold any of its pixels (whole blocks, the last taking the rest)", () => {
    const r = rng(9);
    for (let i = 0; i < 200; i++) {
      // A 60 x 40 picture hides in blocks of 8; an area anywhere, a touch-up's patch anywhere.
      const area = { x: Math.floor(r() * 20), y: Math.floor(r() * 10), w: 1 + Math.floor(r() * 40), h: 1 + Math.floor(r() * 30) };
      const hole = { x: Math.floor(r() * 60) - 5, y: Math.floor(r() * 40) - 5, w: 1 + Math.floor(r() * 12), h: 1 + Math.floor(r() * 12) };
      const d = new Uint8ClampedArray(area.w * area.h * 4);
      for (let y = 0; y < area.h; y++) for (let x = 0; x < area.w; x++) {
        const X = area.x + x, Y = area.y + y;
        if (X >= hole.x && X < hole.x + hole.w && Y >= hole.y && Y < hole.y + hole.h) d[(y * area.w + x) * 4] = 255;
      }
      hideArea(d, area.w, area.h, "pixelate", 60, 40);
      const c = blocksOver(area, hole, 60, 40);
      for (let y = 0; y < area.h; y++) for (let x = 0; x < area.w; x++) {
        const X = area.x + x, Y = area.y + y;
        const inCover = c !== null && X >= c.x && X < c.x + c.w && Y >= c.y && Y < c.y + c.h;
        expect(d[(y * area.w + x) * 4] > 0, JSON.stringify([area, hole, X, Y])).toBe(inCover);
      }
    }
  });
});

describe("the queue's limits", () => {
  const p = table(200, 150);

  it("a job the worker does not answer in time fails, the worker is started again, and the next job goes on", () => {
    const timers: { fn: () => void; ms: number; live: boolean }[] = [];
    const sent: FillRequest[] = [];
    let restarts = 0;
    const fills = new Fills<number>({
      post: (r) => sent.push(r),
      read: readOf(p),
      image: () => 1,
      changed: () => {},
      later: (fn, ms) => {
        const t = { fn, ms, live: true };
        timers.push(t);
        return () => (t.live = false);
      },
      restart: () => restarts++,
    });
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)));
    expect([sent.length, timers.length, timers[0].ms]).toEqual([1, 1, 60_000]);
    timers[0].fn();
    expect([fills.state(1), restarts, sent.length]).toEqual(["failed", 1, 2]);
    // An answer in time clears its timer; a late answer to the job given up is ignored.
    fills.answer(answer(sent[1]));
    expect([timers[1].live, fills.state(2)]).toEqual([false, "ready"]);
    fills.answer(answer(sent[0]));
    expect(fills.state(1)).toBe("failed");
  });

  it("keeps patches no longer wanted (for Undo) up to its byte limit, the least recently used dropped first; never one wanted now", () => {
    expect(KEPT_BYTES).toBe(48_000_000);
    const sent: FillRequest[] = [];
    const fills = new Fills<number>({ post: (r) => sent.push(r), read: readOf(p), image: () => 1, changed: () => {} }, 24 * 14 * 4 * 2);
    for (const x of [10, 40, 70, 100]) {
      fills.plan(planFills([erased(1, x, 10, 20, 10)], view(p)));
      fills.answer(answer(sent[sent.length - 1]));
    }
    expect(sent).toHaveLength(4);
    // Two kept besides the one wanted: back to 70 and 40 costs nothing, back to 10 is filled again.
    for (const x of [70, 40]) fills.plan(planFills([erased(1, x, 10, 20, 10)], view(p)));
    expect(sent).toHaveLength(4);
    fills.plan(planFills([erased(1, 10, 10, 20, 10)], view(p)));
    expect(sent).toHaveLength(5);
  });

  it("a newer text reading supersedes one still waiting: the older answers null and is never sent", async () => {
    const { sent, fills, reply } = harness(p);
    fills.plan(planFills([erased(1, 10, 10, 20, 10)], view(p)));
    const first = fills.readText(textJob({ x: 20, y: 20, w: 40, h: 16 }, [], view(p), "interface") as TextJob);
    const second = fills.readText(textJob({ x: 100, y: 20, w: 40, h: 16 }, [], view(p), "interface") as TextJob);
    expect(await first).toBeNull();
    reply();
    expect(sent.filter((r) => r.job === "text")).toHaveLength(1);
    reply();
    expect(await second).toEqual(analyseText(p, { x: 100, y: 20, w: 40, h: 16 }, "interface"));
  });
});

describe("what the engine is given", () => {
  it("a work area far into a large picture is given as a picture of its own (no allocation as large as its far corner), the same patch on a plain picture", () => {
    const big = blank(3000, 2000, [240, 241, 243, 255]);
    rect(big, 0, 1900, 3000, 1, [190, 190, 200, 255]);
    const box = { x: 2800, y: 1880, w: 120, h: 40 };
    const area = eraseArea(box, 3000, 2000);
    if (area.reason !== "ok") throw new Error("box");
    expect((area.work.x + area.work.w) * (area.work.y + area.work.h)).toBeGreaterThan(PADDED_MAX_PIXELS);
    const a = answer({ id: 1, job: "erase", region: area.work, data: readOf(big)(area.work).buffer as ArrayBuffer, box, mode: "lines" });
    const whole = erase(big, box, "lines");
    expect(a.ok && a.job === "erase" ? [a.patch.x, a.patch.y, a.patch.w, a.patch.h, a.patch.reason] : null).toEqual([whole.x, whole.y, whole.w, whole.h, whole.reason]);
    if (a.ok && a.job === "erase") expect(Buffer.from(new Uint8Array(a.patch.data)).equals(Buffer.from(whole.data))).toBe(true);
  });

  it("hidden areas are hidden with every touch-up's patch made neutral first: what is inside a touch-up never reaches a block", () => {
    const p = table(120, 80);
    const q = { ...p, data: new Uint8ClampedArray(p.data) };
    noise(q, 3, [60, 60, 60, 255], 120);
    const hole = { x: 40, y: 30, w: 20, h: 10 };
    // q differs from p everywhere; give it p's pixels outside the hole.
    for (let y = 0; y < 80; y++) for (let x = 0; x < 120; x++) if (!(x >= 40 && x < 60 && y >= 30 && y < 40)) q.data.set(p.data.subarray((y * 120 + x) * 4, (y * 120 + x) * 4 + 4), (y * 120 + x) * 4);
    const hides = [{ x: 20, y: 20, w: 60, h: 40, mode: "blur" as const }];
    const region = { x: 0, y: 0, w: 120, h: 80 };
    const a = sourceOf(region, hides, [hole], { w: 120, h: 80 }, readOf(p));
    const b = sourceOf(region, hides, [hole], { w: 120, h: 80 }, readOf(q));
    expect(Buffer.from(a).equals(Buffer.from(b))).toBe(true);
  });
});

describe("the worker", () => {
  it("answers each request with the engine's answer, its bytes handed over; a request it cannot do is answered as failed", () => {
    const p = table(100, 60);
    const posted: [FillAnswer, unknown][] = [];
    const scope: { onmessage: ((e: { data: unknown }) => void) | null; postMessage(m: unknown, t: unknown): void } = { onmessage: null, postMessage: (m, t) => posted.push([m as FillAnswer, t]) };
    serveTouch(scope);
    const area = eraseArea({ x: 10, y: 10, w: 20, h: 10 }, 100, 60);
    if (area.reason !== "ok") throw new Error("box");
    scope.onmessage!({ data: { id: 5, job: "erase", region: area.work, data: readOf(p)(area.work).buffer, box: { x: 10, y: 10, w: 20, h: 10 }, mode: "lines" } });
    const [a, t] = posted[0];
    expect(a.ok && a.job === "erase" && a.id).toBe(5);
    if (a.ok && a.job === "erase") expect(t).toEqual([a.patch.data]);
    scope.onmessage!({ data: { id: 6, job: "erase", region: area.work, data: new ArrayBuffer(3), box: { x: 10, y: 10, w: 20, h: 10 }, mode: "lines" } });
    scope.onmessage!({ data: null });
    expect(posted.slice(1).map(([m]) => m)).toEqual([{ id: 6, ok: false }, { id: -1, ok: false }]);
  });
});

describe("Replace text not offered in this release (14 Dec 2026)", () => {
  const p = table(100, 60);
  const region = { x: 0, y: 0, w: 100, h: 60 };
  const textReq = (): FillRequest => ({ id: 3, job: "text", region, data: readOf(p)(region).buffer as ArrayBuffer, box: { x: 10, y: 10, w: 40, h: 20 }, typeface: "interface" });

  it("the worker refuses a reading (the engine's text code is never run); an erase is answered as before", () => {
    expect(() => answer(textReq())).toThrow();
    const posted: unknown[] = [];
    const scope: { onmessage: ((e: { data: unknown }) => void) | null; postMessage(m: unknown, t: unknown): void } = { onmessage: null, postMessage: (m) => posted.push(m) };
    serveTouch(scope);
    scope.onmessage!({ data: textReq() });
    expect(posted).toEqual([{ id: 3, ok: false }]);
    expect(answerOffered(textReq()).ok).toBe(true);
  });

  it("a Replace text object, from an undo step or anywhere else, is left out of what is filled and drawn", () => {
    const r = { id: 2, kind: "retext", area: { x: 10, y: 10, w: 20, h: 10 }, mode: "lines", text: "x", font: "interface", bold: false, keep: "left", sizeSet: false, boldSet: false, est: { left: 10, right: 30, baseline: 20, cap: 7, strokeQ: 8000 }, dx: 0, dy: 0, at: { x: 10, y: 20 }, ink: { x: 10, y: 10, w: 4, h: 4 }, style } as Item;
    const e = erased(1, 40, 10, 20, 10);
    expect(offeredItems([e, r])).toEqual([e]);
    expect(offeredItems([e, r], true)).toEqual([e, r]);
  });
});
