// The note a touched-up picture carries (Plan 21, decision 6: src/image/note.ts): an invisible line of
// text written into the encoded file without encoding its pixels again (a PNG text chunk right after
// the header chunk, a JPEG comment segment after the application segments), so the file is still a
// valid picture of the same pixels; only when the picture holds an Erase or Replace text object.
import { deflateSync, inflateSync } from "node:zlib";
import { describe, expect, it } from "vitest";
import { defaultStyle, type Item } from "../src/draw/model.ts";
import { TOUCH_NOTE, noteFor, noteOf, withNote } from "../src/image/note.ts";
import { imageInfo } from "../src/sniff.ts";

function crc32(b: Uint8Array): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type: string, data: Uint8Array): Uint8Array {
  const out = Buffer.alloc(12 + data.length);
  out.writeUInt32BE(data.length, 0);
  out.write(type, 4, "latin1");
  out.set(data, 8);
  out.writeUInt32BE(crc32(out.subarray(4, 8 + data.length)), 8 + data.length);
  return out;
}

/** A real PNG of w x h RGBA pixels (filter 0 on every row), with two IDAT chunks as encoders often write. */
function makePng(w: number, h: number, px: Uint8Array): Uint8Array {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 6, 0, 0, 0], 8);
  const raw = Buffer.alloc(h * (w * 4 + 1));
  for (let y = 0; y < h; y++) raw.set(px.subarray(y * w * 4, (y + 1) * w * 4), y * (w * 4 + 1) + 1);
  const z = deflateSync(raw);
  const half = Math.floor(z.length / 2);
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk("IHDR", ihdr), chunk("IDAT", z.subarray(0, half)), chunk("IDAT", z.subarray(half)), chunk("IEND", new Uint8Array(0))]);
}

