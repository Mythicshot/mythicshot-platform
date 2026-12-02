// The clip editor's frame plan (src/clip/plan.ts, card W4a), exhaustively: against an independent
// oracle over a grid of sources (constant rates in several time bases, rates that do not divide a
// second, jittered and irregular frame times) and edit lists (every speed, starts, ends and cuts on
// and off frame edges), plus the rules a person sees: an untouched clip is copied frame for frame,
// twice the speed shows every other frame, half shows each twice, a cut part is never shown.
import { describe, expect, it } from "vitest";
import { MAX_OUTPUT_US, MAX_RATE, MIN_OUTPUT_US, SCALES, SPEEDS, framePlan, frameTimesProblem, keptSpans, noEdits, outputDuration, outputRate, outputSize, sourceRange, sourceRate, type Edits } from "../src/clip/plan.ts";

const S = 1_000_000;

/** Frame times of a constant rate stored in a time base of `base` ticks a second, as a file holds them. */
function constant(rate: number, seconds: number, base: number): number[] {
  const n = Math.round(rate * seconds);
  return Array.from({ length: n }, (_, i) => Math.round((Math.round((i * base) / rate) / base) * S));
}

/** A small deterministic random source. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

/**
 * The oracle, written from the rule in words and sharing no code or constant with src/clip/plan.ts:
 * "A moment of the source is kept when it is at or after the start, before the end, and in no cut
 * (a cut keeps its first moment out and its last one in). The new clip plays the kept moments in
 * order at the chosen speed. Frame k begins k / rate seconds into the new clip, which is the source
 * moment reached after playing that long; the frame shown is the last source frame that begins no
 * later than one millisecond after that moment and before the end of the kept stretch the moment is
 * in. There are as many frames as the new duration times the rate, rounded, at least one; a new
 * clip shorter than a sixtieth of a second is none, and one of more than ten minutes too."
 */
function oracle(times: number[], duration: number, e: Edits, rate: number): number[] | null {
  const ONE_MS = 1000;
  const SHORTEST = Math.ceil(S / 60);
  const LONGEST = 600 * S;
  const speed = [0.25, 0.5, 1, 1.5, 2, 4].includes(e.speed) ? e.speed : 1;
  const lo = Math.max(0, Math.min(duration, e.start));
  const hi = Math.max(0, Math.min(duration, e.end));
  const kept = (x: number) => x >= lo && x < hi && !e.cuts.some((c) => x >= Math.min(c.from, c.to) && x < Math.max(c.from, c.to));
  // The stretches: every edge there is, and between two edges a piece kept or not as its middle is.
  const edges = [...new Set([lo, hi, ...e.cuts.flatMap((c) => [c.from, c.to]).map((x) => Math.max(lo, Math.min(hi, x)))])].sort((x, y) => x - y);
  const stretches: [number, number][] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    if (edges[i + 1] <= edges[i] || !kept((edges[i] + edges[i + 1]) / 2)) continue;
    const last = stretches[stretches.length - 1];
    if (last !== undefined && last[1] === edges[i]) last[1] = edges[i + 1];
    else stretches.push([edges[i], edges[i + 1]]);
  }
  const length = Math.round(stretches.reduce((sum, [f, t]) => sum + (t - f), 0) / speed);
  const r = Math.max(1, Math.min(60, Math.round(rate)));
  if (length < SHORTEST) return null;
  const frames = Math.max(1, Math.round((length * r) / S));
  if (Math.round((frames * S) / r) > LONGEST) return null;
  const out: number[] = [];
  for (let k = 0; k < frames; k++) {
    let left = (k * S) / r; // time still to play, in the new clip
    let which = stretches.length - 1;
    for (let i = 0; i < stretches.length; i++) {
      const long = (stretches[i][1] - stretches[i][0]) / speed;
      if (left < long || i === stretches.length - 1) {
        which = i;
        break;
      }
      left -= long;
    }
    const [from, to] = stretches[which];
    const moment = Math.min(from + left * speed, to - 1);
    let shown = 0;
    for (let i = 0; i < times.length; i++) if (times[i] <= moment + ONE_MS && times[i] < to) shown = i;
    out.push(shown);
  }
  return out;
}

