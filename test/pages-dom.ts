// Test only: a small stand-in for a browser's document, built from the sign-in pages' own
// HTML, so the tests can read what each page shows and (under Node) run the pages' script
// against it. It understands exactly the HTML those pages use: elements, attributes,
// text, a doctype and void elements. No page script, style or entity beyond the five
// basic ones. It is not a browser: layout, focus rules and CSS are not modelled.

import { SOURCE_URL_DEFAULT } from "../src/https-address.ts";
import { SOURCE_LINE_ID, sourceFooterHtml } from "../src/source.ts";

const VOID = new Set(["meta", "link", "input", "br", "img", "hr", "source"]);
const ENTITIES: Record<string, string> = { "&amp;": "&", "&lt;": "<", "&gt;": ">", "&quot;": '"', "&#39;": "'" };

export class FakeText {
  parent: FakeElement | null = null;
  constructor(public text: string) {}
  // A browser's body.children holds elements only; the page reader keeps text nodes beside them, so a script walking
  // body.children (the dashboard's modal rules) finds these, and they take its marks as nothing.
  setAttribute(): void {}
  removeAttribute(): void {}
}

type Listener = (event: FakeEvent) => void;

/** What a keyboard event carries besides its type: the key, whether Shift was held, and whether it is a held key's repeat. */
export type KeyInit = { key?: string; shiftKey?: boolean; repeat?: boolean };

export class FakeEvent {
  defaultPrevented = false;
  readonly key: string;
  readonly shiftKey: boolean;
  readonly repeat: boolean;
  constructor(
    public type: string,
    public target: FakeElement,
    init: KeyInit = {},
  ) {
    this.key = init.key ?? "";
    this.shiftKey = init.shiftKey === true;
    this.repeat = init.repeat === true;
  }
  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

export class FakeElement {
  readonly attrs = new Map<string, string>();
  children: (FakeElement | FakeText)[] = [];
  parent: FakeElement | null = null;
  /** What the script set through the CSSOM (`el.style.width = …`); never an attribute. */
  readonly style: Record<string, string> = {};
  private readonly listeners = new Map<string, Listener[]>();
  private currentValue: string | null = null;
  private currentChecked: boolean | null = null;
  /** A progress bar's `max`, as the script sets the property. */
  max = 1;
  /** A checkbox's mixed state, as the script sets the property (never an attribute); a click clears it, as in a browser. */
  indeterminate = false;

  constructor(
    public readonly tagName: string,
    public readonly doc: FakeDocument,
  ) {
    // A custom property set through the CSSOM (`el.style.setProperty("--x", …)`) lands in the same record, under its own name.
    Object.defineProperty(this.style, "setProperty", { enumerable: false, value: (name: string, value: string) => void (this.style[String(name)] = String(value)) });
  }

