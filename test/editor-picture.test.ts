// The tour editor's picture tools (card W3), the decisions that need no document
// (src/editor/picture.ts): the shapes drawn by pointer and keyboard, the pixels a box covers, what
// Apply makes and asks for, the encodings tried under the size limit, how a hidden part's pixels are
// destroyed (only averages of whole blocks of the part reach the new picture), what a crop drops,
// the check of a chosen file before anything decodes it, each answer's outcome, and the Publish
// dialog's picture line.
import { describe, expect, it } from "vitest";
import { STEP_IMAGE_RULE } from "../src/sniff.ts";
import { formatBytes } from "../src/usage.ts";
import {
  MAX_BYTES, MAX_SIDE, addQuery, applyPlan, arrowHead, blockSize, blur, boxFrom, cropFrom, cropLoss, encodings, fileCheck, firstFitting, hintOf, lineWidth, lossText, moveShape,
  newCrop, newShape, pictureMessage, pictureOutcome, pixelBox, pixelate, replaceQuery, resizeShape, shapeFrom, sharedText, type Shape,
} from "../src/editor/picture.ts";
import { changedPictures, runPictureFlow, staleDrawing } from "../src/editor/picture.ts";
import { CHANGES, PICTURE, changesText, sizeText } from "../src/editor/words.ts";

describe("picture tools: shapes", () => {
  it("a drag makes a box between its two points, inside the picture; a click is no shape", () => {
    expect(boxFrom({ x: 60, y: 10 }, { x: 20, y: 40 })).toEqual({ x: 20, y: 10, w: 40, h: 30 });
    expect(boxFrom({ x: -5, y: 50 }, { x: 120, y: 60 })).toEqual({ x: 0, y: 50, w: 100, h: 10 });
    expect(shapeFrom("rect", { x: 10, y: 10 }, { x: 30, y: 20 })).toEqual({ kind: "rect", x: 10, y: 10, w: 20, h: 10 });
    expect(shapeFrom("hide", { x: 10, y: 10 }, { x: 10.5, y: 30 })).toBeNull();
    expect(shapeFrom("arrow", { x: 10, y: 10 }, { x: 40, y: 30 })).toEqual({ kind: "arrow", x1: 10, y1: 10, x2: 40, y2: 30 });
    expect(shapeFrom("arrow", { x: 10, y: 10 }, { x: 10.2, y: 10.2 })).toBeNull();
    expect(cropFrom({ x: 10, y: 10 }, { x: 50, y: 60 })).toEqual({ x: 10, y: 10, w: 40, h: 50 });
    expect(cropFrom({ x: 10, y: 10 }, { x: 10, y: 60 })).toBeNull();
  });

  it("the keyboard makes a shape in the middle, moves it with the arrows and resizes it with Alt, always on the picture", () => {
    const box = newShape("highlight");
    expect(box).toEqual({ kind: "highlight", x: 35, y: 40, w: 30, h: 20 });
    expect(moveShape(box, 100, -100)).toEqual({ kind: "highlight", x: 70, y: 0, w: 30, h: 20 });
    expect(resizeShape(box, 100, -100)).toEqual({ kind: "highlight", x: 35, y: 40, w: 65, h: 1 });
    const arrow = newShape("arrow") as Extract<Shape, { kind: "arrow" }>;
    // An arrow moves whole, held at the edge by its farthest end; Alt moves its point.
    expect(moveShape(arrow, 100, 0)).toEqual({ kind: "arrow", x1: 80, y1: 60, x2: 100, y2: 40 });
    expect(resizeShape(arrow, 5, -5)).toEqual({ kind: "arrow", x1: 35, y1: 60, x2: 60, y2: 35 });
    expect(newCrop()).toEqual({ x: 10, y: 10, w: 80, h: 80 });
  });

  it("a box covers whole pixels, outward, at least one, inside the picture", () => {
    expect(pixelBox({ x: 10, y: 10, w: 20, h: 20 }, 1000, 500)).toEqual({ x: 100, y: 50, w: 200, h: 100 });
    expect(pixelBox({ x: 10.05, y: 10.05, w: 19.9, h: 19.9 }, 1000, 500)).toEqual({ x: 100, y: 50, w: 200, h: 100 });
    expect(pixelBox({ x: 99.99, y: 99.99, w: 0.01, h: 0.01 }, 1000, 500)).toEqual({ x: 999, y: 499, w: 1, h: 1 });
    expect(pixelBox({ x: 0, y: 0, w: 100, h: 100 }, 37, 11)).toEqual({ x: 0, y: 0, w: 37, h: 11 });
  });

  it("an arrow's head points at its end, a fixed size with the line", () => {
    const head = arrowHead(0, 0, 100, 0, 4);
    expect(head[0]).toEqual([100, 0]);
    expect(head[1][0]).toBeCloseTo(80);
    expect(head[1][1]).toBeCloseTo(11);
    expect(head[2][1]).toBeCloseTo(-11);
    expect(lineWidth(1920, 1080)).toBe(6);
    expect(lineWidth(64, 64)).toBe(3);
  });
});

