// The clip editor's script as it ships (src/clip/assets.ts, CLIP_JS), run against a stand-in document,
// worker, fetch and Dash (card W4a rework): Cancel pressed twice and Escape after it end the run once
// and leave the page usable; Undo and Redo set the lists and the preview's speed; "Save as a new
// clip" from a clip that is not public aims under the restricted limit; a decoder that gave fewer
// frames than planned saves nothing; a range answer with an odd Content-Range is a failure, a file
// that changed between two reads is read again; signed out mid-upload goes to the sign-in handling.
import { runInNewContext } from "node:vm";
import { describe, expect, it } from "vitest";
import { CLIP_JS } from "../src/clip/assets.ts";
import { MAKE_FAILED, SEND_FAILED, TEXT } from "../src/clip/words.ts";

const ID = `med_${"a".repeat(24)}`;
const S = 1_000_000;
const INFO = { codec: "avc", width: 1280, height: 720, rotation: 0, flipped: false, squarePixels: true, sound: false, decodable: true, duration: 10 * S, frameTimes: Array.from({ length: 300 }, (_, i) => Math.round((i * S) / 30)) };

type Listener = (ev: any) => void;
class Node0 {
  listeners = new Map<string, Listener[]>();
  addEventListener(type: string, fn: Listener) {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), fn]);
  }
  removeEventListener(type: string, fn: Listener) {
    this.listeners.set(type, (this.listeners.get(type) ?? []).filter((f) => f !== fn));
  }
  dispatch(type: string, ev: any = {}) {
    for (const f of [...(this.listeners.get(type) ?? [])]) f({ target: this, preventDefault() {}, ...ev });
  }
}
class El extends Node0 {
  private text = "";
  // As in a page: setting the text replaces the element's children.
  get textContent() {
    return this.text;
  }
  set textContent(v: string) {
    this.text = v;
    this.said.push(v);
    this.children = [];
  }
  /** Every text this element was given, in order (a live region may read each one). */
  said: string[] = [];
  hidden = false;
  disabled = false;
  value = "";
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs = new Map<string, string>();
  classes = new Set<string>();
  classList = { toggle: (c: string, on: boolean) => (on ? this.classes.add(c) : this.classes.delete(c)) };
  children: unknown[] = [];
  className = "";
  type = "";
  // The video's own.
  currentTime = 0;
  paused = true;
  playbackRate = 1;
  src = "";
  constructor(
    public id: string,
    public tagName = "DIV",
    private doc?: Doc,
  ) {
    super();
  }
  click() {
    if (!this.disabled) this.dispatch("click");
  }
  focus() {
    if (this.doc) this.doc.activeElement = this;
  }
  setAttribute(k: string, v: string) {
    this.attrs.set(k, v);
  }
  getAttribute(k: string) {
    return this.attrs.get(k) ?? null;
  }
  append(...xs: unknown[]) {
    this.children.push(...xs);
  }
  replaceChildren(...xs: unknown[]) {
    this.children = xs;
  }
  getBoundingClientRect() {
    return { left: 0, top: 0, width: 1000, height: 50 };
  }
  setPointerCapture() {}
  pause() {
    this.paused = true;
  }
  play() {
    this.paused = false;
    return Promise.resolve();
  }
}
class Doc extends Node0 {
  els = new Map<string, El>();
  activeElement: El | null = null;
  getElementById(id: string) {
    if (!this.els.has(id)) this.els.set(id, new El(id, id === "ce-video" ? "VIDEO" : id === "ce-speed" || id === "ce-scale" ? "SELECT" : "BUTTON", this));
    return this.els.get(id)!;
  }
  createElement(tag: string) {
    return new El("", tag.toUpperCase(), this);
  }
}

class FakeWorker extends Node0 {
  static all: FakeWorker[] = [];
  ended = false;
  got: any[] = [];
  /** The page's number for the clip last opened here. */
  source: unknown = null;
  /** The source a make started from, which its made clip names, as the real worker does. */
  makeSource: unknown = null;
  /** Opens this worker leaves unanswered, as a worker that hangs. */
  silent = 0;
  constructor(public url: string) {
    super();
    FakeWorker.all.push(this);
  }
  postMessage(m: any) {
    this.got.push(m);
    if (m.type === "make") this.makeSource = this.source;
    if (this.ended) return;
    if (m.type === "probe") setTimeout(() => this.say({ type: "probed", support: { ok: true, codec: "avc1.640028", format: "avc" } }), 0);
    if (m.type === "open") {
      this.source = m.source;
      if (this.silent > 0) {
        this.silent--;
        return;
      }
      setTimeout(() => this.say({ type: "opened", info: INFO, problem: null }), 0);
    }
  }
  say(data: any) {
    // A made clip names the source it came from, unless the test says otherwise.
    const named = data !== null && typeof data === "object" && data.type === "made" && !("source" in data) ? { ...data, source: this.makeSource } : data;
    if (!this.ended) this.dispatch("message", { data: named });
  }
  terminate() {
    this.ended = true;
  }
}

