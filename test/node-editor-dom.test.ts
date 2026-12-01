// The tour editor's writes into the page, with hostile text (markup, bidi overrides, zero-width
// characters): the player's drawing it shares (src/player/draw.ts: the card's parts, the notes), the
// editor's own parts made from the draft (src/editor/view.ts: the strip's steps, the chapters' names,
// a message line), the editor's typing on the fallback path (contenteditable "true": paste and drop
// as plain text only, the limit held), and the public player's own entry (src/player/main.ts)
// rendering a step. They are bundled as they ship, run against a small stand-in document, and every
// hostile string must end up as the text of a text node, never as an element, an attribute name or
// a value it chose.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

const ROOT = fileURLToPath(new URL("..", import.meta.url));

class Text {
  nodeType = 3;
  parent: El | null = null;
  constructor(public data: string) {}
}
type Listener = (ev: Record<string, unknown>) => void;
const made: El[] = [];
class El {
  nodeType = 1;
  children: (El | Text)[] = [];
  attrs = new Map<string, string>();
  listeners = new Map<string, Listener[]>();
  style: Record<string, string> & { setProperty: (k: string, v: string) => void; removeProperty: (k: string) => void };
  dataset: Record<string, string> = {};
  className = "";
  hidden = false;
  type = "";
  alt = "";
  decoding = "";
  loading = "";
  disabled = false;
  draggable = true;
  spellcheck = false;
  tabIndex = 0;
  inert = false;
  parent: El | null = null;
  constructor(public tagName: string) {
    const style: Record<string, string> = {};
    this.style = Object.assign(style, { setProperty: (k: string, v: string) => void (style[k] = v), removeProperty: (k: string) => void delete style[k] });
    made.push(this);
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
  /** The stand-in has no plain-text editing: "plaintext-only" is not taken, as in a browser without it. */
  get contentEditable(): string {
    const v = this.attrs.get("contenteditable");
    return v === "true" || v === "false" ? v : "inherit";
  }
  set textContent(v: string) {
    this.children = v === "" ? [] : [new Text(v)];
  }
  get textContent(): string {
    return this.children.map((c) => (c instanceof Text ? c.data : c.textContent)).join("");
  }
  get innerText(): string {
    return this.textContent;
  }
  append(...nodes: (El | Text | string)[]) {
    for (const n of nodes) {
      const node = typeof n === "string" ? new Text(n) : n;
      node.parent = this;
      this.children.push(node);
    }
  }
  prepend(...nodes: (El | Text)[]) {
    this.children.unshift(...nodes);
  }
  insertBefore(n: El, ref: El | null) {
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i < 0) this.children.push(n);
    else this.children.splice(i, 0, n);
    return n;
  }
  replaceChildren(...nodes: (El | Text)[]) {
    this.children = [...nodes];
  }
  remove() {}
  setAttribute(k: string, v: string) {
    this.attrs.set(k, String(v));
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  removeAttribute(k: string) {
    this.attrs.delete(k);
  }
  hasAttribute(k: string) {
    return this.attrs.has(k);
  }
  toggleAttribute(k: string, on?: boolean) {
    if (on ?? !this.attrs.has(k)) this.attrs.set(k, "");
    else this.attrs.delete(k);
  }
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener() {}
  fire(type: string, ev: Record<string, unknown> = {}) {
    const e = { type, target: this, preventDefault() {}, stopPropagation() {}, ...ev };
    for (const fn of this.listeners.get(type) ?? []) fn(e);
  }
  contains(other: unknown): boolean {
    return other === this || this.children.some((c) => c === other || (c instanceof El && c.contains(other)));
  }
  querySelector() {
    return null;
  }
  querySelectorAll(sel: string) {
    const attr = /^\[([a-z-]+)\]$/.exec(sel);
    return attr ? this.all().filter((e) => e !== this && e.attrs.has(attr[1])) : [];
  }
  closest() {
    return null;
  }
  focus() {}
  blur() {}
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 0, height: 0, right: 0, bottom: 0 };
  }
  get offsetWidth() {
    return 0;
  }
  get offsetHeight() {
    return 0;
  }
  get clientWidth() {
    return 800;
  }
  get clientHeight() {
    return 500;
  }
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