const SOURCES: { name: string; times: number[]; duration: number }[] = [
  { name: "30 fps in 1/15360", times: constant(30, 4, 15360), duration: 4 * S },
  { name: "30 fps in 1/1000", times: constant(30, 4, 1000), duration: 4 * S },
  { name: "30 fps in 1/90000", times: constant(30, 4, 90000), duration: 4 * S },
  { name: "60 fps in 1/15360", times: constant(60, 3, 15360), duration: 3 * S },
  { name: "29.97 fps in 1/30000", times: constant(30000 / 1001, 4, 30000), duration: Math.round((Math.round(30000 / 1001 * 4) * 1001 * S) / 30000) },
  { name: "24 fps in 1/12288", times: constant(24, 4, 12288), duration: 4 * S },
  { name: "10 fps (an app preview's rate)", times: constant(10, 5, 1000), duration: 5 * S },
  { name: "120 fps", times: constant(120, 2, 120000), duration: 2 * S },
];
{
  // Jittered: a screen recorder's frames, each up to 8 ms off a 30 fps grid, in whole microseconds.
  const r = rng(7);
  const times = Array.from({ length: 120 }, (_, i) => Math.round(i * 33_333 + (i === 0 ? 0 : (r() - 0.5) * 16_000)));
  SOURCES.push({ name: "30 fps jittered", times, duration: 4 * S });
  // Irregular: long holds and bursts, as a recording of a mostly still screen has.
  const irregular = [0];
  for (let i = 1; i < 90; i++) irregular.push(irregular[i - 1] + (i % 10 === 0 ? 400_000 : i % 3 === 0 ? 5_000 : 33_000));
  SOURCES.push({ name: "irregular", times: irregular, duration: irregular[irregular.length - 1] + 33_000 });
}

/** Edit lists over a source: every speed with no cut, trims, cuts on and off frame edges, two cuts, a cut at each end. */
function editsFor(duration: number, times: number[]): Edits[] {
  const out: Edits[] = [];
  const at = (f: number) => Math.round(duration * f);
  const edge = (f: number) => times[Math.min(times.length - 1, Math.floor(times.length * f))];
  for (const speed of SPEEDS) {
    out.push({ ...noEdits(duration), speed });
    out.push({ start: at(0.1), end: at(0.9), cuts: [], speed, scale: 1 });
    out.push({ start: 0, end: duration, cuts: [{ from: at(0.3), to: at(0.45) }], speed, scale: 1 });
    out.push({ start: edge(0.05), end: edge(0.95), cuts: [{ from: edge(0.2), to: edge(0.3) }, { from: edge(0.5), to: edge(0.7) }], speed, scale: 1 });
    out.push({ start: 0, end: duration, cuts: [{ from: 0, to: at(0.25) }, { from: at(0.8), to: duration }], speed, scale: 1 });
    out.push({ start: at(0.2), end: at(0.8), cuts: [{ from: at(0.1), to: at(0.3) }, { from: at(0.7), to: at(0.95) }], speed, scale: 1 });
  }
  return out;
}

