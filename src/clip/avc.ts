// The H.264 decoder configuration record (avcC) of the new clip, made from the parameter sets the
// encoder put into its first keyframe (card W4a). Firefox 161's encoder on Windows hands WebCodecs a
// record whose parameter sets carry their first byte twice (seen in card W4a's runs: "67 67 64 00
// 1f..." for "67 64 00 1f..."), which ffmpeg reports as broken and Chromium refuses to decode, while
// the same parameter sets inside the keyframe are right. So the record is made here from those
// whenever the keyframe carries them, and the encoder's own is used only when it does not. Pure:
// test/clip-rules.test.ts holds it.

/** The NAL units of a length-prefixed (MP4 layout, 4-byte lengths) access unit, or null when the lengths do not add up. */
export function lengthPrefixedUnits(data: Uint8Array): Uint8Array[] | null {
  const out: Uint8Array[] = [];
  let at = 0;
  while (at < data.length) {
    if (at + 4 > data.length) return null;
    const len = ((data[at] << 24) >>> 0) + (data[at + 1] << 16) + (data[at + 2] << 8) + data[at + 3];
    at += 4;
    if (len < 1 || at + len > data.length) return null;
    out.push(data.subarray(at, at + len));
    at += len;
  }
  return out;
}

/** The profiles whose record carries the chroma and bit depth fields (ISO/IEC 14496-15). */
const EXTENDED_PROFILES = [100, 110, 122, 144];

/**
 * The avcC record for these parameter sets: version 1, the first SPS's profile, constraints and level,
 * 4-byte lengths, and for the High profiles the chroma and bit depth fields for 4:2:0 at 8 bits, which
 * is what a browser's encoder makes from a canvas.
 */
export function avcRecord(sps: readonly Uint8Array[], pps: readonly Uint8Array[]): Uint8Array {
  const extended = EXTENDED_PROFILES.includes(sps[0][1]);
  const size = 7 + sps.reduce((a, s) => a + 2 + s.length, 0) + pps.reduce((a, p) => a + 2 + p.length, 0) + (extended ? 4 : 0);
  const out = new Uint8Array(size);
  out.set([1, sps[0][1], sps[0][2], sps[0][3], 0xff, 0xe0 | sps.length], 0);
  let at = 6;
  for (const s of sps) {
    out.set([s.length >> 8, s.length & 0xff], at);
    out.set(s, at + 2);
    at += 2 + s.length;
  }
  out[at++] = pps.length;
  for (const p of pps) {
    out.set([p.length >> 8, p.length & 0xff], at);
    out.set(p, at + 2);
    at += 2 + p.length;
  }
  if (extended) out.set([0xfc | 1, 0xf8, 0xf8, 0], at);
  return out;
}

/**
 * The record made from the parameter sets in a keyframe of the MP4 layout: every SPS (type 7, at
 * least 4 bytes) and PPS (type 8), each once, in order. Null when the keyframe carries none of
 * either, or its lengths do not add up: the encoder's own record is used then.
 */
export function avcRecordFromKeyframe(data: Uint8Array): Uint8Array | null {
  const units = lengthPrefixedUnits(data);
  if (units === null) return null;
  const sps: Uint8Array[] = [];
  const pps: Uint8Array[] = [];
  const seen = (list: Uint8Array[], u: Uint8Array) => list.some((x) => x.length === u.length && x.every((b, i) => b === u[i]));
  for (const u of units) {
    const type = u[0] & 0x1f;
    if (type === 7 && u.length >= 4 && !seen(sps, u)) sps.push(u);
    if (type === 8 && u.length >= 1 && !seen(pps, u)) pps.push(u);
  }
  if (sps.length === 0 || pps.length === 0 || sps.length > 31 || pps.length > 255) return null;
  return avcRecord(sps, pps);
}
