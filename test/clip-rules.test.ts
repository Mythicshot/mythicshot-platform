// The clip editor's pure decisions and encoder rules (src/clip/decide.ts, encode-rules.ts, avc.ts,
// preview-rules.ts, card W4a): which sources are refused and why, what the page may offer, how its
// buttons move the edit list, the H.264 levels and codec strings, the bitrate rule, the decoder
// record made from a keyframe, and the preview within the platform's own limits.
import { describe, expect, it } from "vitest";
import { avcRecord, avcRecordFromKeyframe, lengthPrefixedUnits } from "../src/clip/avc.ts";
import { MAX_SOURCE_US, canSave, editProblem, changed, cutOut, endHere, frameAt, itemMode, sourceProblem, soundRemoved, startHere, tidyCuts, trackAt, withScale, withSpeed, type SourceInfo } from "../src/clip/decide.ts";
import { DENSITY, LIMIT_SHARE, MAX_BITRATE, MIN_BITRATE, chooseBitrate, codecCandidates, estimatedBytes, keyframeEvery, levelFor, macroblocks, retryBitrate } from "../src/clip/encode-rules.ts";
import { MIN_OUTPUT_US, noEdits } from "../src/clip/plan.ts";
import { PREVIEW_MAX_BYTES, PREVIEW_MAX_SIDE, previewSize } from "../src/clip/preview-rules.ts";
import { PREVIEW_RULE } from "../src/media.ts";

const S = 1_000_000;
const INFO: SourceInfo = { codec: "avc", width: 1280, height: 752, rotation: 0, flipped: false, squarePixels: true, sound: false, decodable: true, duration: 14_200_000, frameTimes: Array.from({ length: 426 }, (_, i) => Math.round((i * S) / 30)) };
const OK = { ok: true as const, codec: "avc1.640028", format: "avc" as const };

describe("which sources are refused", () => {
  it("takes an H.264 clip as the app makes it, and refuses each thing it cannot keep, first reason first", () => {
    expect(sourceProblem(INFO)).toBeNull();
    const cases: [Partial<SourceInfo> | null, string][] = [
      [null, "unreadable"],
      [{ codec: "hevc" }, "not_h264"],
      [{ codec: null }, "not_h264"],
      [{ rotation: 90 }, "rotated"],
      [{ rotation: 360 }, "ok"],
      [{ flipped: true }, "rotated"],
      [{ squarePixels: false }, "odd_pixels"],
      [{ width: 7680, height: 4320 }, "too_large"],
      [{ width: 4096, height: 2304 }, "ok"],
      [{ width: 1 }, "too_large"],
      [{ duration: MAX_SOURCE_US + 2 * S }, "too_long"],
      [{ duration: MAX_SOURCE_US + 500_000 }, "too_long"],
      [{ duration: MAX_SOURCE_US + 100_001 }, "too_long"],
      [{ duration: MAX_SOURCE_US + 33_334 }, "ok"],
      [{ duration: 0 }, "too_long"],
      [{ frameTimes: [] }, "frames"],
      [{ frameTimes: [0, 10, 10] }, "frames"],
      [{ decodable: false }, "cannot_decode"],
      [{ sound: true }, "ok"],
    ];
    for (const [change, want] of cases) {
      const got = sourceProblem(change === null ? null : { ...INFO, ...change });
      expect(got ?? "ok", JSON.stringify(change)).toBe(want);
    }
    expect(soundRemoved({ ...INFO, sound: true })).toBe(true);
    expect(soundRemoved(INFO)).toBe(false);
  });

  it("an MP4 clip is edited, a GIF gets the plain not-yet state, an image is no clip", () => {
    expect(itemMode({ kind: "clip", content_type: "video/mp4" })).toBe("edit");
    expect(itemMode({ kind: "clip", content_type: "image/gif" })).toBe("gif");
    expect(itemMode({ kind: "image", content_type: "image/png" })).toBe("not_clip");
  });

  it("Replace and Save only with a browser that can, a source that can be made, an edit list that keeps a frame, and nothing under way", () => {
    const base = { support: OK, problem: null, edits: noEdits(INFO.duration), duration: INFO.duration, busy: false };
    expect(canSave(base)).toBe(true);
    expect(canSave({ ...base, support: null })).toBe(false);
    expect(canSave({ ...base, support: { ok: false, reason: "trial_failed" } })).toBe(false);
    expect(canSave({ ...base, problem: "rotated" })).toBe(false);
    expect(canSave({ ...base, problem: undefined })).toBe(false);
    expect(canSave({ ...base, busy: true })).toBe(false);
    expect(canSave({ ...base, edits: { ...base.edits, start: S, end: S + MIN_OUTPUT_US - 1 } })).toBe(false);
    // A new clip over ten minutes is refused before anything is made: 400 s at half speed.
    const long = 400 * S;
    expect(canSave({ ...base, duration: long, edits: { ...noEdits(long), speed: 0.5 }, rate: 30, width: 1280, height: 720 })).toBe(false);
    expect(canSave({ ...base, duration: long, edits: noEdits(long), rate: 30, width: 1280, height: 720 })).toBe(true);
  });

  it("an edit list is refused before making when the new clip would pass ten minutes, or its frame fits no H.264 level", () => {
    expect(editProblem({ ...noEdits(400 * S), speed: 0.5 }, 400 * S, 30, 1280, 720)).toBe("too_long");
    expect(editProblem({ ...noEdits(300 * S), speed: 0.5 }, 300 * S, 30, 1280, 720)).toBeNull();
    // 600.5 s of source at 1x: over; trimmed to 600 s: taken.
    expect(editProblem(noEdits(600_500_000), 600_500_000, 30, 1280, 720)).toBe("too_long");
    expect(editProblem({ ...noEdits(600_500_000), end: 600 * S }, 600_500_000, 30, 1280, 720)).toBeNull();
    // A very wide, thin picture: no level at 100%, one at 25%.
    expect(editProblem(noEdits(10 * S), 10 * S, 30, 8720, 64)).toBe("frame_size");
    expect(editProblem({ ...noEdits(10 * S), scale: 0.25 }, 10 * S, 30, 8720, 64)).toBeNull();
  });
});

