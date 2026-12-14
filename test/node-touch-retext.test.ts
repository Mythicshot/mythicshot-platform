// Replace text over real rendered lowercase words (Plan 21, after the engine's lowercase reading), Node only:
// the crops are files (test/fixtures/touch/real/). Typing a lowercase word over a word with no tall letter
// takes the lowercase reading; typing digits or capitals does not; a size set by hand is never overridden;
// and the new text stays on the old baseline. The guesses are the engine's own.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultStyle } from "../src/draw/model.ts";
import { retextFrom, typedRetext, type Measure } from "../src/draw/retext.ts";
import { analyseText } from "../src/touch/text.ts";

const DIR = join(import.meta.dirname, "fixtures", "touch", "real");
type Crop = { name: string; typeface: "interface" | "serif" | "mono"; text: string; width: number; height: number; box: { x: number; y: number; w: number; h: number } };
const crops = (JSON.parse(readFileSync(join(DIR, "crops.json"), "utf8")) as Crop[]).filter((c) => /^(menu|save|name)$/.test(c.text));
const measure: Measure = (text, font) => {
  const size = Number(/(\d+(?:\.\d+)?)px/.exec(font)![1]);
  return { left: 0, right: text.length * size * 0.5, ascent: size * 0.7, descent: size * 0.2 };
};

describe("typing over a real lowercase word", () => {
  it("there are lowercase crops with no tall letter to try", () => {
    expect(crops.length).toBeGreaterThan(10);
  });

  it("a lowercase word typed takes the lowercase reading, \"$20\" the capitals', a hand-set size stays; the baseline is the old one", () => {
    let lowerSeen = 0;
    for (const c of crops) {
      const pic = { width: c.width, height: c.height, data: new Uint8Array(readFileSync(join(DIR, `${c.name}.rgba`))) };
      const a = analyseText(pic, c.box, "interface");
      expect(a.found, c.name).toBe(true);
      const made = retextFrom(a, c.box, "lines", "left", 1, defaultStyle(), measure);
      const typed = typedRetext(made, "save", measure);
      const digits = typedRetext(typed, "$20", measure);
      if (!a.tall) {
        lowerSeen++;
        expect([typed.style.size, typed.bold], c.name).toEqual([a.sizeIfLowercase, a.boldIfLowercase]);
      } else expect([typed.style.size, typed.bold], c.name).toEqual([a.size, a.bold]);
      expect([digits.style.size, digits.bold], c.name).toEqual([a.size, a.bold]);
      const hand = typedRetext({ ...made, sizeSet: true, style: { ...made.style, size: 33 } }, "save", measure);
      expect(hand.style.size, c.name).toBe(33);
      for (const t of [typed, digits]) expect(t.at.y, c.name).toBe(a.ink.baseline);
    }
    expect(lowerSeen).toBeGreaterThan(5);
  });
});