describe("the frame plan", () => {
  it("agrees with the oracle on every source, rate and edit list of the grid, and keeps its own rules", () => {
    let cases = 0;
    for (const src of SOURCES) {
      for (const rate of [outputRate(sourceRate(src.times, src.duration)), 30, 60, 24, 10]) {
        for (const e of editsFor(src.duration, src.times)) {
          const plan = framePlan(src.times, src.duration, e, rate);
          const want = oracle(src.times, src.duration, e, rate);
          const label = `${src.name} at ${rate} with ${JSON.stringify(e)}`;
          if (want === null) {
            expect(plan, label).toBeNull();
            continue;
          }
          expect(plan, label).not.toBeNull();
          expect(Array.from(plan!.source), label).toEqual(want);
          // Never backwards, every index a frame, the times a constant rate, the duration frames over rate.
          for (let k = 1; k < plan!.source.length; k++) expect(plan!.source[k] >= plan!.source[k - 1], label).toBe(true);
          expect(plan!.source.every((i) => i >= 0 && i < src.times.length), label).toBe(true);
          plan!.times.forEach((t, k) => expect(t).toBe(Math.round((k * S) / Math.min(60, rate))));
          expect(plan!.duration).toBe(Math.round((plan!.source.length * S) / Math.min(60, rate)));
          expect(plan!.source.length).toBe(Math.max(1, Math.round((outputDuration(e, src.duration) * Math.min(60, rate)) / S)));
          cases++;
        }
      }
    }
    expect(cases).toBeGreaterThan(1500);
  });

  it("an untouched clip at its own rate is every frame once, in order, whatever the time base", () => {
    for (const src of SOURCES.filter((s) => !/jitter|irregular|29\.97|120/.test(s.name))) {
      const plan = framePlan(src.times, src.duration, noEdits(src.duration), outputRate(sourceRate(src.times, src.duration)))!;
      expect(Array.from(plan.source), src.name).toEqual(src.times.map((_, i) => i));
    }
    // Faster than the highest rate: every other frame at 60.
    const fast = SOURCES.find((s) => s.name === "120 fps")!;
    expect(Array.from(framePlan(fast.times, fast.duration, noEdits(fast.duration), outputRate(sourceRate(fast.times, fast.duration)))!.source)).toEqual(fast.times.filter((_, i) => i % 2 === 0).map((_, i) => i * 2));
  });

  it("twice the speed shows every other frame, half the speed each frame twice, four times every fourth", () => {
    const src = SOURCES[0];
    const at = (speed: number) => Array.from(framePlan(src.times, src.duration, { ...noEdits(src.duration), speed }, 30)!.source);
    expect(at(2)).toEqual(src.times.filter((_, i) => i % 2 === 0).map((_, i) => i * 2));
    expect(at(0.5)).toEqual(src.times.flatMap((_, i) => [i, i]));
    expect(at(4)).toEqual(src.times.filter((_, i) => i % 4 === 0).map((_, i) => i * 4));
    expect(at(0.25)).toEqual(src.times.flatMap((_, i) => [i, i, i, i]));
  });

  it("a cut part on frame edges never shows, and the frames either side of it follow each other", () => {
    for (const src of SOURCES.slice(0, 4)) {
      const n = src.times.length;
      const cut = { from: src.times[Math.floor(n / 3)], to: src.times[Math.floor(n / 2)] };
      for (const speed of [0.5, 1]) {
        const plan = framePlan(src.times, src.duration, { ...noEdits(src.duration), cuts: [cut], speed }, outputRate(sourceRate(src.times, src.duration)))!;
        const shown = new Set(plan.source);
        for (let i = Math.floor(n / 3); i < Math.floor(n / 2); i++) expect(shown.has(i), `${src.name}: frame ${i}`).toBe(false);
        expect(shown.has(Math.floor(n / 3) - 1) && shown.has(Math.floor(n / 2))).toBe(true);
      }
    }
  });

  it("starts at the kept start and ends at the kept end", () => {
    const src = SOURCES[0];
    const plan = framePlan(src.times, src.duration, { start: src.times[30], end: src.times[90], cuts: [], speed: 1, scale: 1 }, 30)!;
    expect([plan.source[0], plan.source[plan.source.length - 1], plan.source.length]).toEqual([30, 89, 60]);
    expect(sourceRange(plan)).toEqual({ first: 30, last: 89 });
  });

  it("refuses an edit list that keeps less than one frame at the highest rate, and frame times it cannot use", () => {
    const src = SOURCES[0];
    expect(framePlan(src.times, src.duration, { ...noEdits(src.duration), start: S, end: S + MIN_OUTPUT_US - 1 }, 30)).toBeNull();
    expect(framePlan(src.times, src.duration, { ...noEdits(src.duration), start: S, end: S + MIN_OUTPUT_US }, 30)!.source.length).toBe(1);
    expect(framePlan(src.times, src.duration, { ...noEdits(src.duration), cuts: [{ from: 0, to: src.duration }] }, 30)).toBeNull();
    expect(framePlan([], S, noEdits(S), 30)).toBeNull();
    expect(framePlan([0, 0, 33_333], S, noEdits(S), 30)).toBeNull();
    expect(frameTimesProblem([])).toBe("none");
    expect(frameTimesProblem([0, 5, 5])).toBe("same_time");
    expect(frameTimesProblem([0, 9, 5])).toBe("order");
    expect(frameTimesProblem([0, 5, 9])).toBeNull();
  });

  it("an unknown speed or scale is taken as 1", () => {
    const src = SOURCES[0];
    expect(Array.from(framePlan(src.times, src.duration, { ...noEdits(src.duration), speed: 3 }, 30)!.source)).toEqual(Array.from(framePlan(src.times, src.duration, noEdits(src.duration), 30)!.source));
    expect(outputSize(1280, 720, 0.33)).toEqual(outputSize(1280, 720, 1));
  });
});

