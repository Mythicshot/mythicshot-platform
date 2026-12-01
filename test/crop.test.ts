// Cropping a step's picture (card W3): the geometry the editor shows before Apply and the server
// applies to every step that takes the cropped picture (src/crop.ts). A step's pulse, spotlight,
// notes and card point are kept in percent of the picture: each is moved so it stays on the same
// content, and what falls outside is dropped or held to the edge, and said.
import { describe, expect, it } from "vitest";
import { cropBox, cropOk, cropPoint, cropStep, type CropFields } from "../src/crop.ts";

const W = 1000;
const H = 500;
const C = { x: 100, y: 50, w: 400, h: 200 };

describe("crop: the rectangle", () => {
  it("is whole pixels, at least one on a side, inside the picture, and at most 4096 on a side", () => {
    expect(cropOk(C, W, H)).toBe(true);
    expect(cropOk({ x: 0, y: 0, w: W, h: H }, W, H)).toBe(true);
    for (const bad of [
      { x: -1, y: 0, w: 10, h: 10 },
      { x: 0, y: 0, w: 0, h: 10 },
      { x: 0, y: 0, w: 10, h: 0 },
      { x: 0.5, y: 0, w: 10, h: 10 },
      { x: 991, y: 0, w: 10, h: 10 },
      { x: 0, y: 491, w: 10, h: 10 },
      { x: Number.NaN, y: 0, w: 10, h: 10 },
    ]) expect(cropOk(bad, W, H), JSON.stringify(bad)).toBe(false);
    expect(cropOk({ x: 0, y: 0, w: 5000, h: 10 }, 6000, 100)).toBe(false);
  });
});

describe("crop: a point", () => {
  it("moves with the content and is null outside; the edges are inside", () => {
    // (30%, 30%) of 1000 x 500 is (300, 150): (200, 100) into the crop of 400 x 200, (50%, 50%).
    expect(cropPoint({ x: 30, y: 30 }, C, W, H)).toEqual({ x: 50, y: 50 });
    expect(cropPoint({ x: 10, y: 10 }, C, W, H)).toEqual({ x: 0, y: 0 });
    expect(cropPoint({ x: 50, y: 50 }, C, W, H)).toEqual({ x: 100, y: 100 });
    expect(cropPoint({ x: 5, y: 30 }, C, W, H)).toBeNull();
    expect(cropPoint({ x: 30, y: 60 }, C, W, H)).toBeNull();
  });

  it("is rounded to two decimals, as the recorder writes percentages", () => {
    expect(cropPoint({ x: 33.333, y: 20 }, C, W, H)).toEqual({ x: 58.33, y: 25 });
  });
});

describe("crop: a box", () => {
  it("is cut to the crop, and null when nothing of it is left", () => {
    // (20%, 20%) 30% x 20% is (200, 100) to (500, 200): inside the crop (100..500, 50..250) as (100, 50) 300 x 100.
    expect(cropBox({ x: 20, y: 20, w: 30, h: 20 }, C, W, H)).toEqual({ x: 25, y: 25, w: 75, h: 50 });
    // Half outside on the left: from 0 to 300 px across, 100..300 is kept.
    expect(cropBox({ x: 0, y: 20, w: 30, h: 20 }, C, W, H)).toEqual({ x: 0, y: 25, w: 50, h: 50 });
    expect(cropBox({ x: 60, y: 0, w: 10, h: 10 }, C, W, H)).toBeNull();
    // Touching the edge only is nothing left.
    expect(cropBox({ x: 0, y: 0, w: 10, h: 10 }, C, W, H)).toBeNull();
  });

  it("never ends past the picture once rounded", () => {
    const b = cropBox({ x: 10, y: 10, w: 40, h: 40 }, { x: 100, y: 50, w: 300, h: 150 }, W, H)!;
    expect(b.x + b.w).toBeLessThanOrEqual(100);
    expect(b.y + b.h).toBeLessThanOrEqual(100);
  });
});

