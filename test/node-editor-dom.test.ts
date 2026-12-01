// The tour editor's writes into the page, with hostile text: the player's drawing it shares
// (src/player/draw.ts: the card's parts, the notes) and the editor's own parts made from the
// draft (src/editor/view.ts: the strip's steps, the chapters' names). They are bundled as the
// editor is, run against a small stand-in document, and every hostile string must end up as the
// text of a text node, never as an element, an attribute name or a value it chose.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

class Text {
  nodeType = 3;
  constructor(public data: string) {}
}
class El {
  nodeType = 1;
  children: (El | Text)[] = [];
  attrs = new Map<string, string>();
  style: Record<string, string> & { setProperty: (k: string, v: string) => void };
  dataset: Record<string, string> = {};
  className = "";
  hidden = false;
  type = "";
  alt = "";
  decoding = "";
  loading = "";
  disabled = false;
  tabIndex = 0;
  constructor(public tagName: string) {
    const style: Record<string, string> = {};
    this.style = Object.assign(style, { setProperty: (k: string, v: string) => void (style[k] = v) });
  }
  get classList() {
    const list = () => this.className.split(/\s+/).filter(Boolean);
    return {
      add: (...c: string[]) => void (this.className = [...new Set([...list(), ...c])].join(" ")),
      remove: (...c: string[]) => void (this.className = list().filter((x) => !c.includes(x)).join(" ")),
      toggle: (c: string, on?: boolean) => {
        const has = list().includes(c);
        const want = on ?? !has;
        if (want && !has) this.className = [...list(), c].join(" ");
        if (!want && has) this.className = list().filter((x) => x !== c).join(" ");
        return want;
      },
      contains: (c: string) => list().includes(c),
    };
  }
  set textContent(v: string) {
    this.children = v === "" ? [] : [new Text(v)];
  }
  get textContent(): string {
    return this.children.map((c) => (c instanceof Text ? c.data : c.textContent)).join("");
  }
  append(...nodes: (El | Text | string)[]) {
    for (const n of nodes) this.children.push(typeof n === "string" ? new Text(n) : n);
  }
  replaceChildren(...nodes: (El | Text)[]) {
    this.children = [...nodes];
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  addEventListener() {}
  set innerHTML(_v: string) {
    throw new Error("innerHTML");
  }
  all(): El[] {
    return [this, ...this.children.flatMap((c) => (c instanceof El ? c.all() : []))];
  }
  texts(): string[] {
    return this.children.flatMap((c) => (c instanceof Text ? [c.data] : c.texts()));
  }
}

const doc = {
  createElement: (tag: string) => new El(tag),
  createElementNS: (_ns: string, tag: string) => new El(tag),
  createTextNode: (t: string) => new Text(t),
};

const HOSTILE = ['<img src=x onerror="alert(1)">', '"><script>alert(2)</script>', "</div><svg onload=alert(3)>", "&lt;b&gt;bold&lt;/b&gt;", "javascript:alert(4)"];
const TOUR = "tour_" + "a".repeat(24);
const STEP = "st_" + "1".repeat(24);
const ALLOWED_TAGS = new Set(["div", "span", "strong", "svg", "path", "li", "button", "img", "em"]);

type Mod = {
  stepCardKids: (c: unknown, back: El, count: El, next: El, compact: boolean) => El[];
  cardInfoOf: (st: unknown) => { title: string; body: string };
  noteElements: (st: unknown) => { shapes: El; texts: { index: number; el: El }[] };
  thumbItem: (step: unknown, n: number, total: number, last: boolean, current: boolean) => { li: El; button: El };
  chapterItem: (title: string) => El;
  say: (line: El, text: string) => void;
};

let dir = "";
let mod: Mod;

beforeAll(async () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  dir = mkdtempSync(join(tmpdir(), "dp-editor-dom-"));
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, `export { stepCardKids, cardInfoOf, noteElements } from ${JSON.stringify(join(root, "src/player/draw.ts"))};\nexport { thumbItem, chapterItem, say } from ${JSON.stringify(join(root, "src/editor/view.ts"))};\n`);
  const out = await build({ absWorkingDir: root, entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent" });
  const file = join(dir, "bundle.mjs");
  writeFileSync(file, out.outputFiles[0].text);
  (globalThis as Record<string, unknown>).document = doc;
  mod = (await import(pathToFileURL(file).href)) as Mod;
}, 30_000);

afterAll(() => {
  delete (globalThis as Record<string, unknown>).document;
  if (dir) rmSync(dir, { recursive: true, force: true });
});

/** Every hostile string shows only as text: no element of its making, no attribute it named, no value it set. */
function expectOnlyText(node: El, what: string): void {
  for (const e of node.all()) {
    expect(ALLOWED_TAGS.has(e.tagName), `${what}: <${e.tagName}>`).toBe(true);
    for (const [k, v] of e.attrs) {
      expect(k, what).toMatch(/^[a-zA-Z-]+$/);
      for (const h of HOSTILE) expect(v, `${what}: ${k}`).not.toContain(h);
    }
  }
}

describe("the editor's writes into the page, with hostile text", () => {
  it("the card's title, body and button label are text nodes, the body's bold parts included", () => {
    for (const h of HOSTILE) {
      const st = { width: 100, height: 100, click: { x: 10, y: 10 }, spotlight: null, notes: [], card: { title: h, body: `**${h}** and ${h}`, next_label: h.slice(0, 24), anchor: "hotspot", point: null, placement: "auto" } };
      const info = mod.cardInfoOf(st);
      const back = doc.createElement("button");
      const count = doc.createElement("span");
      const next = doc.createElement("span");
      next.textContent = h.slice(0, 24);
      for (const compact of [false, true]) {
        const holder = doc.createElement("div");
        holder.append(...mod.stepCardKids(info, back, count, next, compact));
        expectOnlyText(holder, `card ${compact}`);
        expect(holder.texts().join("")).toContain(compact ? "and" : info.title);
      }
    }
  });

  it("a note's text and a bubble's text are text nodes; a hostile colour falls back to the default", () => {
    for (const h of HOSTILE) {
      const st = {
        width: 1000,
        height: 600,
        click: null,
        spotlight: null,
        card: null,
        notes: [
          { kind: "text", x: 10, y: 10, text: h, size: 4, color: 'red;background:url("x")' },
          { kind: "bubble", x: 20, y: 20, w: 30, h: 10, tail: { x: 30, y: 40 }, text: h, size: 3, color: "#1f2430", fill: '"><script>' },
        ],
      };
      const { shapes, texts } = mod.noteElements(st);
      const holder = doc.createElement("div");
      holder.append(shapes, ...texts.map((t) => t.el));
      expectOnlyText(holder, "notes");
      expect(texts.map((t) => t.el.textContent)).toEqual([h, h]);
      expect(texts[0].el.style.color).toBe("#ffffff");
      expect(shapes.all().find((e) => e.tagName === "path")!.getAttribute("fill")).toBe("#ffffff");
    }
  });

  it("the strip's step and the chapter's name: the title as text, the picture only the draft's own address, the label only numbers and fixed words", () => {
    for (const h of HOSTILE) {
      const step = { id: STEP, width: 10, height: 10, image: `/api/v1/tours/${TOUR}/steps/${STEP}/image`, click: null, spotlight: null, notes: [{ kind: "text", x: 1, y: 1, text: h, size: 3, color: "#ffffff" }], card: { title: h, body: "", next_label: "Next", anchor: "none", point: null, placement: "auto" }, advance: "hotspot", zoom: null };
      const { li, button } = mod.thumbItem(step, 2, 6, true, true);
      expectOnlyText(li, "thumb");
      expect(button.getAttribute("aria-label")).toBe("Step 2 of 6");
      expect(li.all().find((e) => e.tagName === "img")!.getAttribute("src")).toBe(step.image);
      expect(li.texts()).toEqual(["2 · end", "card", "T"]);
      const chap = mod.chapterItem(h);
      expectOnlyText(chap, "chapter");
      expect(chap.texts()).toEqual([h]);
      const line = doc.createElement("p");
      mod.say(line, h);
      expect(line.texts()).toEqual([h]);
    }
  });
});