const RLO = String.fromCharCode(0x202e);
const ZWSP = String.fromCharCode(0x200b);
const ZWJ = String.fromCharCode(0x200d);
const HOSTILE = [
  '<img src=x onerror="alert(1)">',
  '"><script>alert(2)</script>',
  "</div><svg onload=alert(3)>",
  "&lt;b&gt;bold&lt;/b&gt;",
  "javascript:alert(4)",
  // A bidi override that would turn "exe.txt" around, and zero-width characters inside markup.
  `invoice${RLO}txt.exe`,
  `<scr${ZWSP}ipt>alert(5)</scr${ZWJ}ipt>`,
];
const TOUR = "tour_" + "a".repeat(24);
const STEP = "st_" + "1".repeat(24);
const ALLOWED_TAGS = new Set(["div", "span", "strong", "svg", "path", "li", "button", "img", "em", "canvas", "p"]);

type Mod = {
  stepCardKids: (c: unknown, back: El, count: El, next: El, compact: boolean) => El[];
  cardInfoOf: (st: unknown) => { title: string; body: string };
  noteElements: (st: unknown) => { shapes: El; texts: { index: number; el: El }[] };
  thumbItem: (step: unknown, img: El, n: number, total: number, last: boolean, current: boolean) => { li: El; button: El };
  chapterItem: (title: string) => El;
  say: (line: El, text: string) => void;
  editable: (e: El, o: { label: string; multi: boolean; max: number; raw: () => string; put: (v: string) => void }) => void;
  makeReadOnly: (ed: El, parts: El[], publish: El) => void;
  pictureOf: (src: string, cls: string, broken: () => void) => El;
  noteSlots: <E>(texts: readonly { index: number; el: E }[], count: number) => (E | null)[];
  emptyNotes: <E>(texts: readonly string[], slots: readonly (E | null)[], keep: E | null) => number[];
  withoutIndexes: <T>(list: readonly T[], gone: readonly number[]) => T[];
  shapeHandle: (s: unknown, label: string, current: boolean) => El;
  cropHandle: (c: unknown, label: string) => El;
  drawnLines: (shapes: unknown[], W: number, H: number, line: number, head: (x1: number, y1: number, x2: number, y2: number) => [number, number][]) => El;
};

let dir = "";
let mod: Mod;