describe("picture tools: Apply", () => {
  const W = 1920;
  const H = 1080;
  it("hides when a part is to be hidden or the picture cropped; a crop of the whole picture is none; nothing drawn is nothing to apply", () => {
    expect(applyPlan([], null, W, H)).toBeNull();
    expect(applyPlan([], { x: 0, y: 0, w: 100, h: 100 }, W, H)).toBeNull();
    expect(applyPlan([newShape("arrow"), newShape("rect")], null, W, H)).toEqual({ hide: false, crop: null, width: W, height: H });
    expect(applyPlan([newShape("arrow"), newShape("hide")], null, W, H)).toEqual({ hide: true, crop: null, width: W, height: H });
    expect(applyPlan([], { x: 10, y: 10, w: 50, h: 50 }, W, H)).toEqual({ hide: true, crop: { x: 192, y: 108, w: 960, h: 540 }, width: 960, height: 540 });
  });

  it("asks with the revision and the hash, and hide or the crop when it hides; an added step names the step it follows", () => {
    const sha = "a".repeat(64);
    expect(replaceQuery(7, sha, { hide: false, crop: null })).toBe(`?revision=7&sha256=${sha}`);
    expect(replaceQuery(7, sha, { hide: true, crop: null })).toBe(`?revision=7&sha256=${sha}&hide=1`);
    expect(replaceQuery(7, sha, { hide: true, crop: { x: 1, y: 2, w: 3, h: 4 } })).toBe(`?revision=7&sha256=${sha}&crop=1,2,3,4`);
    expect(replaceQuery(7, sha, null)).toBe(`?revision=7&sha256=${sha}`);
    expect(addQuery(3, sha, "st_" + "1".repeat(24))).toBe(`?revision=3&sha256=${sha}&after=st_${"1".repeat(24)}`);
  });

  it("keeps the picture's own type first, then JPEG at falling quality, and sends the first that fits the server's limit", () => {
    expect(MAX_BYTES).toBe(STEP_IMAGE_RULE.maxBytes);
    expect(MAX_SIDE).toBe(STEP_IMAGE_RULE.maxSide);
    expect(encodings("png")).toEqual([{ type: "png" }, { type: "jpg", quality: 0.92 }, { type: "jpg", quality: 0.85 }, { type: "jpg", quality: 0.75 }, { type: "jpg", quality: 0.6 }]);
    expect(encodings("jpg")[0]).toEqual({ type: "jpg", quality: 0.92 });
    expect(firstFitting([2_500_000, 1_900_000, 900_000])).toBe(1);
    expect(firstFitting([null, 2_000_000])).toBe(1);
    expect(firstFitting([2_000_001, 2_100_000, null])).toBe(-1);
    expect(firstFitting([0])).toBe(-1);
  });
});