describe("the buttons and the edit list", () => {
  const d = 10 * S;
  it("Start here and End here keep at least one frame and drop cuts outside", () => {
    const e = { ...noEdits(d), cuts: [{ from: S, to: 2 * S }, { from: 8 * S, to: 9 * S }] };
    expect(startHere(e, 3 * S)).toEqual({ ...e, start: 3 * S, cuts: [{ from: 8 * S, to: 9 * S }] });
    expect(endHere(e, 7 * S, d)).toEqual({ ...e, end: 7 * S, cuts: [{ from: S, to: 2 * S }] });
    expect(startHere({ ...noEdits(d), end: 5 * S }, 6 * S).start).toBe(5 * S - MIN_OUTPUT_US);
    expect(endHere({ ...noEdits(d), start: 5 * S }, 4 * S, d).end).toBe(5 * S + MIN_OUTPUT_US);
    expect(changed(noEdits(d), d)).toBe(false);
    expect(changed(startHere(noEdits(d), S), d)).toBe(true);
    expect(changed(withSpeed(noEdits(d), 2), d)).toBe(true);
    expect(changed(withScale(noEdits(d), 0.5), d)).toBe(true);
  });

  it("Cut out a part: from the mark to now in either order, merged with a cut it touches, never everything", () => {
    const e = noEdits(d);
    expect(cutOut(e, 4 * S, 2 * S, d)!.cuts).toEqual([{ from: 2 * S, to: 4 * S }]);
    expect(cutOut(cutOut(e, 2 * S, 4 * S, d)!, 3 * S, 6 * S, d)!.cuts).toEqual([{ from: 2 * S, to: 6 * S }]);
    expect(cutOut(e, 0, d, d)).toBeNull();
    expect(cutOut(e, 3 * S, 3 * S, d)).toBeNull();
    expect(tidyCuts([{ from: 5, to: 1 }, { from: 9, to: 12 }, { from: -3, to: 0 }], 0, 10)).toEqual([{ from: 1, to: 5 }, { from: 9, to: 10 }]);
  });

  it("only the offered speeds and scales; the frame shown at a moment and where it is on the track", () => {
    expect(withSpeed(noEdits(d), 3).speed).toBe(1);
    expect(withSpeed(noEdits(d), 0.25).speed).toBe(0.25);
    expect(withScale(noEdits(d), 0.3).scale).toBe(1);
    expect(frameAt(INFO.frameTimes, 0)).toEqual({ frame: 1, of: 426 });
    expect(frameAt(INFO.frameTimes, 2_900_000)).toEqual({ frame: 88, of: 426 });
    expect(frameAt(INFO.frameTimes, 99 * S)).toEqual({ frame: 426, of: 426 });
    expect(frameAt([], 5)).toEqual({ frame: 0, of: 0 });
    expect([trackAt(-1, d), trackAt(d / 2, d), trackAt(2 * d, d), trackAt(5, 0)]).toEqual([0, 0.5, 1, 0]);
  });
});

