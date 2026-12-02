// The clip editor's decisions (card W4a), as pure functions: what the support check found, whether a
// source can be made again and why not, what the page may offer for an item, and how the page's
// edit list moves with its buttons. No browser API, so test/clip-decide.test.ts runs them all; the
// worker (src/clip/worker.ts) and the page (src/clip/main.ts) only carry their results.
import { MAX_FRAME_MACROBLOCKS, MIN_BITRATE, codecCandidates, macroblocks } from "./encode-rules.ts";
import { MAX_OUTPUT_US, MIN_OUTPUT_US, SCALES, SPEEDS, frameTimesProblem, outputDuration, outputRate, outputSize, plannedDuration, type Edits, type Span } from "./plan.ts";

/** The longest clip the platform takes (CLIP_MAX_DURATION_MS in src/media.ts), in microseconds. */
export const MAX_SOURCE_US = 600_000_000;

/** What the support check found: everything needed, or the first thing missing. */
export type Support = { ok: true; codec: string; format: "avc" | "annexb" } | { ok: false; reason: "no_worker" | "no_webcodecs" | "no_h264" | "trial_failed" };

/** What the worker read of a source clip when it opened it. */
export type SourceInfo = {
  /** Mediabunny's codec name ("avc" for H.264), or null when it could not tell. */
  codec: string | null;
  width: number;
  height: number;
  /** Rotation in degrees from the file's matrix, and whether it is mirrored. */
  rotation: number;
  flipped: boolean;
  /** Whether its pixels are square (its stored and shown sizes agree). */
  squarePixels: boolean;
  /** Whether the file holds sound. */
  sound: boolean;
  /** The browser's decoder takes it. */
  decodable: boolean;
  /** Its length in microseconds and its frames' presentation times in microseconds, in order. */
  duration: number;
  frameTimes: readonly number[];
};

/** Why a source cannot be made again: each has its plain line on the page. */
export type SourceProblem = "unreadable" | "not_h264" | "rotated" | "odd_pixels" | "too_large" | "too_long" | "frames" | "cannot_decode";

/**
 * The first reason this source cannot be made again, or null. Refused, never silently changed: a
 * codec other than H.264, a rotated or mirrored picture, pixels that are not square, a frame larger
 * than the highest H.264 level allows, a clip longer than the platform takes, frames with no usable
 * times (none, out of order, or two at the same moment), and a stream this browser cannot decode.
 * Sound is not a reason: the new clip has none, and the page says so (soundRemoved).
 */
export function sourceProblem(info: SourceInfo | null): SourceProblem | null {
  if (info === null) return "unreadable";
  if (info.codec !== "avc") return "not_h264";
  if (info.rotation % 360 !== 0 || info.flipped) return "rotated";
  if (!info.squarePixels) return "odd_pixels";
  if (!(info.width >= 2 && info.height >= 2) || macroblocks(info.width, info.height) > MAX_FRAME_MACROBLOCKS) return "too_large";
  // A tenth of a second over ten minutes at most: the length a 600 s clip's last frame adds, never a clip the platform would refuse.
  if (!(info.duration > 0) || info.duration > MAX_SOURCE_US + 100_000) return "too_long";
  if (frameTimesProblem(info.frameTimes) !== null) return "frames";
  if (!info.decodable) return "cannot_decode";
  return null;
}

/** Whether the page says the new clip will have no sound: only when the source has some. */
export function soundRemoved(info: SourceInfo): boolean {
  return info.sound;
}

/** The item as GET /api/v1/media/{id} answers it, the fields the page reads. */
export type ItemView = { id: string; kind: string; content_type: string; title: string | null; bytes: number; width: number; height: number; duration_ms: number | null; access: string; stamped: boolean; last_replace?: string | null };

/** What the page does with an item: edit it, say a GIF is not yet editable, or say it is no clip. */
export function itemMode(item: Pick<ItemView, "kind" | "content_type">): "edit" | "gif" | "not_clip" {
  if (item.kind !== "clip") return "not_clip";
  if (item.content_type === "video/mp4") return "edit";
  return "gif";
}

/** Whether Replace and Save may be pressed: a source that can be made, a browser that can make it, an edit list that keeps something, and nothing under way. */
export function canSave(o: { support: Support | null; problem: SourceProblem | null | undefined; edits: Edits | null; duration: number; busy: boolean; rate?: number; width?: number; height?: number }): boolean {
  if (o.busy || o.support === null || !o.support.ok || o.problem !== null || o.edits === null) return false;
  return outputDuration(o.edits, o.duration) >= MIN_OUTPUT_US && editProblem(o.edits, o.duration, o.rate ?? 30, o.width ?? 2, o.height ?? 2) === null;
}