describe("picture tools: a hidden part's pixels are destroyed", () => {
  const W = 40;
  const H = 30;
  const R = { x: 5, y: 3, w: 27, h: 21 };
  const B = 8;
  /** A picture of noise: every pixel different. */
  function noise(seed: number): Uint8ClampedArray {
    const d = new Uint8ClampedArray(W * H * 4);
    let s = seed;
    for (let i = 0; i < d.length; i++) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      d[i] = s & 255;
    }
    return d;
  }
  /** The same picture with the pixels inside each block of R put in another order: the same block averages, other pixels. */
  function shuffledBlocks(d: Uint8ClampedArray): Uint8ClampedArray {
    const out = d.slice();
    for (let by = R.y; by < R.y + R.h; by += B) {
      for (let bx = R.x; bx < R.x + R.w; bx += B) {
        const px: number[] = [];
        for (let y = by; y < Math.min(by + B, R.y + R.h); y++) for (let x = bx; x < Math.min(bx + B, R.x + R.w); x++) px.push((y * W + x) * 4);
        const rotated = [...px.slice(1), px[0]];
        px.forEach((at, i) => {
          for (let c = 0; c < 4; c++) out[at + c] = d[rotated[i] + c];
        });
      }
    }
    return out;
  }
  const inside = (x: number, y: number) => x >= R.x && x < R.x + R.w && y >= R.y && y < R.y + R.h;

  for (const [name, run] of [["pixelate", pixelate], ["blur", blur]] as const) {
    it(`${name}: only the averages of whole blocks of the part reach the result, nothing outside it changes or is read into it`, () => {
      const a = noise(1);
      const b = shuffledBlocks(a);
      expect(b).not.toEqual(a);
      const ra = a.slice();
      const rb = b.slice();
      run(ra, W, R, B);
      run(rb, W, R, B);
      // Two different pictures with the same block averages come out the same: nothing else of the part survives.
      expect(rb).toEqual(ra);
      // Outside the part, nothing changed; and the part's result does not depend on what is outside.
      const c = a.slice();
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) if (!inside(x, y)) for (let k = 0; k < 4; k++) c[(y * W + x) * 4 + k] = 0;
      run(c, W, R, B);
      for (let y = 0; y < H; y++) {
        for (let x = 0; x < W; x++) {
          for (let k = 0; k < 4; k++) {
            const i = (y * W + x) * 4 + k;
            if (inside(x, y)) expect(c[i]).toBe(ra[i]);
            else expect(ra[i]).toBe(a[i]);
          }
        }
      }
      // And the part is not its old pixels: almost every one changed.
      let same = 0;
      let all = 0;
      for (let y = R.y; y < R.y + R.h; y++) for (let x = R.x; x < R.x + R.w; x++) {
        all++;
        const i = (y * W + x) * 4;
        if (ra[i] === a[i] && ra[i + 1] === a[i + 1] && ra[i + 2] === a[i + 2]) same++;
      }
      expect(same / all).toBeLessThan(0.02);
    });
  }

  it("pixelating makes each block one colour", () => {
    const d = noise(3);
    pixelate(d, W, R, B);
    const first = Array.from(d.subarray((R.y * W + R.x) * 4, (R.y * W + R.x) * 4 + 4));
    for (let y = R.y; y < R.y + B; y++) for (let x = R.x; x < R.x + B; x++) expect(Array.from(d.subarray((y * W + x) * 4, (y * W + x) * 4 + 4))).toEqual(first);
  });

  it("the blocks are a fortieth of the shorter side, never under 8 pixels", () => {
    expect(blockSize(1920, 1080)).toBe(27);
    expect(blockSize(3840, 2160)).toBe(54);
    expect(blockSize(64, 64)).toBe(8);
  });
});