describe("the encoder's rules", () => {
  it("the level is the lowest whose frame size, rate and bitrate allow the clip", () => {
    expect(macroblocks(1920, 1080)).toBe(120 * 68);
    expect(levelFor(1280, 720, 30, 4_000_000)).toBe(31);
    expect(levelFor(1920, 1080, 30, 6_000_000)).toBe(40);
    expect(levelFor(1920, 1080, 60, 6_000_000)).toBe(42);
    expect(levelFor(1920, 1080, 30, 30_000_000)).toBe(41);
    expect(levelFor(3840, 2160, 30, 20_000_000)).toBe(51);
    expect(levelFor(3840, 2160, 60, 20_000_000)).toBe(52);
    expect(levelFor(7680, 4320, 30, 20_000_000)).toBeNull();
    expect(levelFor(320, 240, 30, 500_000)).toBe(30);
    // Each side, in macroblocks, within the square root of eight times the frame size: 4.0 takes 256 (4096 px), 4.2 263, 5.1 543.
    expect(levelFor(4096, 64, 30, 2_000_000)).toBe(40);
    expect(levelFor(4112, 64, 30, 2_000_000)).toBe(42);
    expect(levelFor(8192, 64, 30, 2_000_000)).toBe(51);
    expect(levelFor(8720, 64, 30, 2_000_000)).toBeNull();
  });

  it("High, Main, then Constrained Baseline, each at its level, as codec strings", () => {
    expect(codecCandidates(1920, 1080, 30, 6_000_000)).toEqual(["avc1.640028", "avc1.4D0028", "avc1.42E028"]);
    expect(codecCandidates(1280, 720, 30, 2_000_000)).toEqual(["avc1.64001F", "avc1.4D001F", "avc1.42E01F"]);
    expect(codecCandidates(7680, 4320, 30, 1)).toEqual([]);
    expect([keyframeEvery(30), keyframeEvery(60), keyframeEvery(24), keyframeEvery(1)]).toEqual([60, 120, 48, 2]);
  });

  it(`the bitrate keeps the source's bits per pixel (×${DENSITY}), more for a faster speed, within ${MIN_BITRATE} and ${MAX_BITRATE} and ${LIMIT_SHARE} of the size limit`, () => {
    const src = { sourceBytes: 7_676_926, sourceDurationUs: 10 * S, sourceWidth: 1920, sourceHeight: 1080, width: 1920, height: 1080, speed: 1, outputDurationUs: 10 * S, maxBytes: 50 * 1024 * 1024 };
    const same = chooseBitrate(src)!;
    expect(same).toBe(Math.round(7_676_926 * 0.8 * DENSITY));
    expect(chooseBitrate({ ...src, width: 960, height: 540 })).toBe(Math.round(same / 4));
    expect(chooseBitrate({ ...src, speed: 2, outputDurationUs: 5 * S })).toBe(2 * same);
    expect(chooseBitrate({ ...src, speed: 0.5, outputDurationUs: 20 * S })).toBe(same);
    expect(chooseBitrate({ ...src, sourceBytes: 1000 })).toBe(MIN_BITRATE);
    expect(chooseBitrate({ ...src, sourceBytes: 500_000_000 })).toBe(MAX_BITRATE);
    // A 10-minute clip at the limit: held so the whole is LIMIT_SHARE of it.
    const long = chooseBitrate({ ...src, sourceBytes: 52_000_000, sourceDurationUs: 600 * S, outputDurationUs: 600 * S })!;
    expect(estimatedBytes(long, 600 * S)).toBeLessThanOrEqual(Math.ceil(LIMIT_SHARE * src.maxBytes));
    expect(chooseBitrate({ ...src, outputDurationUs: 2400 * S, maxBytes: 1_000_000 })).toBeNull();
  });

  it("the second try after the size limit: the bitrate times 0.85 times the limit over the size the first was heading for", () => {
    expect(retryBitrate(6_000_000, 50_000_000, 60_000_000)).toBe(Math.floor((6_000_000 * 0.85 * 50) / 60));
    expect(retryBitrate(300_000, 50_000_000, 100_000_000)).toBeNull();
  });
});

