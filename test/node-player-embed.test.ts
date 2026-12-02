// The embedded look (Plan 11): the player's own bundled script (PLAYER_JS, the file a tour page
// loads) is run in a fresh Node `vm` context against a stand-in document that records the
// elements the player makes, their attributes and children, and the classes put on the
// document element, with the data block taken from the exact HTML the page writes. It holds the
// player to going compact only inside a frame, only on a public tour page (never the offline copy
// of the zip export), with the two buttons in the header after Chapters, their names exactly
// "Open in a new tab" and "Full screen", the first a real link to the tour's own address and the
// second only where full screen is allowed. Geometry is in test/player-layout.test.ts; the
// stylesheet's part in test/player-files.test.ts. Node only: the Workers runtime runs no code
// from a string.
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { CREDIT_LINE_HTML, pageHtml, type PageTour } from "../src/page.ts";
import { PLAYER_CSS, PLAYER_JS } from "../src/player/assets.ts";
import { offlinePageHtml } from "../src/export.ts";
import { BACK_TO_DASHBOARD, FROM_DASHBOARD } from "../src/back-link.ts";

const TOURS = "https://tours.example.com";

type Made = { tag: string; attrs: Record<string, string>; props: Record<PropertyKey, unknown>; children: unknown[]; classes: Set<string>; listeners: Record<string, () => void>; self?: unknown };

type Run = { made: Made[]; rootClasses: Set<string>; head: Made | undefined; fullscreen: string[]; replaced: unknown[] };

/**
 * Runs the player once. `top`: what window.top is ("self" for a page of its own, "other" for a
 * frame, "throws" for a frame of another origin that refuses the comparison). `fullscreen`:
 * whether the browser and the frame allow full screen.
 */