describe("picture tools: a crop", () => {
  const fields = { click: { x: 5, y: 5 }, spotlight: { x: 0, y: 0, w: 5, h: 5 }, notes: [{ kind: "text" as const, x: 2, y: 2, text: "a", size: 4, color: "#ffffff" }, { kind: "text" as const, x: 3, y: 3, text: "b", size: 4, color: "#ffffff" }], card: { title: "T", body: "", next_label: "Next", anchor: "point" as const, point: { x: 1, y: 1 }, placement: "auto" as const } };
  it("says what it removes from the step and what it moves to the edge, as the server applies it", () => {
    const lost = cropLoss(fields, { x: 20, y: 20, w: 50, h: 50 }, 1000, 500);
    expect(lost).toEqual({ pulse: true, spotlight: true, notes: 2, cardPoint: true, recorded: false });
    expect(lossText(lost)).toBe("Cropping removes the pulse, the spotlight and 2 notes. The card's spot moves to the edge of the picture.");
    expect(lossText({ pulse: false, spotlight: false, notes: 1, cardPoint: false, recorded: false })).toBe("Cropping removes 1 note.");
    expect(lossText(cropLoss(fields, null, 1000, 500))).toBe("");
    expect(lossText(cropLoss(fields, { x: 0, y: 0, w: 50, h: 50 }, 1000, 500))).toBe("");
  });

  it("after a hiding change, names the other steps that showed the same picture", () => {
    expect(sharedText([])).toBe("");
    expect(sharedText([4])).toBe("The same picture on step 4 was changed too.");
    expect(sharedText([4, 6, 9])).toBe("The same picture on steps 4, 6 and 9 was changed too.");
  });
});

describe("picture tools: a chosen file", () => {
  const png = (w: number, h: number, total: number) => {
    const be32 = (n: number) => [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255];
    const out = new Uint8Array(total);
    out.set([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, ...be32(13), 0x49, 0x48, 0x44, 0x52, ...be32(w), ...be32(h), 8, 6, 0, 0, 0]);
    return out;
  };
  it("is checked by its size and its own first bytes before anything decodes it", () => {
    expect(fileCheck(2_000_001, null)).toEqual({ ok: false, text: PICTURE.fileTooBig });
    expect(fileCheck(0, new Uint8Array())).toEqual({ ok: false, text: PICTURE.notPicture });
    expect(fileCheck(13, new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61, 1, 0, 1, 0, 0, 0, 0]))).toEqual({ ok: false, text: PICTURE.notPicture });
    expect(fileCheck(100, new TextEncoder().encode("<svg xmlns='http://www.w3.org/2000/svg'></svg>"))).toEqual({ ok: false, text: PICTURE.notPicture });
    expect(fileCheck(200, png(5000, 10, 200))).toEqual({ ok: false, text: PICTURE.tooWide });
    expect(fileCheck(200, png(1920, 1080, 200))).toEqual({ ok: true, type: "png", width: 1920, height: 1080 });
  });
});

describe("picture tools: answers", () => {
  const a = (status: number, data: unknown = null) => ({ status, data });
  it("each answer leads to one action", () => {
    expect(pictureOutcome(a(200), 200)).toBe("done");
    expect(pictureOutcome(a(201), 201)).toBe("done");
    expect(pictureOutcome(a(201), 200)).toBe("failed");
    expect(pictureOutcome(a(0), 200)).toBe("reread");
    expect(pictureOutcome(a(409, { error: "tour_changed" }), 200)).toBe("conflict");
    expect(pictureOutcome(a(404, { error: "not_found", detail: "no such tour" }), 200)).toBe("gone");
    expect(pictureOutcome(a(404, { error: "not_found", detail: "no such step" }), 200)).toBe("reread");
    expect(pictureOutcome(a(402, { error: "editor_not_in_plan" }), 200)).toBe("plan");
    expect(pictureOutcome(a(402, { error: "subscription_ended" }), 200)).toBe("ended");
    expect(pictureOutcome(a(401), 200)).toBe("signed_out");
    expect(pictureOutcome(a(403, { error: "terms_required" }), 200)).toBe("terms");
    expect(pictureOutcome(a(403, { error: "bad_csrf" }), 200)).toBe("failed");
    expect(pictureOutcome(a(413, { error: "storage_full" }), 200)).toBe("storage_full");
    expect(pictureOutcome(a(413, { error: "too_large" }), 200)).toBe("too_large");
    expect(pictureOutcome(a(400, { error: "too_many_steps" }), 201)).toBe("too_many");
    expect(pictureOutcome(a(400, { error: "bad_image" }), 200)).toBe("refused");
    expect(pictureOutcome(a(503, { error: "upgrade_pending" }), 200)).toBe("upgrade");
    expect(pictureOutcome(a(500), 200)).toBe("failed");
    expect(pictureOutcome(a(429, { error: "too_many_changes" }), 200)).toBe("failed");
  });

  it("the page words its own sentences, never the API's detail", () => {
    expect(pictureMessage("storage_full")).toBe(PICTURE.noRoom);
    expect(pictureMessage("too_large")).toBe(PICTURE.tooBig);
    expect(pictureMessage("too_many")).toBe(PICTURE.tooManySteps);
    expect(pictureMessage("upgrade")).toBe(PICTURE.upgrade);
    expect(pictureMessage("refused")).toBe(PICTURE.refused);
    expect(pictureMessage("failed")).toBeNull();
    expect(pictureMessage("conflict")).toBeNull();
  });

  it("the hint over the picture is the tool's; Obfuscate's is the mockup's", () => {
    expect(hintOf("hide")).toBe("Drag over what should be hidden. Enter to apply, Esc to cancel.");
    for (const t of ["arrow", "rect", "highlight", "crop"] as const) expect(hintOf(t)).toMatch(/\. Enter to apply, Esc to cancel\.$/);
  });
});

