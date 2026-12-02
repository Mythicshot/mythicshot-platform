// The clip editor's frame plan (Plan 18b, card W4a): which source frame each frame of the new clip
// shows, from the edit list (trim the start and end, cut out parts, speed) and the source's own
// frame times. Pure, no browser API: the worker (src/clip/worker.ts) runs it before decoding, and
// test/clip-plan.test.ts holds it to its rules exhaustively.
//
// Times are whole microseconds throughout, as WebCodecs counts them. The new clip has a constant
// frame rate, as the Windows app's clips have (crates/recording/src/export.rs: 30 by default, at
// most 60): frame k starts at k / rate seconds. The source time it shows is found by walking the
// kept stretches of the source in order, each played at the chosen speed, and the frame shown is the
// one a player would show at that moment: the last source frame that starts at or before it. So a
// slower speed shows a frame more than once and a faster one skips frames, and the plan never goes
// backwards: decoding once, in order, holding one frame at a time, is enough to make the clip.

/** A part cut out of the clip, in source microseconds: `from` inclusive, `to` exclusive. */
export type Span = { from: number; to: number };

/** The edit list: the kept start and end, the parts cut out, the speed and the scale. */
export type Edits = { start: number; end: number; cuts: readonly Span[]; speed: number; scale: number };

/** The speeds the page offers, as the mockup lists them. */
export const SPEEDS = [0.25, 0.5, 1, 1.5, 2, 4] as const;
/** The scales the page offers, as the mockup lists them. */
export const SCALES = [1, 0.75, 0.5, 0.25] as const;
/** The highest frame rate of a new clip, as the Windows app's. */
export const MAX_RATE = 60;
/** How far after a moment a frame may start and still count as shown at it: more than the rounding of a time base of 1/1000 s. */
export const SLACK_US = 1000;
/** The shortest new clip, in microseconds: one frame at the highest rate. Shorter is refused. */
export const MIN_OUTPUT_US = Math.ceil(1_000_000 / MAX_RATE);

/** The edit list of an untouched clip of `duration` microseconds. */
export function noEdits(duration: number): Edits {
  return { start: 0, end: duration, cuts: [], speed: 1, scale: 1 };
}

/**
 * The stretches of the source the edit list keeps, in order, none empty and none touching: [start,
 * end) less every cut, each cut first clipped to [0, duration]. Empty when nothing is kept.
 */
export function keptSpans(edits: Edits, duration: number): Span[] {
  const start = clamp(Math.round(edits.start), 0, duration);
  const end = clamp(Math.round(edits.end), 0, duration);
  if (end <= start) return [];
  const cuts = edits.cuts
    .map((c) => ({ from: clamp(Math.round(Math.min(c.from, c.to)), start, end), to: clamp(Math.round(Math.max(c.from, c.to)), start, end) }))
    .filter((c) => c.to > c.from)
    .sort((a, b) => a.from - b.from);
  const kept: Span[] = [];
  let at = start;
  for (const c of cuts) {
    if (c.from > at) kept.push({ from: at, to: c.from });
    at = Math.max(at, c.to);
  }
  if (end > at) kept.push({ from: at, to: end });
  return kept;
}

/** How long the new clip is, in microseconds: the kept source time divided by the speed. */
export function outputDuration(edits: Edits, duration: number): number {
  const kept = keptSpans(edits, duration).reduce((sum, s) => sum + (s.to - s.from), 0);
  return Math.round(kept / validSpeed(edits.speed));
}

/** The new clip's frame rate: the source's, rounded, from 1 to MAX_RATE. */
export function outputRate(sourceRate: number): number {
  if (!Number.isFinite(sourceRate) || sourceRate <= 0) return 30;
  return clamp(Math.round(sourceRate), 1, MAX_RATE);
}

/**
 * The source's frame rate from its frame times: one second over the median gap between frames, so
 * a recording of a mostly still screen (long holds between bursts) keeps the rate of its bursts
 * instead of an average that the holds pull down; 30 for fewer than two frames.
 */
export function sourceRate(frameTimes: readonly number[], duration: number): number {
  if (frameTimes.length < 2 || duration <= 0) return 30;
  const gaps: number[] = [];
  for (let i = 1; i < frameTimes.length; i++) gaps.push(frameTimes[i] - frameTimes[i - 1]);
  gaps.sort((a, b) => a - b);
  const mid = gaps.length >> 1;
  const median = gaps.length % 2 === 1 ? gaps[mid] : (gaps[mid - 1] + gaps[mid]) / 2;
  return median > 0 ? 1_000_000 / median : 30;
}

/** The longest new clip, in microseconds: the platform's ten minutes (CLIP_MAX_DURATION_MS in src/media.ts). */
export const MAX_OUTPUT_US = 600_000_000;