beforeAll(async () => {
  dir = mkdtempSync(join(tmpdir(), "dp-editor-dom-"));
  const entry = join(dir, "entry.ts");
  writeFileSync(entry, `export { stepCardKids, cardInfoOf, noteElements } from ${JSON.stringify(join(ROOT, "src/player/draw.ts"))};\nexport { thumbItem, chapterItem, say, editable, makeReadOnly, pictureOf, shapeHandle, cropHandle, drawnLines } from ${JSON.stringify(join(ROOT, "src/editor/view.ts"))};\nexport { noteSlots, emptyNotes, withoutIndexes } from ${JSON.stringify(join(ROOT, "src/editor/rules.ts"))};\n`);
  const out = await build({ absWorkingDir: ROOT, entryPoints: [entry], bundle: true, format: "esm", platform: "neutral", write: false, logLevel: "silent" });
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
function expectOnlyText(node: El, what: string, tags: Set<string> = ALLOWED_TAGS): void {
  for (const e of node.all()) {
    expect(tags.has(e.tagName), `${what}: <${e.tagName}>`).toBe(true);
    for (const [k, v] of e.attrs) {
      expect(k, what).toMatch(/^[a-zA-Z-]+$/);
      for (const h of HOSTILE) expect(v, `${what}: ${k}`).not.toContain(h);
    }
  }
}

describe("the picture tools' parts over the picture (card W3)", () => {
  it("a drawn shape's handle and the crop are buttons named by fixed words, placed by percentages alone; the lines are the picture's own pixels", () => {
    const rect = mod.shapeHandle({ kind: "hide", x: 10, y: 20, w: 30, h: 40 }, "Obfuscate", true);
    expect(rect.tagName).toBe("button");
    expect(rect.type).toBe("button");
    expect(rect.className).toBe("ed-shape hide");
    expect(rect.attrs.get("aria-label")).toBe("Obfuscate");
    expect(rect.attrs.get("aria-current")).toBe("true");
    expect({ left: rect.style.left, top: rect.style.top, width: rect.style.width, height: rect.style.height }).toEqual({ left: "10%", top: "20%", width: "30%", height: "40%" });
    expect(rect.children.map((c) => (c as El).className)).toEqual(["ed-grip"]);
    const arrow = mod.shapeHandle({ kind: "arrow", x1: 50, y1: 10, x2: 20, y2: 30 }, "Arrow", false);
    expect({ left: arrow.style.left, top: arrow.style.top, width: arrow.style.width, height: arrow.style.height }).toEqual({ left: "20%", top: "10%", width: "max(30%, 24px)", height: "max(20%, 24px)" });
    expect(arrow.attrs.has("aria-current")).toBe(false);
    const crop = mod.cropHandle({ x: 5, y: 5, w: 90, h: 50 }, "Crop");
    expect([crop.tagName, crop.className, crop.attrs.get("aria-label"), crop.style.width]).toEqual(["button", "ed-crop", "Crop", "90%"]);
    const svg = mod.drawnLines([{ kind: "rect", x: 10, y: 10, w: 20, h: 20 }, { kind: "arrow", x1: 0, y1: 0, x2: 50, y2: 0 }, { kind: "hide", x: 0, y: 0, w: 5, h: 5 }], 200, 100, 4, () => [[100, 0], [80, 11], [80, -11]]);
    expect(svg.attrs.get("viewBox")).toBe("0 0 200 100");
    expect(svg.children.map((c) => (c as El).tagName)).toEqual(["rect", "line", "polygon"]);
    for (const e of [rect, arrow, crop, svg, ...svg.all()]) {
      for (const [k, v] of e.attrs) {
        expect(k).toMatch(/^[a-zA-Z][a-zA-Z0-9-]*$/);
        expect(v).not.toMatch(/[<>"]/);
      }
    }
  });
});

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
      expect(texts).toHaveLength(2);
      for (const t of texts) expect(t.el.children.every((c) => c instanceof Text)).toBe(true);
      expect(texts[0].el.style.color).toBe("#ffffff");
      expect(shapes.all().find((e) => e.tagName === "path")!.getAttribute("fill")).toBe("#ffffff");
    }
  });

  it("the strip's step and the chapter's name: the title as text, the picture the caller's own element, the label only numbers and fixed words", () => {
    for (const h of HOSTILE) {
      const step = { id: STEP, width: 10, height: 10, image: `/api/v1/tours/${TOUR}/steps/${STEP}/image`, click: null, spotlight: null, notes: [{ kind: "text", x: 1, y: 1, text: h, size: 3, color: "#ffffff" }], card: { title: h, body: "", next_label: "Next", anchor: "none", point: null, placement: "auto" }, advance: "hotspot", zoom: null };
      const picture = doc.createElement("canvas");
      const { li, button } = mod.thumbItem(step, picture, 2, 6, true, true);
      expectOnlyText(li, "thumb");
      expect(button.getAttribute("aria-label")).toBe("Step 2 of 6");
      expect(button.children[0]).toBe(picture);
      expect(li.texts()).toEqual(["2 · end", "card", "T"]);
      const chap = mod.chapterItem(h);
      expectOnlyText(chap, "chapter");
      expect(chap.texts()).toEqual([h]);
      const line = doc.createElement("p");
      mod.say(line, h);
      expect(line.texts()).toEqual([h]);
    }
  });

  it("typing on the fallback path (no plain-text editing): paste and drop go in as plain text, line breaks as the field allows, and the limit is held visibly", () => {
    for (const h of HOSTILE) {
      for (const multi of [false, true]) {
        const e = doc.createElement("div");
        const put: string[] = [];
        mod.editable(e, { label: "Title", multi, max: 80, raw: () => "", put: (v) => put.push(v) });
        expect(e.getAttribute("contenteditable")).toBe("true");
        expect([e.getAttribute("role"), e.getAttribute("aria-label")]).toEqual(["textbox", "Title"]);
        e.fire("paste", { clipboardData: { getData: (type: string) => (type === "text/plain" ? `${h}\nnext` : "<b>html</b>") } });
        e.fire("drop", { dataTransfer: { getData: (type: string) => (type === "text/plain" ? h : "<i>html</i>") } });
        expect(e.all().filter((x) => x !== e)).toEqual([]);
        expect(e.textContent).toBe((multi ? `${h}\nnext` : `${h} next`) + h);
        expect(put[put.length - 1]).toBe(e.textContent);
        expect(e.textContent).not.toContain("html");
      }
    }
    // Past the limit, what was typed is put back and the field shows it was refused.
    const e = doc.createElement("div");
    const put: string[] = [];
    mod.editable(e, { label: "Label", multi: false, max: 5, raw: () => "abc", put: (v) => put.push(v) });
    e.fire("focus");
    e.textContent = "abcdefgh";
    e.fire("input");
    expect([e.textContent, e.getAttribute("aria-invalid"), put]).toEqual(["abc", "true", []]);
  });
});