describe("picture tools: the list of changes", () => {
  it("writes sizes as the server does", () => {
    for (const n of [0, 1, 512, 1023, 1024, 1100, 217_088, 3_250_000, 2_000_000, 5 * 1024 ** 3]) expect(sizeText(n), String(n)).toBe(formatBytes(n));
  });

  it("names a changed picture in the mockup's form, with what the changed pictures weigh", () => {
    const steps = { text: 3, picture: 1, card: 0, pulse: 0, spotlight: 0, notes: 0, settings: 0, added: 0, removed: 0 };
    expect(changesText({ published: true, steps, picture_bytes: 212 * 1024, order: false, chapters: false, tour: ["theme.accent", "end"] })).toEqual(["3 steps: text changed", "1 step: picture changed (212 KB)", "Tour: accent colour, end card"]);
    expect(changesText({ published: true, steps: { ...steps, text: 0, picture: 2 }, picture_bytes: 3_250_000, order: false, chapters: false, tour: [] })).toEqual(["2 steps: picture changed (3.1 MB)"]);
    // A picture change alone is never "Nothing has changed".
    expect(changesText({ published: true, steps: { ...steps, text: 0 }, picture_bytes: 100, order: false, chapters: false, tour: [] })).toEqual([`1 step${CHANGES.picture} (100 bytes)`]);
    // An answer of a server before this card, with no bytes: the line without the size.
    expect(changesText({ published: true, steps: { ...steps, text: 0 }, order: false, chapters: false, tour: [] })).toEqual(["1 step: picture changed"]);
  });
});