describe("crop: a step's fields", () => {
  const fields = (over: Partial<CropFields> = {}): CropFields => ({
    click: { x: 30, y: 30 },
    spotlight: { x: 20, y: 20, w: 30, h: 20 },
    notes: [
      { kind: "text", x: 30, y: 30, text: "inside", size: 4, color: "#ffffff" },
      { kind: "text", x: 80, y: 80, text: "outside", size: 4, color: "#ffffff" },
      { kind: "bubble", x: 0, y: 20, w: 30, h: 20, tail: { x: 90, y: 90 }, text: "half", size: 3, color: "#1f2430", fill: "#ffffff" },
    ],
    card: { title: "T", body: "", next_label: "Next", anchor: "point", point: { x: 90, y: 90 }, placement: "auto" },
    recorded_click: { x: 30, y: 30 },
    ...over,
  });

  it("moves each part with the content, cuts the spotlight and a bubble, drops a note outside, holds the card's spot and a tail to the edge, and says what", () => {
    const r = cropStep(fields(), C, W, H);
    expect(r.fields.click).toEqual({ x: 50, y: 50 });
    expect(r.fields.recorded_click).toEqual({ x: 50, y: 50 });
    expect(r.fields.spotlight).toEqual({ x: 25, y: 25, w: 75, h: 50 });
    // Text keeps its size on the picture: a share of its height, which is now 200 of 500 px.
    expect(r.fields.notes).toEqual([
      { kind: "text", x: 50, y: 50, text: "inside", size: 10, color: "#ffffff" },
      { kind: "bubble", x: 0, y: 25, w: 50, h: 50, tail: { x: 100, y: 100 }, text: "half", size: 7.5, color: "#1f2430", fill: "#ffffff" },
    ]);
    expect(r.fields.card).toEqual({ title: "T", body: "", next_label: "Next", anchor: "point", point: { x: 100, y: 100 }, placement: "auto" });
    expect(r.lost).toEqual({ pulse: false, spotlight: false, notes: 1, cardPoint: true, recorded: false });
  });

  it("a pulse outside goes, and a card that pointed at the hotspot then points at nothing; a spotlight outside goes", () => {
    const r = cropStep(fields({ click: { x: 5, y: 5 }, spotlight: { x: 60, y: 0, w: 10, h: 10 }, recorded_click: { x: 5, y: 5 }, card: { title: "T", body: "", next_label: "Next", anchor: "hotspot", point: null, placement: "top" }, notes: [] }), C, W, H);
    expect(r.fields.click).toBeNull();
    expect(r.fields.recorded_click).toBeNull();
    expect(r.fields.spotlight).toBeNull();
    expect(r.fields.card).toEqual({ title: "T", body: "", next_label: "Next", anchor: "none", point: null, placement: "top" });
    expect(r.lost).toEqual({ pulse: true, spotlight: true, notes: 0, cardPoint: false, recorded: true });
  });

  it("a text size is held to the most a note may be (100)", () => {
    const r = cropStep(fields({ notes: [{ kind: "text", x: 30, y: 30, text: "big", size: 90, color: "#ffffff" }] }), { x: 200, y: 100, w: 400, h: 100 }, W, H);
    expect(r.fields.notes[0].size).toBe(100);
  });

  it("the whole picture changes nothing", () => {
    const f = fields();
    const r = cropStep(f, { x: 0, y: 0, w: W, h: H }, W, H);
    expect(r.fields).toEqual(f);
    expect(r.lost).toEqual({ pulse: false, spotlight: false, notes: 0, cardPoint: false, recorded: false });
  });

  it("a step without recorded_click keeps none", () => {
    const { recorded_click: _drop, ...rest } = fields();
    expect(Object.hasOwn(cropStep(rest, C, W, H).fields, "recorded_click")).toBe(false);
  });
});