function runPlayer(html: string, opts: { top: "self" | "other" | "throws"; fullscreen: boolean; path?: string; hash?: string; referrer?: string }): Run {
  const block = /<script type="application\/json" id="tour">([\s\S]*?)<\/script>/.exec(html);
  if (block === null) throw new Error("no data block");
  const made: Made[] = [];
  const fullscreen: string[] = [];
  const replaced: unknown[] = [];
  /** A stand-in for anything not recorded: every property another stand-in, every call one too. */
  const thing = (store: Record<PropertyKey, unknown> = {}): unknown =>
    new Proxy(function () {} as unknown as Record<PropertyKey, unknown>, {
      get(_t, prop) {
        if (Object.hasOwn(store, prop)) return store[prop];
        if (prop === Symbol.toPrimitive) return () => 0;
        if (prop === Symbol.iterator) return function* () {};
        if (prop === "then" || prop === "toJSON" || typeof prop === "symbol") return undefined;
        return (store[prop] = thing());
      },
      set(_t, prop, value) {
        store[prop] = value;
        return true;
      },
      apply: () => thing(),
      construct: () => thing() as object,
    });
  const classList = (set: Set<string>) => ({
    add: (...c: string[]) => c.forEach((x) => set.add(x)),
    remove: (...c: string[]) => c.forEach((x) => set.delete(x)),
    toggle: (c: string, on?: boolean) => ((on ?? !set.has(c)) ? set.add(c) : set.delete(c), set.has(c)),
    contains: (c: string) => set.has(c),
  });
  const element = (tag: string): unknown => {
    const m: Made = { tag, attrs: {}, props: {}, children: [], classes: new Set(), listeners: {} };
    made.push(m);
    const store: Record<PropertyKey, unknown> = {
      tagName: tag.toUpperCase(),
      classList: classList(m.classes),
      setAttribute: (k: string, v: unknown) => (m.attrs[k] = String(v)),
      addEventListener: (t: string, f: () => void) => (m.listeners[t] = f),
      getAttribute: (k: string) => m.attrs[k] ?? null,
      removeAttribute: (k: string) => delete m.attrs[k],
      append: (...kids: unknown[]) => m.children.push(...kids),
      appendChild: (kid: unknown) => m.children.push(kid),
      replaceChildren: (...kids: unknown[]) => m.children.splice(0, m.children.length, ...kids),
      style: thing(),
      dataset: {},
      children: [],
    };
    const proxy = thing(store);
    m.self = new Proxy(proxy as object, {
      get: (t, p) => Reflect.get(t, p),
      set(t, p, v) {
        m.props[p] = v;
        return Reflect.set(t, p, v);
      },
    });
    return m.self;
  };
  const rootClasses = new Set<string>();
  const tourBlock = thing({ textContent: block[1] });
  const root = element("main");
  const docEl = thing({
    classList: classList(rootClasses),
    requestFullscreen: () => (fullscreen.push("enter"), Promise.resolve()),
  });
  const document = thing({
    readyState: "complete",
    documentElement: docEl,
    fullscreenEnabled: opts.fullscreen,
    fullscreenElement: null,
    exitFullscreen: () => (fullscreen.push("exit"), Promise.resolve()),
    getElementById: (id: string) => (id === "tour" ? tourBlock : id === "player" ? root : null),
    createElement: (tag: string) => element(tag),
    createElementNS: (_ns: string, tag: string) => element(`svg:${tag}`),
    createTextNode: () => thing(),
    // The credit line is in the page's own markup, after the player's element.
    querySelector: (sel: string) => (sel === ".dp-made" ? (html.includes('<p class="dp-made">') ? thing() : null) : thing()),
    addEventListener: () => {},
    activeElement: null,
    contains: () => false,
    referrer: opts.referrer ?? "",
  });
  const window: Record<string, unknown> = { matchMedia: () => thing({ matches: false, addEventListener: () => {} }), addEventListener: () => {}, setTimeout: () => 0, clearTimeout: () => {} };
  window.self = window;
  if (opts.top === "throws")
    Object.defineProperty(window, "top", {
      get() {
        throw new Error("a frame of another origin");
      },
    });
  else window.top = opts.top === "self" ? window : {};
  const url = new URL(`${TOURS}${opts.path ?? "/t/abcdefghij"}`);
  const context: Record<string, unknown> = {
    document,
    window,
    // A sandboxed frame (the dashboard's preview) reads its origin as "null"; the player builds its link from the parts.
    location: { origin: opts.top === "throws" ? "null" : url.origin, protocol: url.protocol, host: url.host, pathname: url.pathname, hash: opts.hash ?? "", search: url.search },
    history: { state: null, replaceState: (_s: unknown, _t: unknown, url: unknown) => void replaced.push(url) },
    Image: function Image() {
      return thing();
    },
    requestAnimationFrame: () => 0,
    cancelAnimationFrame: () => {},
    setTimeout: () => 0,
    clearTimeout: () => {},
    navigator: thing(),
    getComputedStyle: () => thing(),
    Promise,
    URL,
  };
  vm.runInContext(PLAYER_JS, vm.createContext(context), { filename: "player.js" });
  const head = made.find((m) => m.tag === "header");
  return { made, rootClasses, head, fullscreen, replaced };
}

const step = (i: number) => ({ id: `st_${String(i).padStart(24, "0")}`, image: `p/${"a".repeat(32)}.png`, width: 1280, height: 800, click: { x: 50, y: 50, size: 30 }, caption: null, spotlight: null, notes: [], card: null, advance: "hotspot" as const, zoom: null });
const TOUR: PageTour = {
  title: "Invite a raid group",
  spotlight_dim: null,
  theme: { card_style: "dark", accent: "#5dcaa5", hotspot: "pulse", progress_bar: true, backdrop: "auto", spotlight_soft: true },
  zoom: { enabled: false, percent: 118 },
  cover: null,
  cta: null,
  end: null,
  autoplay: { enabled: false, seconds: 5 },
  chapters: [
    { title: "One", description: null, steps: [step(1)] },
    { title: "Two", description: null, steps: [step(2)] },
  ],
};

/** The elements the player made with this accessible name. */
const labelled = (r: Run, label: string) => r.made.filter((m) => m.attrs["aria-label"] === label);

