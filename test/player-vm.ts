// Test only: the player's own bundled script (PLAYER_JS, the file a tour page loads) run in a
// fresh Node `vm` context against a stand-in document that records every element the player
// makes, its attributes, its properties (hidden, textContent, tabIndex) and its children, and
// every listener, so a test can walk what the page shows, press its buttons and send it keys.
// It is not a browser: no layout, no CSS, no focus rules. The data block is taken from the exact
// HTML the page writes. Node only: the Workers runtime runs no code from a string.
import vm from "node:vm";
import { PLAYER_JS } from "../src/player/assets.ts";

export type Made = { tag: string; attrs: Record<string, string>; props: Record<PropertyKey, unknown>; children: unknown[]; classes: Set<string>; listeners: Record<string, ((e?: unknown) => void)[]>; self?: unknown };

export type Run = {
  made: Made[];
  root: Made;
  /** The element the stand-in made for `self`, or undefined for a text node or a stand-in. */
  of(self: unknown): Made | undefined;
  /** Every element under the player's element that is shown: not hidden itself and not inside a hidden one. */
  shown(): Made[];
  /** Calls the element's click listeners, as a press of a button does. */
  click(m: Made): void;
  /** Sends a key to the document's keydown listeners. */
  key(key: string): void;
  /** The addresses the player wrote with history.replaceState. */
  replaced: unknown[];
  rootClasses: Set<string>;
};

export function runPlayer(html: string, opts: { framed?: boolean; hash?: string } = {}): Run {
  const block = /<script type="application\/json" id="tour">([\s\S]*?)<\/script>/.exec(html);
  if (block === null) throw new Error("no data block");
  const made: Made[] = [];
  const replaced: unknown[] = [];
  const docListeners: Record<string, ((e: unknown) => void)[]> = {};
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
  const bySelf = new Map<unknown, Made>();
  const element = (tag: string): unknown => {
    const m: Made = { tag, attrs: {}, props: {}, children: [], classes: new Set(), listeners: {} };
    made.push(m);
    const store: Record<PropertyKey, unknown> = {
      tagName: tag.toUpperCase(),
      classList: classList(m.classes),
      setAttribute: (k: string, v: unknown) => (m.attrs[k] = String(v)),
      addEventListener: (t: string, f: () => void) => (m.listeners[t] ??= []).push(f),
      getAttribute: (k: string) => m.attrs[k] ?? null,
      removeAttribute: (k: string) => delete m.attrs[k],
      append: (...kids: unknown[]) => m.children.push(...kids),
      prepend: (...kids: unknown[]) => m.children.unshift(...kids),
      appendChild: (kid: unknown) => m.children.push(kid),
      before: () => {},
      insertBefore: (kid: unknown) => m.children.push(kid),
      replaceChildren: (...kids: unknown[]) => m.children.splice(0, m.children.length, ...kids),
      contains: (kid: unknown) => {
        const walk = (x: Made): boolean => x.children.some((k) => k === kid || (bySelf.has(k) && walk(bySelf.get(k)!)));
        return walk(m);
      },
      closest: () => null,
      focus: () => {
        documentStore.activeElement = m.self;
      },
      style: thing(),
      dataset: {},
      children: [],
      hidden: false,
      inert: false,
      disabled: false,
      textContent: "",
    };
    const proxy = thing(store);
    m.self = new Proxy(proxy as object, {
      get: (t, p) => Reflect.get(t, p),
      set(t, p, v) {
        m.props[p] = v;
        return Reflect.set(t, p, v);
      },
    });
    // The children list the player reads ([...dots.children]).
    Object.defineProperty(store, "children", { get: () => m.children });
    bySelf.set(m.self, m);
    return m.self;
  };
  const rootClasses = new Set<string>();
  const tourBlock = thing({ textContent: block[1] });
  const rootSelf = element("main");
  const docEl = thing({ classList: classList(rootClasses) });
  const documentStore: Record<PropertyKey, unknown> = {
    readyState: "complete",
    documentElement: docEl,
    fullscreenEnabled: false,
    fullscreenElement: null,
    getElementById: (id: string) => (id === "tour" ? tourBlock : id === "player" ? rootSelf : null),
    createElement: (tag: string) => element(tag),
    createElementNS: (_ns: string, tag: string) => element(`svg:${tag}`),
    createTextNode: () => thing(),
    querySelector: (sel: string) => (sel === ".dp-made" ? (html.includes('<p class="dp-made">') ? thing() : null) : thing()),
    addEventListener: (t: string, f: (e: unknown) => void) => (docListeners[t] ??= []).push(f),
    activeElement: null,
    contains: () => true,
    referrer: "",
    hidden: false,
  };
  const document = thing(documentStore);
  const window: Record<string, unknown> = { matchMedia: () => thing({ matches: false, addEventListener: () => {} }), addEventListener: () => {}, setTimeout: () => 0, clearTimeout: () => {}, innerHeight: 900 };
  window.self = window;
  window.top = opts.framed ? {} : window;
  const url = new URL("https://tours.example.com/t/abcdefghij");
  const location = { origin: url.origin, protocol: url.protocol, host: url.host, pathname: url.pathname, hash: opts.hash ?? "", search: "" };
  const context: Record<string, unknown> = {
    document,
    window,
    location,
    history: {
      state: null,
      replaceState: (_s: unknown, _t: unknown, to: unknown) => {
        replaced.push(to);
        const s = String(to);
        location.hash = s.startsWith("#") ? s : "";
      },
    },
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
  const root = bySelf.get(rootSelf)!;
  const shown = (): Made[] => {
    const out: Made[] = [];
    const walk = (m: Made) => {
      for (const k of m.children) {
        const c = bySelf.get(k);
        if (c === undefined || c.props.hidden === true) continue;
        out.push(c);
        walk(c);
      }
    };
    walk(root);
    return out;
  };
  return {
    made,
    root,
    of: (self) => bySelf.get(self),
    shown,
    click: (m) => (m.listeners.click ?? []).forEach((f) => f({ target: m.self })),
    key: (key) => (docListeners.keydown ?? []).forEach((f) => f({ key, altKey: false, ctrlKey: false, metaKey: false, defaultPrevented: false, preventDefault() {} })),
    replaced,
    rootClasses,
  };
}

/** What an element says: its text, and its accessible name. */
export const says = (m: Made): string[] => [m.props.textContent, m.attrs["aria-label"], m.props.title, m.props.alt].filter((s): s is string => typeof s === "string" && s !== "");