describe("a variable-rate source and the ten-minute limit", () => {
  it("takes the rate from the median gap: a screen recording of 60 fps bursts between long holds is made at 60, not at its average", () => {
    // Ten bursts of 30 frames at 60 fps, each followed by a 2 s hold: an average of about 12 frames a second.
    const times: number[] = [];
    let t = 0;
    for (let burst = 0; burst < 10; burst++) {
      for (let i = 0; i < 30; i++) times.push(Math.round((t += S / 60)));
      t += 2 * S;
    }
    const duration = times[times.length - 1] + S / 60;
    const average = (times.length * S) / duration;
    expect(Math.round(average)).toBeLessThan(15);
    expect(outputRate(sourceRate(times, duration))).toBe(60);
    // With the average the bursts would lose frames: at 60 every burst frame is shown.
    const plan = framePlan(times, duration, noEdits(duration), outputRate(sourceRate(times, duration)))!;
    expect(new Set(plan.source).size).toBe(times.length);
    const atAverage = framePlan(times, duration, noEdits(duration), outputRate(average))!;
    expect(new Set(atAverage.source).size).toBeLessThan(times.length);
  });

  it("refuses a new clip over ten minutes (a slow speed, a source a little over 600 s), and takes one of exactly ten", () => {
    const at30 = (seconds: number) => constant(30, seconds, 15360);
    expect(framePlan(at30(400), 400 * S, { ...noEdits(400 * S), speed: 0.5 }, 30)).toBeNull();
    expect(framePlan(at30(300), 300 * S, { ...noEdits(300 * S), speed: 0.5 }, 30)!.duration).toBe(MAX_OUTPUT_US);
    const over = Math.round(600.5 * 30);
    const times = Array.from({ length: over }, (_, i) => Math.round((i * S) / 30));
    expect(framePlan(times, 600.5 * S, noEdits(600.5 * S), 30)).toBeNull();
    expect(framePlan(times, 600.5 * S, { ...noEdits(600.5 * S), end: 600 * S }, 30)!.duration).toBe(MAX_OUTPUT_US);
  });
});

