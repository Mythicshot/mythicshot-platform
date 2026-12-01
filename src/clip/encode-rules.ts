// How the clip editor's worker encodes the new clip (card W4a), as pure rules: the H.264 codec
// strings it tries and in which order, the level that fits a size and a rate, the bitrate, the
// keyframes. To match the Windows app's shared clips (crates/recording/src/export.rs: H.264 in MP4,
// 4:2:0, even sides, constant frame rate, no sound, the index at the front), which the browser's
// own encoder writes and Mediabunny puts into the file. test/clip-rules.test.ts holds them.

/** The H.264 levels by their level_idc, with what each allows: macroblocks a frame, macroblocks a second, and the Main profile's bitrate in kbit/s. */
export const LEVELS = [
  { idc: 30, frame: 1620, rate: 40500, kbps: 10000 },
  { idc: 31, frame: 3600, rate: 108000, kbps: 14000 },
  { idc: 32, frame: 5120, rate: 216000, kbps: 20000 },
  { idc: 40, frame: 8192, rate: 245760, kbps: 20000 },
  { idc: 41, frame: 8192, rate: 245760, kbps: 50000 },
  { idc: 42, frame: 8704, rate: 522240, kbps: 50000 },
  { idc: 50, frame: 22080, rate: 589824, kbps: 135000 },
  { idc: 51, frame: 36864, rate: 983040, kbps: 240000 },
  { idc: 52, frame: 36864, rate: 2073600, kbps: 240000 },
] as const;

/** The profiles tried, best first: High, Main, then Constrained Baseline, each with its profile_idc and constraint byte as hex. */
export const PROFILES = [
  { name: "high", hex: "6400", factor: 1.25 },
  { name: "main", hex: "4D00", factor: 1 },
  { name: "baseline", hex: "42E0", factor: 1 },
] as const;

/** The most macroblocks a frame of the new clip may have: the highest level's. A larger frame is refused. */
export const MAX_FRAME_MACROBLOCKS = 36864;

/** Macroblocks (16 by 16 pixels) a frame of this size holds. */
export function macroblocks(width: number, height: number): number {
  return Math.ceil(width / 16) * Math.ceil(height / 16);
}

/**
 * The lowest level whose frame size, macroblock rate and (for `profileFactor`) bitrate allow this, or
 * null when none does. Each side, in macroblocks, is held to the square root of eight times the
 * level's frame size too (H.264 Annex A), so a very wide or very thin frame needs a higher level.
 */
export function levelFor(width: number, height: number, rate: number, bitrate: number, profileFactor = 1): number | null {
  const mbs = macroblocks(width, height);
  const side = Math.max(Math.ceil(width / 16), Math.ceil(height / 16));
  for (const l of LEVELS) {
    if (mbs <= l.frame && side <= Math.floor(Math.sqrt(8 * l.frame)) && mbs * rate <= l.rate && bitrate <= l.kbps * 1000 * profileFactor) return l.idc;
  }
  return null;
}

/** The codec strings to try, in order (High, Main, Constrained Baseline), each at the level that fits; empty when no level fits. */
export function codecCandidates(width: number, height: number, rate: number, bitrate: number): string[] {
  const out: string[] = [];
  for (const p of PROFILES) {
    const level = levelFor(width, height, rate, bitrate, p.factor);
    if (level !== null) out.push(`avc1.${p.hex}${level.toString(16).toUpperCase().padStart(2, "0")}`);
  }
  return out;
}

/** A keyframe every two seconds, as the Windows app's clips have: frame k is one when k is a multiple of this. */
export function keyframeEvery(rate: number): number {
  return Math.max(1, Math.round(rate * 2));
}

/** The bitrate never goes below this, so a tiny or still clip is not smeared. */
export const MIN_BITRATE = 250_000;
/** Nor above this: past it a screen clip gains nothing visible. */
export const MAX_BITRATE = 20_000_000;
/** The share of the size limit the target aims at, leaving room for an encoder that overshoots its target (Edge's hardware encoder came out 12 to 19% over in card W4a's runs). */
export const LIMIT_SHARE = 0.75;
/**
 * The multiple of the source's bits per pixel the new clip is given. 1 keeps the source's density
 * of bits; the measurements of card W4a (a 1080p screen clip with small text, against the Windows
 * app's own encode) chose it: see the report and test/clip-rules.test.ts.
 */
export const DENSITY = 1;

/**
 * The bitrate the encoder is asked for, in bits a second. From the source: its bits per pixel per
 * second of shown time (its bytes over its duration and its pixels) kept at the new size (times
 * DENSITY), times the speed above 1 (more source shown each second; a slower speed repeats frames,
 * which cost almost nothing, so it is not lowered), between MIN_BITRATE and MAX_BITRATE, then held
 * so the whole clip stays within LIMIT_SHARE of `maxBytes`. Null when even MIN_BITRATE would not
 * fit: such an edit is refused before any work.
 */
export function chooseBitrate(o: {
  sourceBytes: number;
  sourceDurationUs: number;
  sourceWidth: number;
  sourceHeight: number;
  width: number;
  height: number;
  speed: number;
  outputDurationUs: number;
  maxBytes: number;
}): number | null {
  const seconds = Math.max(o.sourceDurationUs, 1) / 1_000_000;
  const sourceBps = (o.sourceBytes * 8) / seconds;
  const pixels = (o.width * o.height) / Math.max(1, o.sourceWidth * o.sourceHeight);
  const wanted = sourceBps * pixels * DENSITY * Math.max(1, o.speed);
  const ceiling = Math.floor((o.maxBytes * 8 * LIMIT_SHARE) / (Math.max(o.outputDurationUs, 1) / 1_000_000));
  const target = Math.round(Math.min(MAX_BITRATE, Math.max(MIN_BITRATE, wanted)));
  if (ceiling < MIN_BITRATE) return null;
  return Math.min(target, ceiling);
}

/**
 * The bitrate of the one second try after the first passed the size limit: the first's, times 0.85,
 * times the limit over the size the first was heading for. Null when that falls under MIN_BITRATE:
 * the clip is then too large for this site at this scale and length.
 */
export function retryBitrate(bitrate: number, maxBytes: number, projectedBytes: number): number | null {
  const next = Math.floor((bitrate * 0.85 * maxBytes) / Math.max(1, projectedBytes));
  return next >= MIN_BITRATE ? next : null;
}

/** The size the page shows before the clip is made ("about"): the bitrate times the duration, in bytes. */
export function estimatedBytes(bitrate: number, outputDurationUs: number): number {
  return Math.round((bitrate * (outputDurationUs / 1_000_000)) / 8);
}
