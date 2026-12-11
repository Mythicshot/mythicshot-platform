// The note a touched-up picture carries (Plan 21, decision 6): when the saved picture holds an Erase or a
// Replace text object, one invisible line of text is written into the encoded file, without encoding
// its pixels again: in a PNG a text chunk (keyword "Comment") right after the header chunk, in a JPEG a
// comment segment after the application segments at its start. Nothing visible marks the picture. The
// note is not proof of anything (most upload sites strip it), and nothing may claim that it is.
// Tested in test/image-note.test.ts.
import { touchesUp, type Item } from "../draw/model.ts";

/** The note's text. Approved wording (Ember for Alex, 11 Dec 2026). */
export const TOUCH_NOTE = "Touched up in Mythicshot: erased or replaced content";

/** The note a picture with these items carries, or null when it has no touch-up. */
export const noteFor = (items: readonly Item[]): string | null => (touchesUp(items) ? TOUCH_NOTE : null);

const PNG_SIGNATURE = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const latin1 = (s: string) => Uint8Array.from(s, (c) => c.charCodeAt(0) & 255);

let table: Uint32Array | null = null;
function crc32(b: Uint8Array): number {
  if (table === null) {
    table = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
      table[n] = c >>> 0;
    }
  }
  let c = ~0;
  for (const x of b) c = table[(c ^ x) & 255] ^ (c >>> 8);
  return ~c >>> 0;
}

const u32 = (b: Uint8Array, i: number) => ((b[i] << 24) | (b[i + 1] << 16) | (b[i + 2] << 8) | b[i + 3]) >>> 0;
const isPng = (b: Uint8Array) => b.length >= 33 && PNG_SIGNATURE.every((v, i) => b[i] === v) && u32(b, 8) === 13 && b[12] === 0x49 && b[13] === 0x48 && b[14] === 0x44 && b[15] === 0x52;

/** Where a JPEG's application segments end (the note goes there), or -1 when this is no JPEG to write into (no frame and scan before its end). */
function jpegInsertAt(b: Uint8Array): number {
  if (b.length < 4 || b[0] !== 0xff || b[1] !== 0xd8) return -1;
  let at = 2;
  let insert = -1;
  while (at + 4 <= b.length) {
    if (b[at] !== 0xff) return -1;
    const marker = b[at + 1];
    if (marker === 0xd9 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd8)) return -1;
    const len = (b[at + 2] << 8) | b[at + 3];
    if (len < 2 || at + 2 + len > b.length) return -1;
    const app = marker >= 0xe0 && marker <= 0xef;
    if (!app && insert < 0) insert = at;
    // The scan: everything before it was read, and a frame came first.
    if (marker === 0xda) return insert;
    at += 2 + len;
  }
  return -1;
}

/** The encoded file with the note written into it; any other bytes (another format, a damaged file) unchanged. */
export function withNote(bytes: Uint8Array, note: string): Uint8Array {
  // Written once: a file that carries it already is left as it is.
  if (noteOf(bytes) === note) return bytes;
  const text = latin1(note);
  if (isPng(bytes)) {
    const data = new Uint8Array([...latin1("Comment"), 0, ...text]);
    const chunk = new Uint8Array(12 + data.length);
    const dv = new DataView(chunk.buffer);
    dv.setUint32(0, data.length);
    chunk.set(latin1("tEXt"), 4);
    chunk.set(data, 8);
    dv.setUint32(8 + data.length, crc32(chunk.subarray(4, 8 + data.length)));
    // After the header chunk (signature 8 bytes, IHDR 25), which must stay first.
    const out = new Uint8Array(bytes.length + chunk.length);
    out.set(bytes.subarray(0, 33));
    out.set(chunk, 33);
    out.set(bytes.subarray(33), 33 + chunk.length);
    return out;
  }
  const at = jpegInsertAt(bytes);
  if (at < 0 || text.length + 2 > 0xffff) return bytes;
  const seg = new Uint8Array(4 + text.length);
  seg.set([0xff, 0xfe, (text.length + 2) >> 8, (text.length + 2) & 255]);
  seg.set(text, 4);
  const out = new Uint8Array(bytes.length + seg.length);
  out.set(bytes.subarray(0, at));
  out.set(seg, at);
  out.set(bytes.subarray(at), at + seg.length);
  return out;
}

/** The note a file carries (its first PNG "Comment" text chunk, or its first JPEG comment before the scan), or null. */
export function noteOf(bytes: Uint8Array): string | null {
  const str = (b: Uint8Array) => String.fromCharCode(...b);
  if (isPng(bytes)) {
    let at = 8;
    while (at + 12 <= bytes.length) {
      const len = u32(bytes, at);
      const type = str(bytes.subarray(at + 4, at + 8));
      if (type === "tEXt") {
        const d = bytes.subarray(at + 8, at + 8 + len);
        const zero = d.indexOf(0);
        if (zero >= 0 && str(d.subarray(0, zero)) === "Comment") return str(d.subarray(zero + 1));
      }
      if (type === "IDAT" || type === "IEND") return null;
      at += 12 + len;
    }
    return null;
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  let at = 2;
  while (at + 4 <= bytes.length && bytes[at] === 0xff) {
    const marker = bytes[at + 1];
    const len = (bytes[at + 2] << 8) | bytes[at + 3];
    if (marker === 0xfe) return str(bytes.subarray(at + 4, at + 2 + len));
    if (marker === 0xda || len < 2) return null;
    at += 2 + len;
  }
  return null;
}