  /** The element's parent, as the DOM names it (the script walks up from a field to the question's body). */
  get parentNode(): FakeElement | null {
    return this.parent;
  }
  get id(): string {
    return this.attrs.get("id") ?? "";
  }
  set id(v: string) {
    this.attrs.set("id", String(v));
  }
  get className(): string {
    return this.attrs.get("class") ?? "";
  }
  set className(v: string) {
    this.attrs.set("class", String(v));
  }
  get type(): string {
    return this.attrs.get("type") ?? (this.tagName === "button" ? "submit" : "");
  }
  set type(v: string) {
    this.attrs.set("type", String(v));
  }
  get hidden(): boolean {
    return this.attrs.has("hidden");
  }
  set hidden(v: boolean) {
    if (v) this.attrs.set("hidden", "");
    else this.attrs.delete("hidden");
  }
  get disabled(): boolean {
    return this.attrs.has("disabled");
  }
  set disabled(v: boolean) {
    if (v) this.attrs.set("disabled", "");
    else this.attrs.delete("disabled");
  }
  get value(): string {
    return this.currentValue ?? this.attrs.get("value") ?? "";
  }
  set value(v: string) {
    this.currentValue = String(v);
  }
  /** A checkbox's or radio button's state; setting a radio button checked unchecks the others of its name, as a browser does. */
  get checked(): boolean {
    return this.currentChecked ?? this.attrs.has("checked");
  }
  set checked(v: boolean) {
    this.currentChecked = v === true;
    const name = this.getAttribute("name");
    if (v !== true || this.type !== "radio" || name === null) return;
    for (const e of this.doc.root.all()) if (e !== this && e.tagName === "input" && e.type === "radio" && e.getAttribute("name") === name) e.currentChecked = false;
  }
  get textContent(): string {
    return this.children.map((c) => (c instanceof FakeText ? c.text : c.textContent)).join("");
  }
  set textContent(v: string) {
    for (const c of this.children) c.parent = null;
    const t = new FakeText(String(v));
    t.parent = this;
    this.children = String(v) === "" ? [] : [t];
  }
  /** Markup is never set by the pages' script: anything that would parse HTML fails the test. */
  set innerHTML(_v: string) {
    throw new Error("innerHTML was set");
  }
  set outerHTML(_v: string) {
    throw new Error("outerHTML was set");
  }
  insertAdjacentHTML(): never {
    throw new Error("insertAdjacentHTML was called");
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name) ?? null;
  }
  setAttribute(name: string, value: string): void {
    if (name === "style" || name.startsWith("on")) throw new Error(`the script set the ${name} attribute`);
    this.attrs.set(name, String(value));
  }
  removeAttribute(name: string): void {
    this.attrs.delete(name);
  }
  hasAttribute(name: string): boolean {
    return this.attrs.has(name);
  }
  appendChild<T extends FakeElement | FakeText>(child: T): T {
    if (child.parent) child.parent.removeChild(child);
    child.parent = this;
    this.children.push(child);
    return child;
  }
  removeChild<T extends FakeElement | FakeText>(child: T): T {
    this.children = this.children.filter((c) => c !== child);
    child.parent = null;
    if (this.doc.activeElement && (this.doc.activeElement === child || (child instanceof FakeElement && child.contains(this.doc.activeElement)))) this.doc.activeElement = this.doc.body;
    return child;
  }
  remove(): void {
    this.parent?.removeChild(this);
  }
  /** `child` put before `ref` (at the end when ref is null), as the DOM does. */
  insertBefore<T extends FakeElement | FakeText>(child: T, ref: FakeElement | FakeText | null): T {
    if (child.parent) child.parent.removeChild(child);
    child.parent = this;
    const at = ref === null ? -1 : this.children.indexOf(ref);
    if (at < 0) this.children.push(child);
    else this.children.splice(at, 0, child);
    return child;
  }
  get nextSibling(): FakeElement | FakeText | null {
    if (this.parent === null) return null;
    const list = this.parent.children;
    return list[list.indexOf(this) + 1] ?? null;
  }
  /** True while the element is in its document. */
  get isConnected(): boolean {
    return this.doc.root.contains(this);
  }
  /** The elements under this one with any of the tag names of a comma-separated list ("button, input"). */
  querySelectorAll(sel: string): FakeElement[] {
    const tags = sel.split(",").map((t) => t.trim().toLowerCase());
    if (tags.some((t) => !/^[a-z][a-z0-9]*$/.test(t))) throw new Error(`the stand-in takes tag names only: ${sel}`);
    return this.all().filter((e) => tags.includes(e.tagName));
  }
  removeEventListener(type: string, fn: Listener): void {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  contains(other: FakeElement | null): boolean {
    for (let at: FakeElement | null = other; at !== null; at = at.parent) if (at === this) return true;
    return false;
  }
  addEventListener(type: string, fn: Listener): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  /** Runs this element's listeners for `type`, then its ancestors' (bubbling). */
  dispatch(type: string, init: KeyInit = {}): FakeEvent {
    const event = new FakeEvent(type, this, init);
    for (let at: FakeElement | null = this; at !== null; at = at.parent) for (const fn of at.listeners.get(type) ?? []) fn(event);
    return event;
  }
  focus(): void {
    this.doc.activeElement = this;
    this.doc.focusLog.push(this.id || this.tagName);
  }
  select(): void {}
  /**
   * What a person's click does: nothing on a disabled control; a radio button is checked (then
   * "change"); a checkbox is turned over and leaves its mixed state (then "change"), as Space on
   * it does in a browser; a submit button submits its form.
   */
  click(): FakeEvent | null {
    if (this.disabled) return null;
    const turnsOn = this.tagName === "input" && this.type === "radio" && !this.checked;
    if (turnsOn) this.checked = true;
    const flips = this.tagName === "input" && this.type === "checkbox";
    if (flips) {
      this.indeterminate = false;
      this.checked = !this.checked;
    }
    const event = this.dispatch("click");
    if (turnsOn || flips) this.dispatch("change");
    if (!event.defaultPrevented && this.tagName === "button" && this.type === "submit") {
      const form = this.closest("form");
      if (form) form.dispatch("submit");
    }
    return event;
  }
  closest(tag: string): FakeElement | null {
    for (let at: FakeElement | null = this; at !== null; at = at.parent) if (at.tagName === tag) return at;
    return null;
  }
  /** Every descendant element, in document order. */
  all(): FakeElement[] {
    const out: FakeElement[] = [];
    for (const c of this.children) if (c instanceof FakeElement) out.push(c, ...c.all());
    return out;
  }
  /** True when this element and every ancestor is shown: not `hidden`, and not inside head or noscript. */
  get shown(): boolean {
    for (let at: FakeElement | null = this; at !== null; at = at.parent) if (at.hidden || at.tagName === "head" || at.tagName === "noscript") return false;
    return true;
  }
}

export class FakeDocument {
  readonly root: FakeElement;
  activeElement: FakeElement | null = null;
  /** The ids (or tag names) of everything focused, in order. */
  readonly focusLog: string[] = [];