describe("the decoder record made from a keyframe", () => {
  const sps = Uint8Array.from([0x67, 0x64, 0x00, 0x1f, 0xac, 0x2c, 0xac, 0x05]);
  const pps = Uint8Array.from([0x68, 0xce, 0x3c, 0x30]);
  const unit = (u: Uint8Array) => [0, 0, (u.length >> 8) & 0xff, u.length & 0xff, ...u];
  const frame = Uint8Array.from([...unit(Uint8Array.from([0x09, 0x10])), ...unit(sps), ...unit(pps), ...unit(Uint8Array.from([0x65, 0x88, 0x84]))]);

  it("reads the units of the MP4 layout, and refuses lengths that do not add up", () => {
    expect(lengthPrefixedUnits(frame)!.map((u) => u[0] & 0x1f)).toEqual([9, 7, 8, 5]);
    expect(lengthPrefixedUnits(frame.subarray(0, frame.length - 1))).toBeNull();
    expect(lengthPrefixedUnits(Uint8Array.from([0, 0, 0, 0]))).toBeNull();
  });

  it("makes the record from the keyframe's own SPS and PPS, with the High profile's 4:2:0 8-bit fields", () => {
    const r = avcRecordFromKeyframe(frame)!;
    expect(Array.from(r)).toEqual([1, 0x64, 0x00, 0x1f, 0xff, 0xe1, 0, sps.length, ...sps, 1, 0, pps.length, ...pps, 0xfd, 0xf8, 0xf8, 0]);
    // Firefox's broken record carries each set's first byte twice; the one made here does not.
    expect(Array.from(r).slice(8, 10)).toEqual([0x67, 0x64]);
    // Baseline has no extra fields; a keyframe without parameter sets gives none.
    const base = Uint8Array.from([0x67, 0x42, 0xe0, 0x1f, 0x11]);
    expect(Array.from(avcRecord([base], [pps])).slice(-1)).toEqual([pps[pps.length - 1]]);
    expect(avcRecordFromKeyframe(Uint8Array.from(unit(Uint8Array.from([0x65, 1]))))).toBeNull();
    // Several parameter sets: each once, in order, the count in the record; the profile from the first.
    const sps2 = Uint8Array.from([0x67, 0x64, 0x00, 0x28, 0x01]);
    const pps2 = Uint8Array.from([0x68, 0x01]);
    const many = Uint8Array.from([...unit(sps), ...unit(pps), ...unit(sps2), ...unit(sps), ...unit(pps2), ...unit(Uint8Array.from([0x65, 9]))]);
    expect(Array.from(avcRecordFromKeyframe(many)!)).toEqual([1, 0x64, 0x00, 0x1f, 0xff, 0xe2, 0, sps.length, ...sps, 0, sps2.length, ...sps2, 2, 0, pps.length, ...pps, 0, pps2.length, ...pps2, 0xfd, 0xf8, 0xf8, 0]);
  });
});

describe("the preview picture", () => {
  it("is held to the platform's own preview limits", () => {
    expect([PREVIEW_MAX_BYTES, PREVIEW_MAX_SIDE]).toEqual([PREVIEW_RULE.maxBytes, PREVIEW_RULE.maxSide]);
    expect(previewSize(1920, 1080)).toEqual({ width: 512, height: 288 });
    expect(previewSize(1080, 1920, 256)).toEqual({ width: 144, height: 256 });
    expect(previewSize(300, 200)).toEqual({ width: 300, height: 200 });
    expect(previewSize(4000, 2, 512)).toEqual({ width: 512, height: 1 });
  });
});