describe("the kept stretches, the rate and the size", () => {
  it("keptSpans: inside the start and end, cuts sorted and merged, nothing empty", () => {
    const e = (start: number, end: number, cuts: [number, number][]) => ({ start, end, cuts: cuts.map(([from, to]) => ({ from, to })), speed: 1, scale: 1 });
    expect(keptSpans(e(0, 100, []), 100)).toEqual([{ from: 0, to: 100 }]);
    expect(keptSpans(e(10, 90, [[20, 30], [25, 40], [80, 120]]), 100)).toEqual([{ from: 10, to: 20 }, { from: 40, to: 80 }]);
    expect(keptSpans(e(10, 90, [[50, 40]]), 100)).toEqual([{ from: 10, to: 40 }, { from: 50, to: 90 }]);
    expect(keptSpans(e(-5, 500, []), 100)).toEqual([{ from: 0, to: 100 }]);
    expect(keptSpans(e(60, 40, []), 100)).toEqual([]);
    expect(keptSpans(e(0, 100, [[0, 100]]), 100)).toEqual([]);
    // Every combination of a few cut ends: the kept and cut parts tile [start, end) exactly.
    const pts = [0, 10, 25, 50, 75, 90, 100];
    for (const a of pts) for (const b of pts) for (const c of pts) for (const d of pts) {
      const spans = keptSpans(e(10, 90, [[a, b], [c, d]]), 100);
      for (let i = 0; i < spans.length; i++) {
        expect(spans[i].to > spans[i].from).toBe(true);
        if (i > 0) expect(spans[i].from > spans[i - 1].to).toBe(true);
        expect(spans[i].from >= 10 && spans[i].to <= 90).toBe(true);
      }
      for (let x = 10; x < 90; x++) {
        const inCut = (x >= Math.min(a, b) && x < Math.max(a, b)) || (x >= Math.min(c, d) && x < Math.max(c, d));
        expect(spans.some((s) => x >= s.from && x < s.to), `${x} ${a} ${b} ${c} ${d}`).toBe(!inCut);
      }
    }
  });

  it("outputDuration is the kept time over the speed", () => {
    expect(outputDuration({ start: 0, end: 10 * S, cuts: [{ from: 2 * S, to: 4 * S }], speed: 2, scale: 1 }, 10 * S)).toBe(4 * S);
    expect(outputDuration({ ...noEdits(14_200_000), speed: 0.25 }, 14_200_000)).toBe(56_800_000);
  });

  it("the rate: the source's rounded, from 1 to 60, 30 when it cannot tell", () => {
    expect([outputRate(29.97), outputRate(59.94), outputRate(144), outputRate(0.2), outputRate(NaN), outputRate(0)]).toEqual([30, 60, MAX_RATE, 1, 30, 30]);
    expect(sourceRate(constant(30, 4, 15360), 4 * S)).toBeCloseTo(30, 2);
    expect(sourceRate([0], S)).toBe(30);
  });

  it("the size: even sides of at least 2; at 100% the source's pixels, an odd side padded by one", () => {
    expect(outputSize(1280, 752, 1)).toEqual({ width: 1280, height: 752, drawWidth: 1280, drawHeight: 752 });
    expect(outputSize(1281, 751, 1)).toEqual({ width: 1282, height: 752, drawWidth: 1281, drawHeight: 751 });
    expect(outputSize(1280, 752, 0.75)).toEqual({ width: 960, height: 564, drawWidth: 960, drawHeight: 564 });
    expect(outputSize(1281, 751, 0.5)).toEqual({ width: 640, height: 374, drawWidth: 640, drawHeight: 374 });
    expect(outputSize(3, 3, 0.25)).toEqual({ width: 2, height: 2, drawWidth: 2, drawHeight: 2 });
    for (const scale of SCALES) for (let w = 1; w < 80; w += 7) for (let h = 1; h < 80; h += 5) {
      const o = outputSize(w, h, scale);
      expect(o.width % 2 === 0 && o.height % 2 === 0 && o.width >= 2 && o.height >= 2 && o.drawWidth <= o.width && o.drawHeight <= o.height).toBe(true);
    }
  });
});