  constructor(html: string) {
    this.root = new FakeElement("#document", this);
    parseInto(this, html);
  }
  /** When set, every use of the document by a script is written here as "document", in order with what else the test logs. */
  log: string[] | null = null;
  get body(): FakeElement {
    this.log?.push("document");
    return this.root.all().find((e) => e.tagName === "body")!;
  }
  get head(): FakeElement {
    return this.root.all().find((e) => e.tagName === "head")!;
  }
  /** The text of <title>, as a browser's document.title reads and writes it. */
  get title(): string {
    return this.root.all().find((e) => e.tagName === "title")?.textContent ?? "";
  }
  set title(v: string) {
    this.log?.push("document");
    const t = this.root.all().find((e) => e.tagName === "title");
    if (t) t.textContent = String(v);
  }
  /** Listeners on the document: events dispatched on any element bubble up to them. */
  addEventListener(type: string, fn: (event: FakeEvent) => void): void {
    this.root.addEventListener(type, fn);
  }
  removeEventListener(type: string, fn: (event: FakeEvent) => void): void {
    this.root.removeEventListener(type, fn);
  }
  /** The first element matching `tag` or `tag.class` (the only selectors the stand-in takes), or null. */
  querySelector(sel: string): FakeElement | null {
    const m = /^([a-z][a-z0-9]*)(?:\.([a-z][a-z0-9-]*))?$/.exec(sel);
    if (m === null) throw new Error(`the stand-in takes tag or tag.class only: ${sel}`);
    return this.root.all().find((e) => e.tagName === m[1] && (m[2] === undefined || e.className.split(/\s+/).includes(m[2]))) ?? null;
  }
  getElementById(id: string): FakeElement | null {
    this.log?.push("document");
    return this.root.all().find((e) => e.id === id) ?? null;
  }
  createElement(tag: string): FakeElement {
    this.log?.push("document");
    return new FakeElement(tag.toLowerCase(), this);
  }
  /** A text node: what a page script puts beside elements in one line (the terms page's line of links). */
  createTextNode(text: string): FakeText {
    this.log?.push("document");
    return new FakeText(String(text));
  }
  /** Writing a cookie fails the test: the pages' script never touches one. */
  get cookie(): string {
    throw new Error("document.cookie was read");
  }
  set cookie(_v: string) {
    throw new Error("document.cookie was written");
  }
  write(): never {
    throw new Error("document.write was called");
  }
}

function decode(s: string): string {
  return s.replace(/&(?:amp|lt|gt|quot|#39);/g, (m) => ENTITIES[m]);
}

function parseInto(doc: FakeDocument, html: string): void {
  const stack: FakeElement[] = [doc.root];
  const token = /<!--[\s\S]*?-->|<!doctype[^>]*>|<(\/?)([a-z][a-z0-9]*)((?:\s+[a-z-]+(?:="[^"]*")?)*)\s*>|([^<]+)/gi;
  let consumed = 0;
  for (const m of html.matchAll(token)) {
    if (m.index !== consumed) throw new Error(`the page's HTML could not be read at ${consumed}: ${html.slice(consumed, consumed + 40)}`);
    consumed += m[0].length;
    const top = stack[stack.length - 1];
    if (m[4] !== undefined) {
      top.appendChild(new FakeText(decode(m[4])));
      continue;
    }
    if (m[2] === undefined) continue; // a comment or the doctype
    const tag = m[2].toLowerCase();
    if (m[1] === "/") {
      if (top.tagName !== tag) throw new Error(`</${tag}> closes <${top.tagName}>`);
      stack.pop();
      continue;
    }
    const el = new FakeElement(tag, doc);
    for (const a of (m[3] ?? "").matchAll(/([a-z-]+)(?:="([^"]*)")?/gi)) el.attrs.set(a[1].toLowerCase(), decode(a[2] ?? ""));
    top.appendChild(el);
    if (!VOID.has(tag)) stack.push(el);
  }
  if (consumed !== html.length) throw new Error("the page's HTML has text the reader did not take");
  if (stack.length !== 1) throw new Error(`<${stack[stack.length - 1].tagName}> is never closed`);
}

/** The source address the next source line check expects (expectSourceUrl). */
let expectedSourceUrl = SOURCE_URL_DEFAULT;

/**
 * Sets the address the source line of the documents checked from now on must link to: a test
 * that serves its pages with a SOURCE_URL of its own sets it, and sets it back (no argument) when
 * it is done. Without a call it is the default, SOURCE_URL_DEFAULT.
 */
export function expectSourceUrl(url: string = SOURCE_URL_DEFAULT): void {
  expectedSourceUrl = url;
}

const MARKUP_ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const escapeMarkup = (text: string) => text.replace(/[&<>"']/g, (ch) => MARKUP_ESCAPES[ch]);

/** An element written back as markup, as it stands now: its attributes in order, its children, every text escaped. */
export function markupOf(node: FakeElement | FakeText): string {
  if (node instanceof FakeText) return escapeMarkup(node.text);
  const attrs = [...node.attrs].map(([n, v]) => ` ${n}="${escapeMarkup(v)}"`).join("");
  if (VOID.has(node.tagName)) return `<${node.tagName}${attrs}>`;
  return `<${node.tagName}${attrs}>${node.children.map(markupOf).join("")}</${node.tagName}>`;
}

/**
 * The source line of the document `el` is in (src/source.ts), or null when the document has
 * none (a stand-in page a test built by hand). Strict: a document with more than one element of
 * class "source", or a source line whose markup, as it stands now, is not exactly the footer for
 * the expected address (expectSourceUrl), throws. So nothing else can hide in it: a second link,
 * a name, a node a script put there. The one change allowed is the one a dashboard question
 * makes while it is open: `inert` and `aria-hidden="true"` on the footer, after its own
 * attributes (Dash.question, src/dash/script.ts). The helpers below leave only that line out.
 */
export function sourceLineOf(el: FakeElement): FakeElement | null {
  const found = el.doc.root.all().filter((e) => e.className.split(/\s+/).includes("source"));
  if (found.length === 0) return null;
  if (found.length > 1) throw new Error(`a page holds the source line once, not ${found.length} times`);
  const want = sourceFooterHtml(expectedSourceUrl);
  const behindQuestion = want.replace(`id="${SOURCE_LINE_ID}">`, `id="${SOURCE_LINE_ID}" inert="" aria-hidden="true">`);
  const got = markupOf(found[0]);
  if (got !== want && got !== behindQuestion) throw new Error(`the source line is not the expected one: ${got}`);
  return found[0];
}

/**
 * Whether `e` is in the source line at the foot of a page (sourceLineOf, which throws for a line
 * that is not exactly the expected one): the same on every page, pinned by
 * test/source-link.test.ts, and left out of the checks of a page's own words and links.
 */
export function inSourceLine(e: FakeElement): boolean {
  const footer = sourceLineOf(e);
  return footer !== null && footer.contains(e);
}

/**
 * The text of every text node under `el`, trimmed, with runs of white space as one space, empty
 * ones left out. The source line is left out (sourceLineOf, which throws for a line that is not
 * exactly the expected one).
 */
export function textNodes(el: FakeElement, filter: (parent: FakeElement) => boolean = () => true): string[] {
  const out: string[] = [];
  const footer = sourceLineOf(el);
  const walk = (node: FakeElement) => {
    if (node === footer) return;
    for (const c of node.children) {
      if (c instanceof FakeText) {
        const t = c.text.replace(/\s+/g, " ").trim();
        if (t !== "" && filter(node)) out.push(t);
      } else if (c.tagName === "img") {
        // An image's alt is its text: what a person reads in the picture, or hears, or sees when it cannot load
        // (the wordmark's "Mythicshot"). A decorative image's empty alt is no text.
        const alt = (c.getAttribute("alt") ?? "").replace(/\s+/g, " ").trim();
        if (alt !== "" && filter(node)) out.push(alt);
      } else walk(c);
    }
  };
  walk(el);
  return out;
}

/** An element's text as a person takes it in: its text, with each image's alt in the image's place. */
function seenText(el: FakeElement): string {
  return el.children.map((c) => (c instanceof FakeText ? c.text : c.tagName === "img" ? c.getAttribute("alt") ?? "" : seenText(c))).join("");
}

/**
 * What a person sees in the body now: the text of every shown element, block by block, as one
 * line each. The source line at the foot of the page (src/source.ts) is left out: it is the same
 * on every page, and test/source-link.test.ts pins it. sourceLineOf throws for a line that is not
 * exactly the expected one.
 */
export function visibleText(doc: FakeDocument): string[] {
  const BLOCKS = new Set(["p", "h1", "h2", "label", "button", "li"]);
  const out: string[] = [];
  const footer = sourceLineOf(doc.root);
  for (const el of doc.body.all()) {
    if (!el.shown || !BLOCKS.has(el.tagName)) continue;
    if (footer !== null && footer.contains(el)) continue;
    // A row of a list: its parts in order, a button in it left to its own line.
    const t = el.tagName === "li" ? textNodes(el, (p) => p.closest("button") === null).join(" | ") : seenText(el).replace(/\s+/g, " ").trim();
    if (t !== "") out.push(t);
  }
  return out;
}

/**
 * A stand-in for a browser's localStorage, one per browser: tabs of the same browser share one.
 * `log` holds every call in order ("get <key>", "set <key> <value>", "remove <key>").
 */
export class FakeStorage {
  readonly items = new Map<string, string>();
  readonly log: string[] = [];
  getItem(key: string): string | null {
    this.log.push(`get ${key}`);
    return this.items.has(key) ? this.items.get(key)! : null;
  }
  setItem(key: string, value: string): void {
    this.log.push(`set ${key} ${value}`);
    this.items.set(String(key), String(value));
  }
  removeItem(key: string): void {
    this.log.push(`remove ${key}`);
    this.items.delete(String(key));
  }
}