describe("the embedded look", () => {
  it("on a page of its own the player is as before: no class on the document, no new button", () => {
    const r = runPlayer(pageHtml(TOUR, ""), { top: "self", fullscreen: true });
    expect([...r.rootClasses]).toEqual([]);
    expect(labelled(r, "Open in a new tab")).toEqual([]);
    expect(labelled(r, "Full screen")).toEqual([]);
    expect(r.head?.children).toHaveLength(2);
  });

  it("inside a frame it goes compact, with Open in a new tab and Full screen after Chapters, in that order", () => {
    for (const top of ["other", "throws"] as const) {
      const r = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: true }), { top, fullscreen: true });
      expect([...r.rootClasses].filter((c) => c !== "dp-nofoot"), top).toEqual(["dp-embed"]);
      const [open] = labelled(r, "Open in a new tab");
      const [full] = labelled(r, "Full screen");
      expect(open.tag).toBe("a");
      // A real link to the tour's own address: no step, no query; a new tab with no opener and no referrer.
      expect(open.props).toMatchObject({ href: `${TOURS}/t/abcdefghij`, target: "_blank", rel: "noopener noreferrer", referrerPolicy: "no-referrer", title: "Open in a new tab" });
      expect(full.tag).toBe("button");
      expect(full.props).toMatchObject({ type: "button", title: "Full screen" });
      expect(full.attrs["aria-pressed"]).toBe("false");
      // The header: the title's block, Chapters, then the two (keyboard order: title, Chapters, Open, Full screen).
      const chapters = r.made.find((m) => m.attrs["aria-label"] === "Chapters menu")!;
      const text = r.made.find((m) => m.props.className === "dp-head-text")!;
      const want = [text, chapters, open, full];
      expect(r.head!.children.map((k) => want.findIndex((m) => m.self === k))).toEqual([0, 1, 2, 3]);
      // Each icon is strokes in the text colour: no colour of its own.
      const paths = r.made.filter((m) => m.tag === "svg:path" && m.attrs.stroke === "currentColor");
      expect(paths.length).toBeGreaterThanOrEqual(7);
    }
  });

  it("an embedded footer with nothing in it takes no room, and a page without the credit line gives its room too (html.dp-nofoot, html.dp-nocredit)", () => {
    // Two chapters, on a step: the footer shows where the viewer is, so it keeps its room.
    const two = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: false }), { top: "other", fullscreen: true, hash: "#chapter-1-step-1" });
    expect([...two.rootClasses].sort()).toEqual(["dp-embed"]);
    // One chapter, no autoplay: nothing is in the footer, so it goes.
    const one = { ...TOUR, chapters: [TOUR.chapters[0]] };
    const single = runPlayer(pageHtml(one, "", {}, { line: true, stamp: false }), { top: "other", fullscreen: true, hash: "#chapter-1-step-1" });
    expect([...single.rootClasses].sort()).toEqual(["dp-embed", "dp-nofoot"]);
    // One chapter with autoplay: Play is in the footer, so it stays.
    const playing = runPlayer(pageHtml({ ...one, autoplay: { enabled: true, seconds: 5 } }, "", {}, { line: true, stamp: false }), { top: "other", fullscreen: true, hash: "#chapter-1-step-1" });
    expect([...playing.rootClasses].sort()).toEqual(["dp-embed"]);
    // Without the credit line.
    const bare = runPlayer(pageHtml(one, "", {}, { line: false, stamp: false }), { top: "other", fullscreen: true, hash: "#chapter-1-step-1" });
    expect([...bare.rootClasses].sort()).toEqual(["dp-embed", "dp-nocredit", "dp-nofoot"]);
    // Unframed: none of these classes.
    expect([...runPlayer(pageHtml(one, "", {}, { line: false, stamp: false }), { top: "self", fullscreen: true }).rootClasses]).toEqual([]);
  });

  it("Full screen is left out where the browser or the frame does not allow it", () => {
    const r = runPlayer(pageHtml(TOUR, ""), { top: "other", fullscreen: false });
    expect([...r.rootClasses].filter((c) => c !== "dp-nofoot" && c !== "dp-nocredit")).toEqual(["dp-embed"]);
    expect(labelled(r, "Open in a new tab")).toHaveLength(1);
    expect(labelled(r, "Full screen")).toEqual([]);
    expect(r.head!.children).toHaveLength(3);
  });

  it("a restricted tour's page never goes compact either, framed or not, and shows no new button", () => {
    const html = pageHtml(TOUR, "").replace('{"base":""', '{"base":"/t/abcdefghij"');
    expect(html).toContain('{"base":"/t/abcdefghij"');
    for (const top of ["self", "other", "throws"] as const) {
      const r = runPlayer(html, { top, fullscreen: true });
      expect([...r.rootClasses], top).toEqual([]);
      expect(labelled(r, "Open in a new tab"), top).toEqual([]);
      expect(labelled(r, "Full screen"), top).toEqual([]);
      expect(r.head!.children, top).toHaveLength(2);
    }
    // A base of another shape than the server writes is no public base: not compact.
    const odd = runPlayer(pageHtml(TOUR, "").replace('{"base":""', '{"base":"https://x.example/a b"'), { top: "other", fullscreen: true });
    expect([...odd.rootClasses]).toEqual([]);
  });

  it("the embedded footer stays one row, as the picture's room assumes: no wrapping, the dots clip, and go below 361 px", () => {
    expect(PLAYER_CSS).toContain("html.dp-embed .dp-foot { box-sizing: border-box; flex: none; flex-wrap: nowrap; height: var(--dp-foot-h); min-height: 0; padding: 0 12px; gap: 4px 12px; overflow: hidden; font-size: 12px; white-space: nowrap; }");
    expect(PLAYER_CSS).toContain("html.dp-embed .dp-where { min-width: 0; }");
    expect(PLAYER_CSS).toContain("html.dp-embed .dp-where-text, html.dp-embed .dp-play { flex: none; }");
    expect(PLAYER_CSS).toContain("html.dp-embed .dp-dots { min-width: 0; overflow: hidden; }");
    expect(PLAYER_CSS).toContain("@media (max-width: 360px) {\n  html.dp-embed .dp-dots { display: none; }\n}");
    // A 320 px frame with 12 chapters: the row's padding (24), "Chapter 12 of 12" at 12 px (about 16 x 7 = 112),
    // the gap (12) and Pause (2 x 10 padding and about 5 x 7 for the word, 2 border: 57) leave room without the dots.
    expect(24 + 16 * 7 + 12 + 57).toBeLessThan(320);
    // With them (12 dots of 7 px, 11 gaps of 6, and the 10 px gap before them: 160) it would not, so they clip or go.
    expect(24 + 16 * 7 + 10 + 12 * 7 + 11 * 6 + 12 + 57).toBeGreaterThan(320);
  });

  it("the offline copy in the zip export never goes compact, framed or not", async () => {
    const html = await offlinePageHtml(TOUR);
    for (const top of ["self", "other", "throws"] as const) {
      const r = runPlayer(html, { top, fullscreen: true, path: "/Users/x/tour/index.html" });
      expect([...r.rootClasses], top).toEqual([]);
      expect(labelled(r, "Open in a new tab"), top).toEqual([]);
      expect(labelled(r, "Full screen"), top).toEqual([]);
    }
  });

  it("the credit line and the stamp follow the page's own rules: the embedded look changes neither", () => {
    const plain = pageHtml(TOUR, "", {}, { line: true, stamp: false });
    expect(plain).toContain(CREDIT_LINE_HTML);
    const framed = runPlayer(pageHtml(TOUR, "", {}, { line: false, stamp: true }), { top: "other", fullscreen: true });
    expect(framed.made.filter((m) => m.props.className === "ms-trial")).toHaveLength(1);
    const unstamped = runPlayer(plain, { top: "other", fullscreen: true });
    expect(unstamped.made.filter((m) => m.props.className === "ms-trial")).toEqual([]);
  });
});