/** Every chunk of a PNG, its CRC checked. */
function chunks(b: Uint8Array): { type: string; data: Uint8Array }[] {
  const buf = Buffer.from(b);
  expect(buf.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
  const out: { type: string; data: Uint8Array }[] = [];
  let at = 8;
  while (at < buf.length) {
    const len = buf.readUInt32BE(at);
    const type = buf.toString("latin1", at + 4, at + 8);
    expect(buf.readUInt32BE(at + 8 + len), type).toBe(crc32(buf.subarray(at + 4, at + 8 + len)));
    out.push({ type, data: buf.subarray(at + 8, at + 8 + len) });
    at += 12 + len;
  }
  expect(at).toBe(buf.length);
  return out;
}

function pixelsOf(b: Uint8Array): Uint8Array {
  const cs = chunks(b);
  const ihdr = Buffer.from(cs[0].data);
  const w = ihdr.readUInt32BE(0), h = ihdr.readUInt32BE(4);
  const raw = inflateSync(Buffer.concat(cs.filter((c) => c.type === "IDAT").map((c) => c.data)));
  const out = new Uint8Array(w * h * 4);
  for (let y = 0; y < h; y++) out.set(raw.subarray(y * (w * 4 + 1) + 1, (y + 1) * (w * 4 + 1)), y * w * 4);
  return out;
}

/** A JPEG's segments up to its scan, then the scan and everything after as one. */
function segments(b: Uint8Array): { marker: number; body: Uint8Array }[] {
  expect([b[0], b[1]]).toEqual([0xff, 0xd8]);
  const out: { marker: number; body: Uint8Array }[] = [];
  let at = 2;
  for (;;) {
    expect(b[at], `marker at ${at}`).toBe(0xff);
    const marker = b[at + 1];
    const len = (b[at + 2] << 8) | b[at + 3];
    out.push({ marker, body: b.subarray(at + 4, at + 2 + len) });
    if (marker === 0xda) {
      out.push({ marker: -1, body: b.subarray(at + 2 + len) });
      return out;
    }
    at += 2 + len;
  }
}

const seg = (m: number, body: number[]) => [0xff, m, (body.length + 2) >> 8, (body.length + 2) & 255, ...body];
/** A JPEG's structure as an encoder writes it: SOI, JFIF, a quantisation table, the frame, a Huffman table, the scan, its data, EOI. */
const JPEG = new Uint8Array([
  0xff, 0xd8,
  ...seg(0xe0, [0x4a, 0x46, 0x49, 0x46, 0, 1, 1, 0, 0, 1, 0, 1, 0, 0]),
  ...seg(0xdb, [0, ...Array.from({ length: 64 }, (_, i) => 1 + (i % 7))]),
  ...seg(0xc0, [8, 0, 40, 0, 60, 3, 1, 0x22, 0, 2, 0x11, 1, 3, 0x11, 1]),
  ...seg(0xc4, [0, ...Array(16).fill(0).map((_, i) => (i === 0 ? 1 : 0)), 0]),
  ...seg(0xda, [3, 1, 0, 2, 0x11, 3, 0x11, 0, 63, 0]),
  0x12, 0xff, 0x00, 0x34, 0xa5, 0x5a, 0xff, 0xd0, 0x77,
  0xff, 0xd9,
]);

const style = defaultStyle();

describe("the note in a touched-up picture", () => {
  it("is the approved line, written only when the picture holds an Erase or Replace text object", () => {
    expect(TOUCH_NOTE).toBe("Touched up in Mythicshot: erased or replaced content");
    const erase: Item = { id: 1, kind: "erase", x: 0, y: 0, w: 5, h: 5, mode: "lines", style };
    const rect: Item = { id: 2, kind: "rect", x: 0, y: 0, w: 5, h: 5, style };
    const hide: Item = { id: 3, kind: "obfuscate", x: 0, y: 0, w: 5, h: 5, mode: "blur", style };
    expect([noteFor([erase]), noteFor([rect, erase]), noteFor([rect, hide]), noteFor([])]).toEqual([TOUCH_NOTE, TOUCH_NOTE, null, null]);
  });

  it("a PNG: a text chunk right after the header, every chunk whole, the same pixels from the same image data", () => {
    const w = 17, h = 9;
    const px = new Uint8Array(w * h * 4).map((_, i) => (i * 37 + (i >> 4)) & 255);
    const file = makePng(w, h, px);
    const noted = withNote(file, TOUCH_NOTE);
    const cs = chunks(noted);
    expect(cs.map((c) => c.type)).toEqual(["IHDR", "tEXt", "IDAT", "IDAT", "IEND"]);
    expect(Buffer.from(cs[1].data).toString("latin1")).toBe(`Comment\0${TOUCH_NOTE}`);
    // The image data is untouched, byte for byte; the pixels decode the same; the site still reads its size.
    expect(Buffer.from(noted).subarray(0, 33)).toEqual(Buffer.from(file).subarray(0, 33));
    expect(Buffer.from(noted).subarray(33 + 12 + cs[1].data.length)).toEqual(Buffer.from(file).subarray(33));
    expect(Buffer.from(pixelsOf(noted)).equals(Buffer.from(px))).toBe(true);
    expect(imageInfo(noted)).toEqual({ type: "png", width: w, height: h });
    expect([noteOf(noted), noteOf(file)]).toEqual([TOUCH_NOTE, null]);
    // Written once: a file that has it already is left as it is.
    expect(withNote(noted, TOUCH_NOTE)).toEqual(noted);
    expect(withNote(withNote(JPEG, TOUCH_NOTE), TOUCH_NOTE)).toEqual(withNote(JPEG, TOUCH_NOTE));
  });

  it("a JPEG: a comment segment after the application segments, the rest of the file byte for byte as encoded", () => {
    const noted = withNote(JPEG, TOUCH_NOTE);
    const s = segments(noted);
    expect(s.map((x) => x.marker)).toEqual([0xe0, 0xfe, 0xdb, 0xc0, 0xc4, 0xda, -1]);
    expect(Buffer.from(s[1].body).toString("latin1")).toBe(TOUCH_NOTE);
    const without = Buffer.concat([Buffer.from(noted.subarray(0, 20)), Buffer.from(noted.subarray(20 + 4 + TOUCH_NOTE.length))]);
    expect(without.equals(Buffer.from(JPEG))).toBe(true);
    expect(imageInfo(noted)).toEqual({ type: "jpg", width: 60, height: 40 });
    expect([noteOf(noted), noteOf(JPEG)]).toEqual([TOUCH_NOTE, null]);
  });

  it("leaves anything else as it is: no file of another kind, no damaged file, nothing of no note", () => {
    const gif = new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0]);
    expect(withNote(gif, TOUCH_NOTE)).toEqual(gif);
    const cut = makePng(3, 3, new Uint8Array(36)).subarray(0, 20);
    expect(withNote(cut, TOUCH_NOTE)).toEqual(cut);
    const noSoi = JPEG.subarray(2);
    expect(withNote(noSoi, TOUCH_NOTE)).toEqual(noSoi);
    // A JPEG with no frame or scan before its end is not one to write into.
    expect(withNote(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]), TOUCH_NOTE)).toEqual(new Uint8Array([0xff, 0xd8, 0xff, 0xd9]));
  });
});