type Answer = { status: number; data: unknown; retryAfter: string | null };
type FileAnswer = { status: number; headers: Record<string, string>; bytes: number };

async function settle(n = 20) {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
}

/** Past the shortened wait for a worker that does not answer. */
async function pastWait() {
  await new Promise((r) => setTimeout(r, 30));
  await settle(40);
}

function page(o: { hangs?: (n: number) => boolean; access?: string; item?: () => Record<string, unknown>; hold?: () => Promise<void> | null; file?: (round: number, headers: Record<string, string>) => FileAnswer; api?: (method: string, path: string, body?: unknown) => Answer | Promise<Answer> | null } = {}) {
  FakeWorker.all = [];
  const doc = new Doc();
  doc.getElementById("ce").dataset = { maxBytes: "52428800", restrictedMaxBytes: "70000000" };
  doc.getElementById("ce").hidden = true;
  doc.getElementById("ce-dialog").hidden = true;
  doc.getElementById("ce-speed").value = "1";
  doc.getElementById("ce-scale").value = "1";
  doc.getElementById("ce-play").textContent = "Play";
  const win = new Node0();
  const calls = { signedOut: 0, api: [] as string[], bodies: [] as unknown[], fetch: [] as Record<string, string>[] };
  let round = 0;
  const fileAnswer: (round: number, headers: Record<string, string>) => FileAnswer = o.file ?? (() => ({ status: 200, headers: { etag: '"e1"' }, bytes: 4_000_000 }));
  const fetch = async (_url: string, init: { headers: Record<string, string> }) => {
    calls.fetch.push(init.headers);
    const held = o.hold?.();
    if (held) await held;
    const a = fileAnswer(round++, init.headers);
    return { status: a.status, headers: { get: (k: string) => a.headers[k] ?? null }, blob: async () => new Blob([new Uint8Array(a.bytes)]) };
  };
  const item = { id: ID, kind: "clip", content_type: "video/mp4", title: "Clip", bytes: 4_000_000, width: 1280, height: 720, duration_ms: 10_000, access: o.access ?? "public", stamped: false };
  const Dash = {
    start: (f: () => void) => f(),
    api: async (method: string, path: string, body?: unknown) => {
      calls.api.push(`${method} ${path}`);
      calls.bodies.push(body);
      const custom = o.api?.(method, path, body);
      if (custom !== undefined && custom !== null) return custom;
      if (method === "GET" && path === `/api/v1/media/${ID}`) return { status: 200, data: { ...item, ...(o.item?.() ?? {}) }, retryAfter: null };
      return { status: 500, data: null, retryAfter: null };
    },
    failure: () => "FAIL",
    errorOf: () => "",
    signedOut: () => calls.signedOut++,
    formatBytes: (n: number) => `${n} B`,
  };
  const ctx: Record<string, unknown> = {
    document: doc,
    window: win,
    location: { pathname: `/gifs/${ID}/edit` },
    navigator: {},
    performance: { now: () => Date.now() },
    requestAnimationFrame: () => 0,
    // The page's wait for a worker's answer (20 s) ends at once when the test makes workers hang.
    setTimeout: o.hangs === undefined ? setTimeout : (f: () => void, ms?: number) => setTimeout(f, ms === 20_000 ? 5 : ms),
    clearTimeout,
    Promise,
    Blob,
    URL: { createObjectURL: () => "blob:x", revokeObjectURL: () => {} },
    Worker: FakeWorker,
    HTMLElement: El,
    fetch,
    Dash,
    JSON,
    Math,
    Number,
    String,
    Array,
    Object,
    Set,
    Map,
    RegExp,
    Uint8Array,
    Int32Array,
    Float64Array,
    Error,
    TypeError,
    console,
  };
  // This page's own workers: a page of an earlier test whose work is still finishing never lends it one.
  const mine: FakeWorker[] = [];
  ctx.Worker = class extends FakeWorker {
    constructor(url: string) {
      super(url);
      mine.push(this);
      // A worker the test makes hang (by its number, from 0) leaves its open unanswered.
      if (o.hangs?.(mine.length - 1)) this.silent = 1;
    }
  };
  runInNewContext(CLIP_JS, ctx);
  const $ = (id: string) => doc.getElementById(id);
  const lastWorker = () => mine[mine.length - 1];
  const makes = () => mine.flatMap((w) => w.got.filter((m) => m.type === "make"));
  return { doc, win, $, calls, lastWorker, makes, workers: () => mine.length };
}

