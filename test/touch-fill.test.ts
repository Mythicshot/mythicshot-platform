// How the image editor fills its touch-ups off the main thread (Plan 21, src/image/touch.ts and
// src/image/touch-worker.ts), with the real engine (src/touch/): the editor's own reading of a box
// (what the engine would refuse, and the part of the picture it reads) agrees with the engine on
// every box; the worker is sent only that part and answers exactly what the engine answers on the
// whole picture; touch-ups that would read each other's boxes are filled as one; every Obfuscate area
// is hidden in what the engine reads; and the queue sends one job at a time, newest first, drops what
// is no longer wanted, keeps answers for Undo, and says when a fill failed. Pure: runs on both targets.
import { describe, expect, it } from "vitest";
import { defaultStyle, type Item } from "../src/draw/model.ts";
import { hideArea } from "../src/draw/pixels.ts";
import { Fills, answer, eraseArea, planFills, sourceOf, textJob, textRegion, transferOf, type FillAnswer, type FillRequest, type Rect, type TextJob, type View } from "../src/image/touch.ts";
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
      const a = answer({ id: 1, job: "text", region: region.ring, data: readOf(c.picture)(region.ring).buffer as ArrayBuffer, box: c.box, typeface: c.typeface });
      expect(a.ok && a.job === "text" ? a.analysis : null, c.name).toEqual(whole);
      n++;
    }
    expect(n).toBeGreaterThan(40);
  });
});

describe("planning the fills", () => {
  it("one erase is one job: its box in the loaded picture's pixels (the crop added), its patch its part", () => {
    const p = table(300, 200);
    const plan = planFills([erased(4, 20, 30, 40, 10)], view(p, { x: 50, y: 40, w: 200, h: 150 }));
    expect(plan.refused.size).toBe(0);
    const part = plan.parts.get(4)!;
    const job = plan.jobs.get(part.key)!;
    expect([job.box, job.mode, job.hides, job.patch, part.part]).toEqual([{ x: 70, y: 70, w: 40, h: 10 }, "lines", [], { x: 68, y: 68, w: 44, h: 14 }, { x: 68, y: 68, w: 44, h: 14 }]);
    expect(job.work).toEqual({ x: 64, y: 64, w: 52, h: 22 });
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
    expect([two.refused.get(1), two.refused.get(2)]).toEqual(["large", "large"]);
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
    // Under a crop the same erase (moved with the picture) is the same job.
    const shifted = items.map((i) => ({ ...i, x: (i as { x: number }).x - 10, y: (i as { y: number }).y - 5 })) as Item[];
    expect(job(shifted, view(p, { x: 10, y: 5, w: 290, h: 195 })).key).toBe(base.key);
  });
});

describe("what the engine reads", () => {
  it("is the original picture with every Obfuscate area hidden in it, as the renderer hides it", () => {
    const p = table(120, 80);
    noise(p, 4, [100, 100, 100, 255], 90);
    const region = { x: 10, y: 10, w: 60, h: 40 };
    const hides = [{ x: 30, y: 20, w: 50, h: 30, mode: "blur" as const }];
    const src = sourceOf(region, hides, { w: 120, h: 80 }, readOf(p));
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
    expect([t.box, t.typeface, t.hides, t.region]).toEqual([{ x: 30, y: 30, w: 50, h: 20 }, "serif", [{ x: 70, y: 35, w: 30, h: 30, mode: "pixelate" }], { x: 27, y: 27, w: 56, h: 26 }]);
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
  const reply = (i = sent.length - 1) => fills.answer(answer(sent[i]));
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
    const puts = fills.puts({ x: 5, y: 3, w: 190, h: 140 });
    expect(puts.map((q) => [q.x, q.y, q.dx, q.dy, q.dw, q.dh])).toEqual([
      [8 - 5, 8 - 3, 0, 0, 24, 14],
      [98 - 5, 98 - 3, 0, 0, 24, 14],
    ]);
    expect(fills.puts({ x: 0, y: 0, w: 200, h: 150 }, new Set([1]))).toHaveLength(1);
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

  it("a failed fill is said and kept failed (nothing erased) until the object changes; a lost worker fails only the job it held", async () => {
    const { sent, changed, fills, reply } = harness(p);
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)));
    fills.answer({ id: sent[0].id, ok: false });
    expect([fills.state(1), fills.failed(), changed.length]).toEqual(["failed", true, 1]);
    fills.lost();
    expect(fills.state(2)).toBe("failed");
    fills.plan(planFills([erased(1, 10, 10, 20, 10), erased(2, 100, 100, 20, 10)], view(p)));
    expect(sent).toHaveLength(2);
    await fills.idle();
    fills.plan(planFills([erased(1, 12, 10, 20, 10)], view(p)));
    expect([fills.state(1), fills.failed(), sent.length]).toEqual(["pending", false, 3]);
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
