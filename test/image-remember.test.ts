// Each tool's style kept across page loads (src/image/remember.ts): styles only, read back only when valid,
// and nothing breaks without the browser's storage.
import { describe, expect, it } from "vitest";
import { STYLES_KEY, keep, recall, type Store } from "../src/image/remember.ts";
import { startStyles } from "../src/draw/tools.ts";

function memory(): Store & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return { data, getItem: (k) => data.get(k) ?? null, setItem: (k, v) => void data.set(k, v) };
}

describe("remembered styles", () => {
  it("gives each tool its starting style when nothing is kept, and the kept whole style after", () => {
    const start = startStyles();
    const s = memory();
    expect(recall(s, start, "pixelate")).toEqual({ styles: start, hide: "pixelate", fill: "lines", keep: "left" });
    const mine = { ...start, rect: { stroke: "#00ff0080", fill: "#ffffffff", width: 7, size: 30, shadow: false } };
    keep(s, { styles: mine, hide: "blur", fill: "smooth", keep: "right" });
    expect(recall(s, start, "pixelate")).toEqual({ styles: mine, hide: "blur", fill: "smooth", keep: "right" });
    // Only styles are kept: tools and their five values, the way of hiding, and the touch-ups' way of filling
    // and the edge new text keeps (Plan 21, decision 7).
    const stored = JSON.parse(s.data.get(STYLES_KEY)!);
    expect(Object.keys(stored).sort()).toEqual(["fill", "hide", "keep", "styles"]);
    expect(Object.keys(stored.styles.rect).sort()).toEqual(["fill", "shadow", "size", "stroke", "width"]);
  });

  it("ignores what is not valid, tool by tool: a damaged entry, an unknown tool, values out of range, a foreign shape", () => {
    const start = startStyles();
    const s = memory();
    const good = { stroke: "#112233ff", fill: null, width: 5, size: 20, shadow: true };
    s.setItem(
      STYLES_KEY,
      JSON.stringify({
        styles: { rect: good, arrow: { ...good, width: 99 }, line: { ...good, stroke: "red" }, ellipse: { ...good, fill: 3 }, text: "x", nope: good, __proto__: good },
        hide: "smudge",
        fill: "wobbly",
        keep: "middle",
      }),
    );
    const r = recall(s, start, "pixelate");
    expect(r.styles.rect).toEqual(good);
    for (const t of ["arrow", "line", "ellipse", "text"]) expect(r.styles[t], t).toEqual(start[t]);
    expect(Object.keys(r.styles).sort()).toEqual(Object.keys(start).sort());
    expect([r.hide, r.fill, r.keep]).toEqual(["pixelate", "lines", "left"]);
    for (const raw of ["{", "null", "[]", "x".repeat(30_000)]) {
      s.setItem(STYLES_KEY, raw);
      expect(recall(s, start, "blur"), raw.slice(0, 5)).toEqual({ styles: start, hide: "blur", fill: "lines", keep: "left" });
    }
  });

  it("works without the browser's storage: none, or one that throws on every use", () => {
    const start = startStyles();
    const broken: Store = {
      getItem: () => {
        throw new Error("denied");
      },
      setItem: () => {
        throw new Error("full");
      },
    };
    expect(recall(null, start, "pixelate").styles).toEqual(start);
    expect(recall(broken, start, "pixelate").styles).toEqual(start);
    expect(() => keep(broken, { styles: start, hide: "blur", fill: "lines", keep: "left" })).not.toThrow();
    expect(() => keep(null, { styles: start, hide: "blur", fill: "lines", keep: "left" })).not.toThrow();
  });

  it("keeps the touch-ups' way of filling and the edge new text keeps, each only when it is one the editor offers", () => {
    const start = startStyles();
    const s = memory();
    for (const [fill, k] of [["smooth", "centre"], ["lines", "right"]] as const) {
      keep(s, { styles: start, hide: "pixelate", fill, keep: k });
      expect(recall(s, start, "pixelate")).toMatchObject({ fill, keep: k });
    }
    s.setItem(STYLES_KEY, JSON.stringify({ styles: {}, hide: "blur", fill: 3, keep: null }));
    expect(recall(s, start, "pixelate")).toMatchObject({ hide: "blur", fill: "lines", keep: "left" });
  });
});