/** Why this edit list cannot be made, before anything is made: a new clip over ten minutes, or a frame no H.264 level allows at this scale and rate. */
export type EditProblem = "too_long" | "frame_size";

export function editProblem(edits: Edits, duration: number, rate: number, width: number, height: number): EditProblem | null {
  if (plannedDuration(edits, duration, rate) > MAX_OUTPUT_US) return "too_long";
  const size = outputSize(width, height, edits.scale);
  if (codecCandidates(size.width, size.height, outputRate(rate), MIN_BITRATE).length === 0) return "frame_size";
  return null;
}

/** Whether the edit list changes anything at all. */
export function changed(edits: Edits, duration: number): boolean {
  return edits.start > 0 || edits.end < duration || edits.cuts.length > 0 || edits.speed !== 1 || edits.scale !== 1;
}

/** "Start here": the kept start moves to `at`, which must leave something before the end; cuts before it go. */
export function startHere(edits: Edits, at: number): Edits {
  const start = Math.max(0, Math.min(Math.round(at), edits.end - MIN_OUTPUT_US));
  return { ...edits, start, cuts: tidyCuts(edits.cuts, start, edits.end) };
}

/** "End here": the kept end moves to `at`, which must leave something after the start; cuts after it go. */
export function endHere(edits: Edits, at: number, duration: number): Edits {
  const end = Math.min(duration, Math.max(Math.round(at), edits.start + MIN_OUTPUT_US));
  return { ...edits, end, cuts: tidyCuts(edits.cuts, edits.start, end) };
}

/**
 * "Cut out a part": the first press marks where the part starts (`mark`), the second, at another
 * moment, cuts from the mark to there (whichever comes first). A part that would leave less than
 * MIN_OUTPUT_US of the clip is not cut. Cuts are kept within the kept start and end, merged where
 * they touch.
 */
export function cutOut(edits: Edits, mark: number, at: number, duration: number): Edits | null {
  const from = Math.max(edits.start, Math.min(mark, at));
  const to = Math.min(edits.end, Math.max(mark, at));
  if (to - from < 1) return null;
  const next = { ...edits, cuts: tidyCuts([...edits.cuts, { from: Math.round(from), to: Math.round(to) }], edits.start, edits.end) };
  return outputDuration(next, duration) >= MIN_OUTPUT_US ? next : null;
}

/** The speed and scale as the page's lists give them: one of the offered values, else 1. */
export function withSpeed(edits: Edits, speed: number): Edits {
  return { ...edits, speed: (SPEEDS as readonly number[]).includes(speed) ? speed : 1 };
}
export function withScale(edits: Edits, scale: number): Edits {
  return { ...edits, scale: (SCALES as readonly number[]).includes(scale) ? scale : 1 };
}

/** Cuts clipped to [start, end), sorted, merged where they meet, none empty. */
export function tidyCuts(cuts: readonly Span[], start: number, end: number): Span[] {
  const inside = cuts
    .map((c) => ({ from: Math.max(start, Math.min(c.from, c.to)), to: Math.min(end, Math.max(c.from, c.to)) }))
    .filter((c) => c.to > c.from)
    .sort((a, b) => a.from - b.from);
  const out: Span[] = [];
  for (const c of inside) {
    const last = out[out.length - 1];
    if (last !== undefined && c.from <= last.to) last.to = Math.max(last.to, c.to);
    else out.push({ ...c });
  }
  return out;
}

/** Where a moment of the source lands on the timeline, from 0 to 1. */
export function trackAt(at: number, duration: number): number {
  return duration > 0 ? Math.min(1, Math.max(0, at / duration)) : 0;
}

/** The frame a moment is in (1-based, as the mockup counts) and how many there are: the last frame that starts at or before it. */
export function frameAt(frameTimes: readonly number[], at: number): { frame: number; of: number } {
  let lo = 0;
  let hi = frameTimes.length - 1;
  if (hi < 0) return { frame: 0, of: 0 };
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1;
    if (frameTimes[mid] <= at) lo = mid;
    else hi = mid - 1;
  }
  return { frame: lo + 1, of: frameTimes.length };
}