describe("the editor's read-only state and its pictures", () => {
  it("read-only: faded, every part inert, nothing typed on any more, Publish off", () => {
    const ed = doc.createElement("div");
    const rail = doc.createElement("div");
    const props = doc.createElement("div");
    const typed = doc.createElement("div");
    typed.setAttribute("contenteditable", "true");
    const publish = doc.createElement("button");
    ed.append(rail, props, typed);
    mod.makeReadOnly(ed, [rail, props], publish);
    expect([ed.className, rail.hasAttribute("inert"), props.hasAttribute("inert"), typed.getAttribute("contenteditable"), publish.disabled]).toEqual(["ro", true, true, "false", true]);
  });

  it("a picture made before it is to be seen has no address yet (an empty one would count as failed)", () => {
    const img = mod.pictureOf("", "dp-shot", () => {});
    expect(img.hasAttribute("src")).toBe(false);
    expect(mod.pictureOf(`/api/v1/tours/${TOUR}/steps/${STEP}/image`, "", () => {}).getAttribute("src")).toBe(`/api/v1/tours/${TOUR}/steps/${STEP}/image`);
  });
});

describe("the editor's notes as drawn: each note's index worked out at the time of use", () => {
  it("an emptied note drawn as nothing, removed while the next note is typed in: the typed note's element is found at its new index", () => {
    const st = { width: 100, height: 100, click: null, spotlight: null, card: null, notes: [{ kind: "text", x: 1, y: 1, text: "", size: 3, color: "#ffffff" }, { kind: "text", x: 5, y: 5, text: "B", size: 3, color: "#ffffff" }] };
    const { texts } = mod.noteElements(st);
    // The player draws no element for the empty note: B's element is the only one, for note 1.
    expect(texts.map((t) => t.index)).toEqual([1]);
    const b = texts[0].el;
    const slots = mod.noteSlots(texts, st.notes.length);
    expect(slots.indexOf(b)).toBe(1);
    const gone = mod.emptyNotes(st.notes.map((n) => n.text), slots, b);
    expect(gone).toEqual([0]);
    expect(mod.withoutIndexes(slots, gone).indexOf(b)).toBe(0);
  });
});