/** The "Start again" button of the page's message line, when it has one. */
function startAgain(p: ReturnType<typeof page>): { click(): void; textContent: string } | undefined {
  const kids = (p.$("ce-message") as unknown as { children: unknown[] }).children;
  const b = kids.filter((k): k is { click(): void; textContent: string } => typeof k === "object" && k !== null && (k as { tagName?: string }).tagName === "BUTTON").pop();
  return b?.textContent === TEXT.again ? b : undefined;
}

describe("the clip editor's script against a stand-in page", () => {
  it("opens the clip: the editor shows, Replace and Save are on", async () => {
    const p = page();
    await settle();
    expect(p.$("ce").hidden).toBe(false);
    expect([p.$("ce-replace").disabled, p.$("ce-save-new").disabled, p.$("ce-name").textContent]).toEqual([false, false, "Clip"]);
  });

  it("Cancel pressed twice and Escape after it end the run once; a fresh worker opens the clip and the page is usable again", async () => {
    const p = page();
    await settle();
    p.$("ce-replace").focus();
    p.$("ce-replace").click();
    await settle();
    const running = p.lastWorker();
    expect(running.got.some((m) => m.type === "make")).toBe(true);
    expect(p.$("ce-dialog").hidden).toBe(false);
    p.$("ce-cancel").click();
    p.$("ce-cancel").click();
    p.doc.dispatch("keydown", { key: "Escape", target: p.$("ce-dialog") });
    // The ended worker answers late: nothing changes.
    running.say({ type: "made", mp4: new ArrayBuffer(10), preview: new ArrayBuffer(10), width: 2, height: 2, durationMs: 1 });
    await settle(40);
    expect(running.ended).toBe(true);
    expect(FakeWorker.all.length).toBe(2);
    expect(p.lastWorker().got.map((m) => m.type)).toEqual(["probe", "open"]);
    expect([p.$("ce-dialog").hidden, p.$("ce-message").textContent, p.$("ce-replace").disabled]).toEqual([true, TEXT.cancelled, false]);
    // Focus goes back to the button that opened the dialog.
    expect(p.doc.activeElement).toBe(p.$("ce-replace"));
    expect(p.calls.api.filter((c) => c.startsWith("POST"))).toEqual([]);
    // And it can run again.
    p.$("ce-replace").click();
    await settle();
    expect(p.lastWorker().got.some((m) => m.type === "make")).toBe(true);
  });

  it("Cancel pressed in the same moment as Replace, before the worker was asked, is a Cancel too", async () => {
    const p = page();
    await settle();
    p.$("ce-replace").click();
    p.$("ce-cancel").click();
    await settle(40);
    expect([p.$("ce-dialog").hidden, p.$("ce-message").textContent, p.$("ce-replace").disabled]).toEqual([true, TEXT.cancelled, false]);
    expect(p.makes()).toEqual([]);
  });

  it("a worker that does not open the clip says the browser stopped, with a Start again that opens it in a fresh worker, every time", async () => {
    // Two hanging workers: the first open, then the first Start again.
    const p = page({ hangs: (n) => n < 2 });
    await pastWait();
    expect([p.$("ce").hidden, p.$("ce-message").textContent, p.$("ce-replace").disabled]).toEqual([false, MAKE_FAILED.codec, true]);
    startAgain(p)!.click();
    await pastWait();
    // The fresh worker did not answer either: the line is said again, and it still works.
    expect([p.workers(), p.$("ce-message").textContent, p.$("ce-replace").disabled]).toEqual([2, MAKE_FAILED.codec, true]);
    startAgain(p)!.click();
    await pastWait();
    expect([p.workers(), p.$("ce-message").textContent, p.$("ce-replace").disabled]).toEqual([3, "", false]);
    expect(p.lastWorker().got.map((m) => m.type)).toEqual(["probe", "open"]);
  });

  it("a worker that stops while making and whose fresh worker does not open the clip says so, and Start again opens it before anything is made", async () => {
    // The worker made after the first hangs on its open.
    const p = page({ hangs: (n) => n === 1 });
    await settle();
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say({ type: "failed", reason: "codec" });
    await pastWait();
    expect([p.workers(), p.$("ce-message").textContent, p.$("ce-replace").disabled]).toEqual([2, MAKE_FAILED.codec, true]);
    const made = p.makes().length;
    startAgain(p)!.click();
    await pastWait();
    // Start again opened the clip in a fresh worker; it made nothing.
    expect([p.workers(), p.makes().length, p.$("ce-message").textContent, p.$("ce-replace").disabled]).toEqual([3, made, "", false]);
    expect(p.lastWorker().got.map((m) => m.type)).toEqual(["probe", "open"]);
  });

  it("a replace whose read-back the worker does not open says the clip is replaced but not loaded again, and locks the page: no save or edit from the old clip", async () => {
    const p = page({
      hangs: () => false,
      api: (method, path) => {
        if (method === "POST" && path.endsWith("/replace")) return { status: 201, data: { id: `med_${"f".repeat(24)}` }, retryAfter: null };
        if (method === "PUT") return { status: 204, data: null, retryAfter: null };
        if (method === "POST" && path.endsWith("/commit")) return { status: 200, data: { id: ID, last_replace: `med_${"f".repeat(24)}` }, retryAfter: null };
        return null;
      },
    });
    await settle();
    p.$("ce-replace").click();
    await settle();
    // The worker opens nothing more: the read-back's open gets no answer.
    p.lastWorker().silent = 1;
    p.lastWorker().say({ type: "made", mp4: new ArrayBuffer(100), preview: new ArrayBuffer(10), width: 640, height: 360, durationMs: 1000 });
    await pastWait();
    expect(p.calls.api.filter((c) => c.endsWith("/commit")).length).toBe(1);
    expect([p.$("ce-message").textContent, p.$("ce-replace").disabled, p.$("ce-save-new").disabled]).toEqual([TEXT.replacedNotLoaded, true, true]);
    // The stopped line ("Nothing was changed.") is never set on the way: only the truthful line.
    expect((p.$("ce-message") as unknown as { said: string[] }).said).not.toContain(MAKE_FAILED.codec);
    // No Start again (something was replaced), and a forced press makes nothing.
    expect(startAgain(p)).toBeUndefined();
    const makes = p.makes().length;
    p.$("ce-replace").disabled = false;
    p.$("ce-replace").click();
    await pastWait();
    expect(p.makes().length).toBe(makes);
    expect(p.calls.api.filter((c) => c.endsWith("/replace")).length).toBe(1);
  });

  it("a worker that stops while making, whose fresh worker opens the clip, has a Start again that makes it again", async () => {
    const p = page();
    await settle();
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say({ type: "failed", reason: "codec" });
    await settle(40);
    expect([p.workers(), p.$("ce-message").textContent]).toEqual([2, MAKE_FAILED.codec]);
    startAgain(p)!.click();
    await settle();
    expect(p.lastWorker().got.map((m) => m.type)).toEqual(["probe", "open", "make"]);
  });

  it("Undo and Redo set the Speed and Scale lists and the preview's speed", async () => {
    const p = page();
    await settle();
    p.$("ce-speed").value = "2";
    p.$("ce-speed").dispatch("change", { target: p.$("ce-speed") });
    p.$("ce-scale").value = "0.5";
    p.$("ce-scale").dispatch("change", { target: p.$("ce-scale") });
    expect([p.$("ce-speed").value, p.$("ce-scale").value, p.$("ce-video").playbackRate]).toEqual(["2", "0.5", 2]);
    p.$("ce-undo").click();
    p.$("ce-undo").click();
    expect([p.$("ce-speed").value, p.$("ce-scale").value, p.$("ce-video").playbackRate]).toEqual(["1", "1", 1]);
    p.$("ce-redo").click();
    expect([p.$("ce-speed").value, p.$("ce-video").playbackRate]).toEqual(["2", 2]);
  });

  it("Save as a new clip from a clip that is not public aims under the restricted limit; from a public one under the site's", async () => {
    const r = page({ access: "people" });
    await settle();
    r.$("ce").dataset = { maxBytes: "90000000", restrictedMaxBytes: "70000000" };
    r.$("ce-save-new").click();
    await settle();
    expect(r.makes()[0].maxBytes).toBe(70_000_000);
    const pub = page();
    await settle();
    pub.$("ce").dataset = { maxBytes: "90000000", restrictedMaxBytes: "70000000" };
    pub.$("ce-save-new").click();
    await settle();
    expect(pub.makes()[0].maxBytes).toBe(90_000_000);
  });

  it("a decoder that gave fewer frames than planned saves nothing and says so; the second try at a lower quality is said", async () => {
    const p = page();
    await settle();
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say({ type: "retrying" });
    await settle();
    expect(p.$("ce-dialog-hint").textContent).toBe(TEXT.retrying);
    p.lastWorker().say({ type: "failed", reason: "short" });
    await settle();
    expect(p.$("ce-message").textContent).toBe(MAKE_FAILED.short);
    expect(p.calls.api.filter((c) => c.startsWith("POST"))).toEqual([]);
  });

  it("a range answer whose Content-Range is missing or does not start where it was asked is a failure, never a short file", async () => {
    for (const headers of [{ etag: '"e"' }, { etag: '"e"', "content-range": "bytes 5-9/20" }, { etag: '"e"', "content-range": "nonsense" }] as Record<string, string>[]) {
      const p = page({ file: () => ({ status: 206, headers, bytes: 10 }) });
      await settle();
      expect([p.$("ce").hidden, p.$("ce-message").textContent], JSON.stringify(headers)).toEqual([true, "FAIL"]);
    }
  });

  it("a file swapped between two reads (another ETag) is read again from the start, with If-Range on every later round, and the page says so", async () => {
    let swaps = 1;
    const p = page({
      file: (round, headers): FileAnswer => {
        if (headers.range === "bytes=0-") return { status: 206, headers: { etag: swaps > 0 ? '"old"' : '"new"', "content-range": "bytes 0-9/20" }, bytes: 10 };
        if (headers["if-range"] === '"old"' && swaps-- > 0) return { status: 200, headers: { etag: '"new"' }, bytes: 20 };
        return { status: 206, headers: { etag: '"new"', "content-range": "bytes 10-19/20" }, bytes: 10 };
      },
    });
    await settle(40);
    expect(p.calls.fetch.filter((h) => h["if-range"] !== undefined).length).toBeGreaterThan(0);
    expect([p.$("ce").hidden, p.$("ce-message").textContent]).toEqual([false, TEXT.reloaded]);
  });

  it("signed out mid-upload goes to the dashboard's signed-out handling", async () => {
    const p = page({
      api: (method, path) => {
        if (method === "POST" && path.endsWith("/replace")) return { status: 201, data: { id: `med_${"b".repeat(24)}` }, retryAfter: null };
        if (method === "PUT") return { status: 401, data: { error: "unauthorized" }, retryAfter: null };
        return null;
      },
    });
    await settle();
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say({ type: "made", mp4: new ArrayBuffer(100), preview: new ArrayBuffer(10), width: 640, height: 360, durationMs: 1000 });
    await settle(40);
    expect(p.calls.signedOut).toBe(1);
    expect(p.calls.api.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  it("leaving the page mid-run gives up what the run created, with a request that outlives the page", async () => {
    let release: () => void = () => {};
    const p = page({
      api: (method, path) => {
        if (method === "POST" && path.endsWith("/replace")) return { status: 201, data: { id: `med_${"c".repeat(24)}` }, retryAfter: null };
        return null;
      },
    });
    await settle();
    p.$("ce-replace").click();
    await settle();
    void release;
    p.lastWorker().say({ type: "made", mp4: new ArrayBuffer(100), preview: new ArrayBuffer(10), width: 640, height: 360, durationMs: 1000 });
    await settle(2);
    // Into the back/forward cache (persisted): the page may come back with its run, so nothing is given up.
    p.win.dispatch("pagehide", { persisted: true });
    await settle(10);
    expect(p.calls.api.some((c) => c.startsWith("DELETE"))).toBe(false);
    p.win.dispatch("pagehide", { persisted: false });
    await settle(40);
    expect(p.calls.api).toContain(`DELETE /api/v1/media/med_${"c".repeat(24)}`);
  });

  it("leaving the page while Finishing never deletes: the clip may already be saved", async () => {
    const id = `med_${"d".repeat(24)}`;
    const p = page({
      api: (method, path) => {
        if (method === "POST" && path === "/api/v1/media") return { status: 201, data: { id }, retryAfter: null };
        if (method === "PUT") return { status: 204, data: null, retryAfter: null };
        // The commit's answer has not come back yet.
        if (method === "POST" && path.endsWith("/commit")) return new Promise<Answer>(() => {});
        return null;
      },
    });
    await settle();
    p.$("ce-save-new").click();
    await settle();
    p.lastWorker().say({ type: "made", mp4: new ArrayBuffer(100), preview: new ArrayBuffer(10), width: 640, height: 360, durationMs: 1000 });
    await settle(40);
    expect(p.calls.api).toContain(`POST /api/v1/media/${id}/commit`);
    expect(p.$("ce-dialog-hint").textContent).toBe(TEXT.finishing);
    p.win.dispatch("pagehide", { persisted: false });
    await settle(20);
    expect(p.calls.api.some((c) => c.startsWith("DELETE"))).toBe(false);
  });

  it("a replace whose clip then cannot be read again keeps the version it was drawn from, and no next save can start from that old clip", async () => {
    const old = `med_${"0".repeat(23)}1`;
    const rid = `med_${"e".repeat(24)}`;
    let replaced = false;
    const p = page({
      item: () => ({ last_replace: replaced ? rid : old }),
      file: (): FileAnswer => (replaced ? { status: 500, headers: {}, bytes: 0 } : { status: 200, headers: { etag: '"e1"' }, bytes: 4_000_000 }),
      api: (method, path) => {
        if (method === "POST" && path.endsWith("/replace")) return { status: 201, data: { id: rid }, retryAfter: null };
        if (method === "PUT") return { status: 204, data: null, retryAfter: null };
        if (method === "POST" && path.endsWith("/commit")) {
          replaced = true;
          return { status: 200, data: { id: ID, last_replace: rid }, retryAfter: null };
        }
        return null;
      },
    });
    await settle();
    const made = { type: "made", mp4: new ArrayBuffer(100), preview: new ArrayBuffer(10), width: 640, height: 360, durationMs: 1000 };
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say(made);
    await settle(60);
    // The first save went from the version the page opened.
    const commits = () => p.calls.api.map((c, i) => [c, p.calls.bodies[i]] as const).filter(([c]) => c.endsWith("/commit")).map(([, b]) => b);
    expect(commits()).toEqual([{ if_last_replace: old }]);
    // Reading the new clip back failed (the file route answered 500): said so, never overwritten by "replaced"; the page still holds
    // the old clip, and the version it came from.
    expect(p.calls.fetch.length).toBeGreaterThan(1);
    expect(p.$("ce-message").textContent).toBe(TEXT.replacedNotLoaded);
    expect(TEXT.replacedNotLoaded).toBe("The clip is replaced, but it could not be loaded again. Reload the page to see it.");
    expect(p.$("ce-replace").disabled).toBe(true);
    p.$("ce-replace").disabled = false;
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say(made);
    await settle(60);
    // Pressed again (forced on): the page saves nothing from the old clip; the server would refuse it anyway (its version is old).
    expect(commits()).toEqual([{ if_last_replace: old }]);
  });

  it("no save starts while a replaced clip is read back: Replace is off, a forced press makes nothing, and the next save goes from the version read back", async () => {
    const old = `med_${"0".repeat(23)}1`;
    const rid = `med_${"e".repeat(24)}`;
    let replaced = false;
    let release: () => void = () => {};
    let holding = false;
    const p = page({
      item: () => ({ last_replace: replaced ? rid : old }),
      hold: () => (holding ? new Promise<void>((r) => (release = r)) : null),
      api: (method, path) => {
        if (method === "POST" && path.endsWith("/replace")) return { status: 201, data: { id: `med_${"f".repeat(24)}` }, retryAfter: null };
        if (method === "PUT") return { status: 204, data: null, retryAfter: null };
        if (method === "POST" && path.endsWith("/commit")) {
          replaced = true;
          holding = true;
          return { status: 200, data: { id: ID, last_replace: `med_${"f".repeat(24)}` }, retryAfter: null };
        }
        return null;
      },
    });
    await settle();
    const made = { type: "made", mp4: new ArrayBuffer(100), preview: new ArrayBuffer(10), width: 640, height: 360, durationMs: 1000 };
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say(made);
    await settle(60);
    // The commit landed and the clip is being read back (its file request is held open).
    expect(p.calls.api.filter((c) => c.endsWith("/commit")).length).toBe(1);
    expect(p.$("ce-replace").disabled).toBe(true);
    expect(p.$("ce-save-new").disabled).toBe(true);
    // Forced anyway (the button switched on by hand): nothing is made, nothing is sent.
    const makesBefore = p.makes().length;
    p.$("ce-replace").disabled = false;
    p.$("ce-replace").click();
    await settle(20);
    expect(p.makes().length).toBe(makesBefore);
    expect(p.calls.api.filter((c) => c.endsWith("/replace")).length).toBe(1);
    // The read-back ends: Replace is on again, and the next save goes from the version read back with its file.
    holding = false;
    release();
    await settle(60);
    expect(p.$("ce-replace").disabled).toBe(false);
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say(made);
    await settle(60);
    const commits = p.calls.api.map((c, i) => [c, p.calls.bodies[i]] as const).filter(([c]) => c.endsWith("/commit")).map(([, b]) => b);
    expect(commits).toEqual([{ if_last_replace: old }, { if_last_replace: rid }]);
  });

  it("a made clip of another source than the run's is dropped: nothing is sent, and the page says the clip changed", async () => {
    const p = page({ api: (method) => (method === "POST" ? { status: 201, data: { id: `med_${"f".repeat(24)}` }, retryAfter: null } : null) });
    await settle();
    p.$("ce-replace").click();
    await settle();
    expect(p.makes().length).toBe(1);
    // The worker answers with a clip of an earlier open than the one this run started from.
    p.lastWorker().say({ type: "made", mp4: new ArrayBuffer(100), preview: new ArrayBuffer(10), width: 640, height: 360, durationMs: 1000, source: -1 });
    await settle(40);
    expect(p.calls.api.some((c) => c.startsWith("POST") || c.startsWith("PUT"))).toBe(false);
    expect(p.$("ce-message").textContent).toBe(SEND_FAILED.changed);
    expect(p.$("ce-replace").disabled).toBe(false);
  });

  const made = { type: "made", mp4: new ArrayBuffer(100), preview: new ArrayBuffer(10), width: 640, height: 360, durationMs: 1000 };
  const creates = (p: ReturnType<typeof page>) => p.calls.api.map((c, i) => [c, p.calls.bodies[i]] as const).filter(([c]) => c === "POST /api/v1/media").map(([, b]) => b);

  it("a replace that cannot be read back leaves nothing to save or edit from the old clip: no new clip, no replace, the page says why", async () => {
    const rid = `med_${"e".repeat(24)}`;
    let replaced = false;
    const p = page({
      item: () => ({ last_replace: replaced ? rid : null }),
      file: (): FileAnswer => (replaced ? { status: 500, headers: {}, bytes: 0 } : { status: 200, headers: { etag: '"e1"' }, bytes: 4_000_000 }),
      api: (method, path) => {
        if (method === "POST" && path.endsWith("/replace")) return { status: 201, data: { id: rid }, retryAfter: null };
        if (method === "PUT") return { status: 204, data: null, retryAfter: null };
        if (method === "POST" && path.endsWith("/commit")) {
          replaced = true;
          return { status: 200, data: { id: ID, last_replace: rid }, retryAfter: null };
        }
        return null;
      },
    });
    await settle();
    p.$("ce-replace").click();
    await settle();
    p.lastWorker().say(made);
    await settle(60);
    expect(p.$("ce-message").textContent).toBe(TEXT.replacedNotLoaded);
    for (const b of ["ce-replace", "ce-save-new", "ce-start", "ce-end", "ce-cut", "ce-speed", "ce-scale"]) expect(p.$(b).disabled, b).toBe(true);
    // Forced anyway: nothing is made, nothing is created, no second replace.
    const makes = p.makes().length;
    for (const b of ["ce-save-new", "ce-replace"]) {
      p.$(b).disabled = false;
      p.$(b).click();
    }
    await settle(40);
    expect([p.makes().length, creates(p).length, p.calls.api.filter((c) => c.endsWith("/replace")).length]).toEqual([makes, 0, 1]);
  });

  it("Save as a new clip from a clip replaced elsewhere since it was opened sends nothing; narrowed elsewhere, it makes a copy for its owner alone", async () => {
    let reads = 0;
    const elsewhere = page({ item: () => (reads++ === 0 ? { last_replace: null } : { last_replace: `med_${"9".repeat(24)}` }), api: () => null });
    await settle();
    elsewhere.$("ce-save-new").click();
    await settle();
    elsewhere.lastWorker().say(made);
    await settle(40);
    expect(creates(elsewhere)).toEqual([]);
    expect(elsewhere.$("ce-message").textContent).toBe(SEND_FAILED.changed);
    expect(elsewhere.$("ce-save-new").disabled).toBe(false);
    // Opened public, restricted since in another tab: the new clip is the owner's alone, with the title as it is now.
    let looks = 0;
    const narrowed = page({
      item: () => (looks++ === 0 ? { last_replace: null } : { last_replace: null, access: "people", title: "Renamed" }),
      api: (method, path) => {
        if (method === "POST" && path === "/api/v1/media") return { status: 201, data: { id: `med_${"c".repeat(24)}` }, retryAfter: null };
        if (method === "PUT") return { status: 204, data: null, retryAfter: null };
        if (method === "POST" && path.endsWith("/commit")) return { status: 200, data: { id: `med_${"c".repeat(24)}` }, retryAfter: null };
        return null;
      },
    });
    await settle();
    narrowed.$("ce-save-new").click();
    await settle();
    narrowed.lastWorker().say(made);
    await settle(60);
    expect(creates(narrowed)).toEqual([expect.objectContaining({ kind: "clip", title: "Renamed", access: "me", viewers: [] })]);
    expect(narrowed.$("ce-message").textContent).toBe(TEXT.saved);
  });

  it("Cancel while the clip is read again before Save as a new clip: nothing is created, the page says cancelled, and a later save works", async () => {
    let reads = 0;
    let release: () => void = () => {};
    const created = `med_${"c".repeat(24)}`;
    const p = page({
      api: (method, path) => {
        if (method === "GET" && path === `/api/v1/media/${ID}` && reads++ === 1) {
          // The re-read of the first run is held until the test lets it go.
          return new Promise<Answer>((r) => (release = () => r({ status: 200, data: { id: ID, kind: "clip", content_type: "video/mp4", title: "Clip", access: "public", last_replace: null }, retryAfter: null })));
        }
        if (method === "POST" && path === "/api/v1/media") return { status: 201, data: { id: created }, retryAfter: null };
        if (method === "PUT") return { status: 204, data: null, retryAfter: null };
        if (method === "POST" && path.endsWith("/commit")) return { status: 200, data: { id: created }, retryAfter: null };
        return null;
      },
    });
    await settle();
    p.$("ce-save-new").click();
    await settle();
    p.lastWorker().say(made);
    await settle(20);
    // The re-read is under way: Cancel, then it answers.
    p.$("ce-cancel").click();
    p.doc.dispatch("keydown", { key: "Escape", target: p.$("ce") });
    release();
    await settle(40);
    expect(creates(p)).toEqual([]);
    expect(p.$("ce-message").textContent).toBe(TEXT.cancelled);
    expect(p.lastWorker().ended).toBe(false);
    // The worker is still there: the next save makes and sends the new clip.
    p.$("ce-save-new").click();
    await settle();
    p.lastWorker().say(made);
    await settle(60);
    expect(creates(p).length).toBe(1);
    expect(p.$("ce-message").textContent).toBe(TEXT.saved);
  });

  it("a re-read that fails sends nothing and leaves the page usable: no answer, signed out, gone, or the terms waiting", async () => {
    const cases: [string, () => Answer | Promise<Answer>, (p: ReturnType<typeof page>) => void][] = [
      ["no answer", () => Promise.reject(new TypeError("network")), (p) => expect(p.$("ce-message").textContent).toBe(SEND_FAILED.failed)],
      ["signed out", () => ({ status: 401, data: { error: "unauthorized" }, retryAfter: null }), (p) => expect(p.calls.signedOut).toBe(1)],
      ["gone", () => ({ status: 404, data: { error: "not_found" }, retryAfter: null }), (p) => expect(p.$("ce-message").textContent).toBe(SEND_FAILED.gone)],
      ["terms", () => ({ status: 403, data: { error: "terms_required" }, retryAfter: null }), (p) => expect(p.$("ce-message").textContent).toBe(SEND_FAILED.terms)],
    ];
    for (const [what, answer, check] of cases) {
      let reads = 0;
      const p = page({ api: (method, path) => (method === "GET" && path === `/api/v1/media/${ID}` && reads++ >= 1 ? answer() : null) });
      await settle();
      p.$("ce-save-new").click();
      await settle();
      p.lastWorker().say(made);
      await settle(40);
      expect(creates(p), what).toEqual([]);
      check(p);
      expect([p.$("ce-dialog").hidden, p.$("ce-save-new").disabled], what).toEqual([true, false]);
    }
  });

  it("Save as a new clip reads the clip once more right before the commit: changed meanwhile, no commit, and what was sent is given up", async () => {
    let reads = 0;
    const created = `med_${"c".repeat(24)}`;
    const p = page({
      item: () => (reads++ >= 2 ? { last_replace: `med_${"9".repeat(24)}` } : { last_replace: null }),
      api: (method, path) => {
        if (method === "POST" && path === "/api/v1/media") return { status: 201, data: { id: created }, retryAfter: null };
        if (method === "PUT") return { status: 204, data: null, retryAfter: null };
        if (method === "DELETE") return { status: 204, data: null, retryAfter: null };
        return null;
      },
    });
    await settle();
    p.$("ce-save-new").click();
    await settle();
    p.lastWorker().say(made);
    await settle(60);
    expect(p.calls.api.some((c) => c.endsWith("/commit"))).toBe(false);
    expect(p.calls.api).toContain(`DELETE /api/v1/media/${created}`);
    expect(p.$("ce-message").textContent).toBe(SEND_FAILED.changed);
  });

  it("Cancel while the clip is read once more right before the commit: no commit, the new clip given up, the page says cancelled", async () => {
    let reads = 0;
    let release: () => void = () => {};
    const created = `med_${"c".repeat(24)}`;
    const p = page({
      api: (method, path) => {
        if (method === "GET" && path === `/api/v1/media/${ID}` && reads++ === 2) {
          return new Promise<Answer>((r) => (release = () => r({ status: 200, data: { id: ID, kind: "clip", content_type: "video/mp4", title: "Clip", access: "public", last_replace: null }, retryAfter: null })));
        }
        if (method === "POST" && path === "/api/v1/media") return { status: 201, data: { id: created }, retryAfter: null };
        if (method === "PUT" || method === "DELETE") return { status: 204, data: null, retryAfter: null };
        return null;
      },
    });
    await settle();
    p.$("ce-save-new").click();
    await settle();
    p.lastWorker().say(made);
    await settle(40);
    // Every part is sent and the check before the commit is under way: Cancel, then it answers.
    expect(p.$("ce-cancel").disabled).toBe(false);
    p.$("ce-cancel").click();
    release();
    await settle(60);
    expect(p.calls.api.some((c) => c.endsWith("/commit"))).toBe(false);
    expect(p.calls.api).toContain(`DELETE /api/v1/media/${created}`);
    expect(p.$("ce-message").textContent).toBe(TEXT.cancelled);
  });
});