describe("the workspace's own stamp in the player", () => {
  const BRAND = { logo: { name: "a".repeat(32), type: "png" as const, width: 300, height: 60 }, link: "https://www.example.com/", colour: null, stamp: "tl" as const };
  const chips = (r: Run) => r.made.filter((m) => m.classes.has("ms-own"));

  it("is drawn from the data block on the tour's own page and embedded: the logo of this origin on the chip, a link to the brand's address named by its host name, at home in its corner", () => {
    for (const top of ["self", "other"] as const) {
      const r = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: false }, BRAND), { top, fullscreen: true });
      const [chip] = chips(r);
      expect(chip.tag, top).toBe("a");
      expect(chip.props, top).toMatchObject({ href: "https://www.example.com/", target: "_blank", rel: "noopener noreferrer nofollow", referrerPolicy: "no-referrer" });
      expect(chip.attrs["aria-label"]).toBe("www.example.com (opens in a new tab)");
      expect([chip.props.className, [...chip.classes]]).toEqual(["ms-stamp", ["ms-own"]]);
      const img = r.made.find((m) => m.props.className === "ms-logo")!;
      expect(img.props).toMatchObject({ src: `/brand/logo/${"a".repeat(32)}.png`, alt: "", width: 300, height: 60 });
      expect(r.made.filter((m) => m.props.className === "ms-trial")).toHaveLength(1);
    }
    // Without a link: the chip alone, no link element, the picture named "Logo".
    const alone = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: false }, { ...BRAND, link: null }), { top: "self", fullscreen: true });
    expect(chips(alone).map((m) => m.tag)).toEqual(["span"]);
    expect(alone.made.find((m) => m.props.className === "ms-logo")!.props.alt).toBe("Logo");
  });

  it("stays hidden until its logo has loaded, then shows; the load places the stamp again and lays out nothing else; a logo that fails takes the stamp away", () => {
    const r = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: false }, BRAND), { top: "self", fullscreen: true, hash: "#chapter-1-step-1" });
    const [chip] = chips(r);
    const img = r.made.find((m) => m.props.className === "ms-logo")!;
    expect(chip.classes.has("ms-ready")).toBe(false);
    const view = r.made.find((m) => m.props.className === "dp-view");
    const before = JSON.stringify(view?.props ?? null);
    expect(typeof img.listeners.load).toBe("function");
    img.listeners.load();
    expect(chip.classes.has("ms-ready")).toBe(true);
    // Only the stamp moved: the view (the zoom) was not touched by the load.
    expect(JSON.stringify(view?.props ?? null)).toBe(before);
    expect(typeof img.listeners.error).toBe("function");
    // The player's own source: the load runs placeStamp with the last geometry, never layout.
    const src = PLAYER_JS.slice(PLAYER_JS.indexOf("own.logo?.addEventListener"), PLAYER_JS.indexOf("own.logo?.addEventListener") + 200);
    expect(src).toContain("placeStamp(...lastStamp)");
    expect(src).not.toContain("layout(");
  });

  it("never beside the trial stamp, never on the offline copy, and never from a data block the server did not write", async () => {
    const trial = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: true }, BRAND), { top: "self", fullscreen: true });
    expect([chips(trial).length, trial.made.filter((m) => m.props.className === "ms-trial").length]).toEqual([0, 1]);
    // The offline copy's data block (base ".") carries none, and even one written into it is not drawn.
    const offline = await offlinePageHtml(TOUR);
    expect(offline).not.toContain('"own"');
    const forged = offline.replace('{"base":".",', `{"base":".","own":{"logo":"/brand/logo/${"a".repeat(32)}.png","width":1,"height":1,"label":"x","corner":"tl"},`);
    expect(forged).not.toBe(offline);
    expect(chips(runPlayer(forged, { top: "self", fullscreen: true }))).toEqual([]);
    // A logo address of anywhere else, or a corner it does not know, is no stamp.
    const page = pageHtml(TOUR, "", {}, { line: true, stamp: false }, BRAND);
    for (const bad of [page.replace(`"own":{"logo":"/brand/logo/`, `"own":{"logo":"https://elsewhere.example/brand/logo/`), page.replace('"corner":"tl"', '"corner":"middle"')]) {
      expect(bad).not.toBe(page);
      expect(chips(runPlayer(bad, { top: "self", fullscreen: true }))).toEqual([]);
    }
  });

  it("takes its shape as a class on the chip, on its own page and embedded: a rectangle adds ms-rect, a pill or a shape it does not know adds nothing; the trial stamp never takes it", () => {
    for (const top of ["self", "other"] as const) {
      const r = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: false }, { ...BRAND, shape: "rectangle" }), { top, fullscreen: true });
      const [chip] = chips(r);
      expect([chip.props.className, [...chip.classes].sort()], top).toEqual(["ms-stamp", ["ms-own", "ms-rect"]]);
      expect(chip.attrs.style, top).toBeUndefined();
    }
    const pill = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: false }, { ...BRAND, shape: "pill" }), { top: "other", fullscreen: true });
    expect([...chips(pill)[0].classes]).toEqual(["ms-own"]);
    const page = pageHtml(TOUR, "", {}, { line: true, stamp: false }, { ...BRAND, shape: "rectangle" });
    expect(page).toContain('"corner":"tl","link":"https://www.example.com/","shape":"rectangle"');
    const odd = page.replace('"shape":"rectangle"', '"shape":"round"');
    expect(odd).not.toBe(page);
    expect([...chips(runPlayer(odd, { top: "self", fullscreen: true }))[0].classes]).toEqual(["ms-own"]);
    // The trial stamp: no own chip and nothing with the class.
    const trial = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: true }, { ...BRAND, shape: "rectangle" }), { top: "self", fullscreen: true });
    expect(trial.made.filter((m) => m.classes.has("ms-rect") || String(m.props.className ?? "").includes("ms-rect"))).toEqual([]);
  });
});