/** How long the new clip will be once made: its whole number of frames at the rate, in microseconds (what the plan makes and the create declares). */
export function plannedDuration(edits: Edits, duration: number, rate: number): number {
  const r = clamp(Math.round(rate), 1, MAX_RATE);
  const frames = Math.max(1, Math.round((outputDuration(edits, duration) * r) / 1_000_000));
  return Math.round((frames * 1_000_000) / r);
}

/**
 * The new clip's frame size, each side even and at least 2, and the size the source is drawn at
 * inside it. At 100% the source keeps its pixels and an odd side gets one row or column more at its
 * edge, as the Windows app pads (export.rs: pad=ceil(iw/2)*2); at a smaller scale the frame is the
 * source's times the scale, rounded down to even, and the source fills it.
 */
export function outputSize(width: number, height: number, scale: number): { width: number; height: number; drawWidth: number; drawHeight: number } {
  const s = (SCALES as readonly number[]).includes(scale) ? scale : 1;
  if (s === 1) return { width: Math.max(2, Math.ceil(width / 2) * 2), height: Math.max(2, Math.ceil(height / 2) * 2), drawWidth: width, drawHeight: height };
  const even = (v: number) => Math.max(2, Math.floor((v * s) / 2) * 2);
  return { width: even(width), height: even(height), drawWidth: even(width), drawHeight: even(height) };
}

/** What is wrong with a list of frame times (presentation order expected), or null: none, unsorted, or two at the same time. */
export function frameTimesProblem(frameTimes: readonly number[]): "none" | "order" | "same_time" | null {
  if (frameTimes.length === 0) return "none";
  for (let i = 1; i < frameTimes.length; i++) {
    if (frameTimes[i] === frameTimes[i - 1]) return "same_time";
    if (frameTimes[i] < frameTimes[i - 1]) return "order";
  }
  return null;
}

export type FramePlan = {
  /** The frame rate of the new clip. */
  rate: number;
  /** For each frame of the new clip, in order, the index of the source frame it shows: never decreasing. */
  source: Int32Array;
  /** Each new frame's start, in microseconds: k * 1,000,000 / rate, rounded. */
  times: Float64Array;
  /** The new clip's duration in microseconds: frames / rate. */
  duration: number;
};

/**
 * The frame plan. `frameTimes` are the source frames' presentation times in microseconds, sorted
 * and distinct (frameTimesProblem null); `duration` the source's length. Null when the edit list
 * keeps less than MIN_OUTPUT_US of the new clip, or makes one longer than MAX_OUTPUT_US. The number of frames is the new duration times
 * the rate, rounded, and at least one.
 */
export function framePlan(frameTimes: readonly number[], duration: number, edits: Edits, rate: number): FramePlan | null {
  if (frameTimesProblem(frameTimes) !== null) return null;
  const kept = keptSpans(edits, duration);
  const speed = validSpeed(edits.speed);
  const total = outputDuration(edits, duration);
  if (total < MIN_OUTPUT_US || plannedDuration(edits, duration, rate) > MAX_OUTPUT_US) return null;
  const r = clamp(Math.round(rate), 1, MAX_RATE);
  const frames = Math.max(1, Math.round((total * r) / 1_000_000));
  const source = new Int32Array(frames);
  const times = new Float64Array(frames);
  let span = 0;
  let spanStart = 0; // where the current span starts in the new clip
  let f = 0; // the source frame pointer: only ever moves forward
  for (let k = 0; k < frames; k++) {
    const t = (k * 1_000_000) / r;
    times[k] = Math.round(t);
    // The span the moment falls in; the last one takes whatever rounding leaves past its end.
    while (span < kept.length - 1 && t >= spanStart + (kept[span].to - kept[span].from) / speed) {
      spanStart += (kept[span].to - kept[span].from) / speed;
      span++;
    }
    const s = Math.min(kept[span].from + (t - spanStart) * speed, kept[span].to - 1);
    // A frame that starts within SLACK_US after the moment counts as started: frame times are rounded
    // to the file's time base (1/30 s is 33,333.3 µs, stored as 33,333 or 66,667; in a base of 1/1000
    // as 33,000 or 67,000), and without it every third frame of a 30 fps clip would show the frame before.
    // Never a frame that starts where the stretch ends: that one is cut.
    while (f < frameTimes.length - 1 && frameTimes[f + 1] <= s + SLACK_US && frameTimes[f + 1] < kept[span].to) f++;
    source[k] = f;
  }
  return { rate: r, source, times, duration: Math.round((frames * 1_000_000) / r) };
}

/** The first and last source frame a plan uses: the decoder needs nothing outside them. */
export function sourceRange(plan: FramePlan): { first: number; last: number } {
  return { first: plan.source[0], last: plan.source[plan.source.length - 1] };
}

function validSpeed(speed: number): number {
  return (SPEEDS as readonly number[]).includes(speed) ? speed : 1;
}

function clamp(v: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, v));
}