describe("rework (review of card W3): the page's decisions", () => {
  it("S5: no block of a hidden part is smaller than the block size: the last one each way takes the rest, so a part of N blocks and one pixel leaves no pixel of its own", () => {
    const B = 8;
    const R = { x: 0, y: 0, w: 3 * B + 1, h: 2 * B + 1 };
    const W = R.w;
    const d = new Uint8ClampedArray(W * R.h * 4);
    let s = 7;
    for (let i = 0; i < d.length; i++) {
      s = (s * 1103515245 + 12345) & 0x7fffffff;
      d[i] = s & 255;
    }
    for (const run of [pixelate, blur]) {
      const out = d.slice();
      run(out, W, R, B);
      let same = 0;
      for (let i = 0; i < out.length; i += 4) if (out[i] === d[i] && out[i + 1] === d[i + 1] && out[i + 2] === d[i + 2]) same++;
      expect(same, run.name).toBe(0);
    }
    // Pixelated, the last column and row belong to the block before them: one colour with it.
    const p = d.slice();
    pixelate(p, W, R, B);
    const at = (x: number, y: number) => Array.from(p.subarray((y * W + x) * 4, (y * W + x) * 4 + 4));
    expect(at(W - 1, 0)).toEqual(at(W - 1 - B, 0));
    expect(at(0, R.h - 1)).toEqual(at(0, R.h - 1 - B));
    // A part smaller than one block is one block.
    const small = d.slice();
    pixelate(small, W, { x: 1, y: 1, w: 3, h: 3 }, B);
    expect(Array.from(small.subarray((1 * W + 1) * 4, (1 * W + 1) * 4 + 4))).toEqual(Array.from(small.subarray((3 * W + 3) * 4, (3 * W + 3) * 4 + 4)));
  });

  it("B3: a drawing is applied only to the picture it was drawn on: the step still there, the same size and the same picture", () => {
    const at = { id: "st_1", width: 100, height: 50, picture: "aaaaaaaaaaaaaaaa" };
    expect(staleDrawing(at, { ...at })).toBe(false);
    expect(staleDrawing(at, null)).toBe(true);
    expect(staleDrawing(at, { ...at, width: 99 })).toBe(true);
    expect(staleDrawing(at, { ...at, picture: "bbbbbbbbbbbbbbbb" })).toBe(true);
    expect(staleDrawing({ id: "st_1", width: 100, height: 50 }, { id: "st_1", width: 100, height: 50 })).toBe(false);
    expect(PICTURE.stale).toBe("The picture of this step changed while your drawing waited, so it was not applied. Draw again on the picture as it is now.");
  });

  it("B4: after the draft was read again, the steps whose picture changed are fetched again, told by the picture the server names", () => {
    const before = [{ id: "a", width: 10, height: 10, picture: "1111111111111111" }, { id: "b", width: 10, height: 10, picture: "2222222222222222" }, { id: "c", width: 10, height: 10 }];
    const after = [{ id: "a", width: 10, height: 10, picture: "1111111111111111" }, { id: "b", width: 10, height: 10, picture: "3333333333333333" }, { id: "c", width: 12, height: 10 }, { id: "d", width: 1, height: 1, picture: "4444444444444444" }];
    expect(changedPictures(before, after)).toEqual(["b", "c"]);
  });

  it("B6: the crop's line says that other steps showing the picture may lose marks too", () => {
    const lost = { pulse: true, spotlight: false, notes: 0, cardPoint: false, recorded: false };
    expect(lossText(lost, true)).toBe("Cropping removes the pulse. Other steps that show this picture may lose marks outside the crop.");
    expect(lossText({ ...lost, pulse: false }, true)).toBe("Other steps that show this picture may lose marks outside the crop.");
    expect(lossText({ ...lost, pulse: false }, false)).toBe("");
  });
});

describe("rework (review of card W3): a picture change's flow releases the queue and the page whatever happens", () => {
  type Io = Parameters<typeof runPictureFlow>[0];
  const io = (over: Partial<Io>, log: string[]): Io => ({
    whenIdle: async () => "idle",
    hold: (on) => void log.push(on ? "hold" : "release"),
    busy: (on) => void log.push(on ? "busy" : "free"),
    make: async () => ({ method: "PUT", path: "/x", blob: new Blob([]) }),
    send: async () => ({ status: 200, data: {} }),
    settle: async () => {},
    say: (t) => void log.push("say:" + t),
    done: () => void log.push("done"),
    ...over,
  });
  const cases: [string, Partial<Io>][] = [
    ["a change made", {}],
    ["the saves held", { whenIdle: async () => "held" }],
    ["no picture could be made", { make: async () => "no picture" }],
    ["making it threw", { make: async () => { throw new Error("canvas"); } }],
    ["sending it threw", { send: async () => { throw new Error("network"); } }],
    ["settling the answer threw", { settle: async () => { throw new Error("page"); } }],
  ];
  for (const [what, over] of cases) {
    it(what, async () => {
      const log: string[] = [];
      await runPictureFlow(io(over, log));
      expect(log[0], what).toBe("busy");
      expect(log.at(-1), what).toBe("done");
      expect(log.filter((l) => l === "free"), what).toHaveLength(1);
      // Every hold is released (once), and nothing is released that was not held.
      expect(log.filter((l) => l === "hold").length, what).toBe(log.filter((l) => l === "release").length);
    });
  }
});