describe("Back to dashboard (src/back-link.ts)", () => {
  const back = (r: Run) => r.made.filter((m) => m.tag === "a" && m.props.textContent === BACK_TO_DASHBOARD);

  it("a public tour's page opened with the dashboard's fragment shows one link to the dashboard's Tours page, and takes the fragment out of the address", () => {
    const r = runPlayer(pageHtml(TOUR, "", {}, { line: true, stamp: false }), { top: "self", fullscreen: true, hash: FROM_DASHBOARD });
    const [a] = back(r);
    expect(back(r)).toHaveLength(1);
    expect([a.props.href, a.props.className]).toEqual(["/dashboard/tours", "dp-back-link"]);
    expect(r.replaced[0]).toBe("/t/abcdefghij");
    // The tour starts as without a fragment: the address holds no step.
    expect(r.replaced.every((u) => !String(u).includes("from="))).toBe(true);
  });

  it("a restricted tour's page shows it too", () => {
    const r = runPlayer(pageHtml(TOUR, "/t/abcdefghij"), { top: "self", fullscreen: true, hash: FROM_DASHBOARD });
    expect(back(r).map((a) => a.props.href)).toEqual(["/dashboard/tours"]);
  });

  it("never inside a frame, never in the offline copy, never in the editor's preview, and never without the fragment", async () => {
    for (const top of ["other", "throws"] as const) expect(back(runPlayer(pageHtml(TOUR, ""), { top, fullscreen: true, hash: FROM_DASHBOARD })), top).toEqual([]);
    expect(back(runPlayer(await offlinePageHtml(TOUR), { top: "self", fullscreen: true, path: "/index.html", hash: FROM_DASHBOARD }))).toEqual([]);
    expect(back(runPlayer(pageHtml(TOUR, "/api/v1/tours/tour_" + "1".repeat(24)), { top: "self", fullscreen: true, hash: FROM_DASHBOARD }))).toEqual([]);
    for (const hash of ["", "#chapter-1-step-1", "#from=dashboardx"]) expect(back(runPlayer(pageHtml(TOUR, ""), { top: "self", fullscreen: true, hash })), hash).toEqual([]);
  });

  it("a tour's page reached from another site's page shows no link, even with the fragment; from this address, or with no referrer, it does", () => {
    for (const [referrer, shown] of [["https://chat.example.net/room/1", false], ["https://tours.example.com.evil.example.net/", false], ["https://tours.example.com/t/other", true], ["", true]] as const) {
      const r = runPlayer(pageHtml(TOUR, ""), { top: "self", fullscreen: true, hash: FROM_DASHBOARD, referrer });
      expect(back(r).length, referrer).toBe(shown ? 1 : 0);
    }
  });
});