describe("the public player's own entry, rendering a step with hostile text", () => {
  it("every title, card text, note and link label reaches the page as text, and no link but a checked https one", async () => {
    const out = await build({ absWorkingDir: ROOT, entryPoints: ["src/player/main.ts"], bundle: true, format: "iife", target: "es2020", platform: "browser", write: false, logLevel: "silent" });
    for (const h of HOSTILE) {
      made.length = 0;
      const step = (i: number) => ({
        id: STEP,
        image: `p/${"0".repeat(31)}${i}.png`,
        width: 1280,
        height: 720,
        click: { x: 40, y: 50, size: 1 },
        caption: h,
        spotlight: { x: 10, y: 10, w: 20, h: 20 },
        notes: [{ kind: "text", x: 5, y: 5, text: h, size: 4, color: h }, { kind: "bubble", x: 20, y: 20, w: 30, h: 10, tail: { x: 30, y: 40 }, text: h, size: 3, color: "#1f2430", fill: h }],
        card: { title: h, body: `**${h}**`, next_label: h.slice(0, 24), anchor: "hotspot", point: null, placement: "auto" },
        advance: "hotspot",
        zoom: null,
      });
      const tour = {
        title: h,
        spotlight_dim: 60,
        theme: { card_style: "dark", accent: h, hotspot: "pulse", progress_bar: true, backdrop: h, spotlight_soft: true },
        zoom: { enabled: true, percent: 118 },
        cover: null,
        cta: { label: h.slice(0, 24), url: "javascript:alert(1)" },
        end: { text: h, primary: { label: h.slice(0, 24), url: "https://example.com/a" }, secondary: { label: "x", url: h }, replay: true },
        autoplay: { enabled: false, seconds: 5 },
        chapters: [{ title: h, description: h, steps: [step(1), step(2)] }],
      };
      const block = doc.createElement("script");
      block.textContent = JSON.stringify({ base: "", tour });
      const root = doc.createElement("div");
      const html = doc.createElement("html");
      const body = doc.createElement("body");
      const media = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      const document = {
        ...doc,
        readyState: "complete",
        hidden: false,
        activeElement: null,
        body,
        documentElement: html,
        fullscreenEnabled: false,
        fullscreenElement: null,
        getElementById: (id: string) => (id === "tour" ? block : id === "player" ? root : null),
        querySelector: () => null,
        contains: () => false,
        addEventListener() {},
      };
      const window: Record<string, unknown> = { matchMedia: media, setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, innerHeight: 800, innerWidth: 1280 };
      window.self = window;
      window.top = window;
      const context = { document, window, location: { hash: "", pathname: "/t/abcdefghij", search: "", host: "tours.example.com", origin: "https://tours.example.com", protocol: "https:" }, history: { state: null, replaceState() {} }, matchMedia: media, setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, Image: function Image() { return new El("img"); }, getComputedStyle: () => ({}), HTMLElement: El, Element: El, Node: El };
      runInNewContext(out.outputFiles[0].text, context);
      // It drew: the root holds the player, and the step's words are text nodes in it.
      expect(root.children.length).toBeGreaterThan(0);
      const texts = root.texts().join("\n");
      const shown = [ZWSP, ZWJ, RLO].reduce((t, c) => t.split(c).join(""), h);
      expect(texts.includes(h) || texts.includes(shown), "the card's title as text").toBe(true);
      for (const e of made) {
        expect(e.tagName, "an element of the player's own kinds").toMatch(/^(?:div|span|p|h1|h2|header|footer|section|ol|li|button|img|svg|path|a|strong|script|html|body)$/);
        for (const [k, v] of e.attrs) {
          expect(k).toMatch(/^[a-zA-Z][a-zA-Z0-9-]*$/);
          // A value set as an attribute (a label, an alt text) is text too; only the addresses and styles must hold nothing of it.
          if (["href", "src", "srcset", "style", "action", "formaction"].includes(k)) for (const x of HOSTILE) expect(v, `${e.tagName} ${k}`).not.toContain(x);
        }
        // No link but the checked https one (the always-on button's javascript: link is dropped).
        if (e.tagName === "a") expect(String((e as unknown as { href?: string }).href ?? e.getAttribute("href"))).toMatch(/^https:\/\/example\.com\/a$/);
      }
      expect(made.filter((e) => e.tagName === "script" && e !== block)).toEqual([]);
    }
  }, 30_000);

  it("the editor's preview (card W1c): with the tour's own API path as its base the player asks only for the two draft routes under it; the same names on any other base, and other names on that base, ask for nothing", async () => {
    const out = await build({ absWorkingDir: ROOT, entryPoints: ["src/player/main.ts"], bundle: true, format: "iife", target: "es2020", platform: "browser", write: false, logLevel: "silent" });
    const run = (base: string, images: string[], logo: string | null): string[] => {
      made.length = 0;
      const steps = images.map((image) => ({ id: STEP, image, width: 1280, height: 720, click: null, caption: null, spotlight: null, notes: [], card: { title: "T", body: "", next_label: "Next", anchor: "none", point: null, placement: "auto" }, advance: "hotspot", zoom: null }));
      const tour = { title: "Preview", spotlight_dim: null, theme: { card_style: "dark", accent: "#123456", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true }, zoom: { enabled: false, percent: 118 }, cover: logo === null ? null : { title: "C", body: "", button: "Start", logo }, cta: null, end: null, autoplay: { enabled: false, seconds: 5 }, chapters: [{ title: "One", description: null, steps }] };
      const block = doc.createElement("script");
      block.textContent = JSON.stringify({ base, tour });
      const root = doc.createElement("div");
      const media = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
      const document = { ...doc, readyState: "complete", hidden: false, activeElement: null, body: doc.createElement("body"), documentElement: doc.createElement("html"), fullscreenEnabled: false, fullscreenElement: null, getElementById: (id: string) => (id === "tour" ? block : id === "player" ? root : null), querySelector: () => null, contains: () => false, addEventListener() {} };
      const window: Record<string, unknown> = { matchMedia: media, setTimeout: () => 0, clearTimeout() {}, addEventListener() {}, innerHeight: 800, innerWidth: 1280 };
      window.self = window;
      window.top = window;
      const context = { document, window, location: { hash: "", pathname: `/tours/${TOUR}/preview`, search: "", host: "app.example.com", origin: "https://app.example.com", protocol: "https:" }, history: { state: null, replaceState() {} }, matchMedia: media, setTimeout: () => 0, clearTimeout() {}, requestAnimationFrame: () => 0, Image: function Image() { return new El("img"); }, getComputedStyle: () => ({}), HTMLElement: El, Element: El, Node: El };
      runInNewContext(out.outputFiles[0].text, context);
      return made.filter((e) => e.tagName === "img").map((e) => String((e as unknown as { src?: string }).src ?? e.getAttribute("src") ?? "")).filter((s) => s !== "");
    };
    const base = `/api/v1/tours/${TOUR}`;
    // The cover shows first, with the logo; the first step's picture is asked for behind it.
    const asked = run(base, [`steps/${STEP}/image`], "logo");
    expect(asked).toContain(`${base}/logo`);
    expect(asked.every((s) => s === `${base}/logo` || s === `${base}/steps/${STEP}/image`), asked.join(" ")).toBe(true);
    // No cover: the step's picture from its draft route.
    expect(run(base, [`steps/${STEP}/image`], null)).toEqual([`${base}/steps/${STEP}/image`]);
    // The draft names on a public page's base, a live name or a path that leaves the tour on the draft base, and another tour's path shape: nothing.
    for (const [b, image] of [["", `steps/${STEP}/image`], ["https://img.example.com", `steps/${STEP}/image`], [base, `p/${"0".repeat(32)}.png`], [base, `steps/${STEP}/../../other`], [base, "logo.png"], [`/api/v1/tours/${TOUR}/x`, `steps/${STEP}/image`], ["/api/v1/tours/tour_x", `steps/${STEP}/image`]] as const) {
      expect(run(b, [image], null), `${b} ${image}`).toEqual([]);
    }
  }, 30_000);
});
