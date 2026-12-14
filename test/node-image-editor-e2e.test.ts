// The image editor end to end in a real headless browser (card I1), never in the normal suite: it runs
// only with IMAGE_E2E set to edge, chrome or firefox, and needs that browser installed
// (scripts/headless.ts: --headless and a throwaway profile in the OS temp folder, never a window):
//
//   IMAGE_E2E=edge npx vitest run -c vitest.node.config.ts test/node-image-editor-e2e.test.ts
//
// A scratch Node site on http://localhost:<free port> (this target's own app, database and files in
// the OS temp folder), one account with a session, an 800 x 500 PNG shared as the Windows app shares
// one, with a "secret" stripe pattern in one corner; then the page at /images/<id>/edit: each of the
// six tools drawn with pointer events and keys on the page (inside the headless browser only), a
// selection moved and resized, a style changed, Undo and Redo, the secret obfuscated, and Save,
// "Replace this image". Then the item: its last replace is the page's, the signed-in file route and
// the public link answer the new picture (decoded here: the annotations are in it, and no pixel of the
// stripes is left in the hidden part), and no address answers the old bytes. With chrome or edge it
// also measures the layout at four widths and keeps a screenshot of each. Everything it writes is
// under the OS temp folder, dp-i1-lab/e2e.
//
// The save dialog (card I3): its Format row starting at the image's type, Tab kept inside it in the
// row's order, Cancel and Escape changing nothing, Download image saving a file (Chrome and Edge,
// into a folder of its own in the OS temp folder, each file deleted by its exact name) whose pixels
// are the screen's, hidden part destroyed, while the server sees no request at all and the page still
// has its unsaved changes; a download while the page is stale on the site; a JPEG at a chosen quality
// replacing the image at the same link; and the four buttons on one row at 1440 and 1024 pixels.
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { deflateSync, inflateSync } from "node:zlib";
import { serve } from "@hono/node-server";
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { createApp } from "../src/app.ts";
import { SESSION_COOKIE, createSignInCode, redeemSignInCode } from "../src/sessions.ts";
import { launch, type BrowserName } from "../scripts/headless.ts";
import { send } from "./bundle.ts";
import { Mask4, blank, glyphs, noise, rect, type Pic } from "./touch-pictures.ts";
import { TOUCH_NOTE, noteOf } from "../src/image/note.ts";
import { eraseWithStats } from "../src/touch/erase.ts";
import { REPLACE_TEXT_OFFERED } from "../src/draw/features.ts";

const BROWSER = process.env.IMAGE_E2E as BrowserName | undefined;
const LAB = join(process.env.DP_TEST_REAL_TMPDIR ?? tmpdir(), "dp-i1-lab");
const OUT = join(LAB, "e2e");
const W = 800;
const H = 500;
/** The secret: one-pixel black and white columns in this box, which no hiding may leave readable. */
const SECRET = { x: 560, y: 340, w: 200, h: 120 };

/** Helpers run inside the page: picture points through the canvas's own box (its size changes with a crop), handles by their place on screen. */
const PAGE_TOOLS = `(() => {
  const c = document.getElementById("ie-pic");
  const at = (x, y) => { const r = c.getBoundingClientRect(); return { clientX: r.left + x * r.width / c.width, clientY: r.top + y * r.height / c.height }; };
  const fireC = (type, p) => c.dispatchEvent(new PointerEvent(type, { ...p, button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 7, pointerType: "mouse", isPrimary: true, bubbles: true, cancelable: true }));
  const dragC = (a, b) => { fireC("pointerdown", a); for (let i = 1; i <= 8; i++) fireC("pointermove", { clientX: a.clientX + (b.clientX - a.clientX) * i / 8, clientY: a.clientY + (b.clientY - a.clientY) * i / 8 }); fireC("pointerup", b); };
  window.__drag = (x1, y1, x2, y2) => dragC(at(x1, y1), at(x2, y2));
  window.__click = (x, y) => { fireC("pointerdown", at(x, y)); fireC("pointerup", at(x, y)); };
  window.__key = (key, opts = {}) => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
  window.__handles = () => [...document.getElementById("ie-chrome").querySelectorAll("rect")].map((r) => r.getBoundingClientRect()).filter((b) => b.width > 0 && b.width < 20).map((b) => ({ clientX: b.left + b.width / 2, clientY: b.top + b.height / 2 }));
  window.__dragHandle = (dx, dy) => { const h = window.__handles().pop(); dragC(h, { clientX: h.clientX + dx, clientY: h.clientY + dy }); };
  window.__url = () => c.toDataURL();
  window.__chrome = () => document.getElementById("ie-chrome").querySelectorAll("rect").length;
  window.__dbl = (x, y) => c.dispatchEvent(new MouseEvent("dblclick", { ...at(x, y), button: 0, bubbles: true, cancelable: true }));
  window.__shaky = (x, y) => { fireC("pointerdown", at(x, y)); fireC("pointermove", at(x + 1, y + 0.5)); fireC("pointerup", at(x + 1, y + 0.5)); };
  window.__msg = () => document.getElementById("ie-msg").textContent;
  window.__state = () => ({ undo: !document.getElementById("ie-undo").disabled, pressed: [...document.querySelectorAll("#ie-rail [aria-pressed=true]")].map((b) => b.dataset.tool), handles: window.__handles().length, size: document.getElementById("ie-size").textContent, w: c.width, h: c.height });
  window.__hex = (cls, hex) => { document.querySelector(".ie-toolbar " + cls).click(); const h = document.getElementById("ie-hex"); h.focus(); h.value = hex; h.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); h.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })); };
  window.__type = (s) => { const t = document.getElementById("ie-text-in"); t.value = s; t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); };
  return true;
})()`;

/**
 * Clears the remembered tool styles (src/image/remember.ts) of the page now open, before the next load, so a
 * block starts from the tools' own styles whatever an earlier block left; nothing on a page of no origin yet.
 */
const CLEAR_STYLES = `(() => { try { localStorage.removeItem("image-editor:styles:v1"); } catch {} return true; })()`;

const sha = (b: Uint8Array) => createHash("sha256").update(b).digest("hex");
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function crc32(b: Buffer): number {
  let c = ~0;
  for (const x of b) {
    c ^= x;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, "latin1"), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

/** The test picture as a real PNG (8-bit RGB): a soft gradient, a grey panel, and the secret's stripes. */
function sourcePng(): Uint8Array {
  const raw = Buffer.alloc((W * 3 + 1) * H);
  for (let y = 0; y < H; y++) {
    raw[y * (W * 3 + 1)] = 0;
    for (let x = 0; x < W; x++) {
      const i = y * (W * 3 + 1) + 1 + x * 3;
      let rgb = [60 + Math.round((x / W) * 120), 90 + Math.round((y / H) * 80), 160];
      if (x >= 40 && x < 520 && y >= 40 && y < 300) rgb = [235, 238, 243];
      if (x >= SECRET.x && x < SECRET.x + SECRET.w && y >= SECRET.y && y < SECRET.y + SECRET.h) rgb = x % 2 === 0 ? [0, 0, 0] : [255, 255, 255];
      raw.set(rgb, i);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(W, 0);
  ihdr.writeUInt32BE(H, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

/** A PNG with transparency (8-bit RGBA): its left half fully transparent, its right half opaque blue. */
function alphaPng(w: number, h: number): Uint8Array {
  const raw = Buffer.alloc((w * 4 + 1) * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) raw.set(x < w / 2 ? [0, 0, 0, 0] : [20, 60, 200, 255], y * (w * 4 + 1) + 1 + x * 4);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8;
  ihdr[9] = 6;
  return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
}

/** A JPEG's own width and height, from its start-of-frame segment. */
function jpegSize(b: Uint8Array): { width: number; height: number } {
  let at = 2;
  while (at + 9 < b.length) {
    if (b[at] !== 0xff) throw new Error("not a JPEG segment");
    const marker = b[at + 1];
    const len = (b[at + 2] << 8) | b[at + 3];
    if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) return { height: (b[at + 5] << 8) | b[at + 6], width: (b[at + 7] << 8) | b[at + 8] };
    at += 2 + len;
  }
  throw new Error("no start of frame");
}

/** A PNG's pixels as RGBA (8-bit RGB or RGBA, no interlace: what a browser's canvas writes). */
function decodePng(file: Uint8Array): { width: number; height: number; rgba: Uint8Array } {
  const b = Buffer.from(file);
  let at = 8;
  let width = 0;
  let height = 0;
  let colour = 0;
  const idat: Buffer[] = [];
  while (at < b.length) {
    const len = b.readUInt32BE(at);
    const type = b.toString("latin1", at + 4, at + 8);
    const data = b.subarray(at + 8, at + 8 + len);
    if (type === "IHDR") {
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0) throw new Error("not an 8-bit, non-interlaced PNG");
      colour = data[9];
    } else if (type === "IDAT") idat.push(data);
    at += 12 + len;
  }
  const bpp = colour === 6 ? 4 : colour === 2 ? 3 : 0;
  if (bpp === 0) throw new Error(`colour type ${colour}`);
  const raw = inflateSync(Buffer.concat(idat));
  const stride = width * bpp;
  const out = new Uint8Array(width * height * 4);
  let prev = new Uint8Array(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = new Uint8Array(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let i = 0; i < stride; i++) {
      const a = i >= bpp ? line[i - bpp] : 0;
      const up = prev[i];
      const c = i >= bpp ? prev[i - bpp] : 0;
      const p = a + up - c;
      const pa = Math.abs(p - a);
      const pb = Math.abs(p - up);
      const pc = Math.abs(p - c);
      const paeth = pa <= pb && pa <= pc ? a : pb <= pc ? up : c;
      line[i] = (line[i] + [0, a, up, (a + up) >> 1, paeth][f]) & 255;
    }
    for (let x = 0; x < width; x++) {
      out.set([line[x * bpp], line[x * bpp + 1], line[x * bpp + 2], bpp === 4 ? line[x * bpp + 3] : 255], (y * width + x) * 4);
    }
    prev = line;
  }
  return { width, height, rgba: out };
}

describe.skipIf(BROWSER === undefined)(`the image editor in headless ${BROWSER ?? "(none)"}`, () => {
  it("draws with each of the six tools, undoes, obfuscates and replaces the image: the link answers the new picture and no address the old one", async () => {
    mkdirSync(OUT, { recursive: true });
    const report: Record<string, unknown> = { browser: BROWSER };
    const { deps } = await makeDeps();
    /** Every request the server received, in order: a download must add none. */
    const requests: string[] = [];
    const server = serve({
      fetch: (req) => {
        requests.push(`${req.method} ${new URL(req.url).pathname}`);
        return app.fetch(req);
      },
      hostname: "127.0.0.1",
      port: 0,
    });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as AddressInfo).port;
    const site = `http://localhost:${port}`;
    deps.config = { ...deps.config, siteHost: `localhost:${port}` };
    const app = createApp(deps);
    const page = await launch(BROWSER!);
    /** The folder downloads go to (Chrome and Edge), and the files the test saw there, each deleted by its exact name. */
    const downloads = page.allowDownloads !== undefined ? mkdtempSync(join(process.env.DP_TEST_REAL_TMPDIR ?? tmpdir(), "dp-i3-dl-")) : null;
    const downloaded: string[] = [];
    if (downloads !== null) await page.allowDownloads!(downloads);
    /** Waits for the download of exactly `name` to finish, and answers its bytes. */
    const fileNamed = async (name: string): Promise<Uint8Array> => {
      const full = join(downloads!, name);
      for (let i = 0; i < 200; i++) {
        if (existsSync(full) && !readdirSync(downloads!).some((f) => f.endsWith(".crdownload") || f.endsWith(".tmp"))) break;
        await wait(100);
      }
      expect(readdirSync(downloads!), "the download's file").toContain(name);
      downloaded.push(name);
      return new Uint8Array(readFileSync(full));
    };
    try {
      await seedAccount(deps, { admin: true });
      const a = await seedAccount(deps);
      const made = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edge", null);
      const cookie = `${SESSION_COOKIE}=${made!.secret}`;
      const file = sourcePng();
      writeFileSync(join(OUT, "source.png"), file);
      const created = await send(deps, "POST", "/api/v1/media", { token: a.token, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: file.length, width: W, height: H, title: "Customers <table> & notes" }), headers: { "content-type": "application/json" } });
      expect(created.status, created.text).toBe(201);
      const id = created.json.id as string;
      expect((await send(deps, "PUT", `/api/v1/media/${id}/parts/0`, { token: a.token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
      const committed = await send(deps, "POST", `/api/v1/media/${id}/commit`, { token: a.token });
      const link = committed.json.link_id as string;
      expect(sha((await send(deps, "GET", `/i/${link}.png`)).bytes)).toBe(sha(file));

      await page.setCookie(SESSION_COOKIE, made!.secret, site);
      if (page.setViewport !== undefined) await page.setViewport(1440, 900);
      await page.navigate(`${site}/images/${id}/edit`);
      const ready = () => page.evaluate<boolean>(`!document.getElementById("ie").hidden && !document.getElementById("ie-save").disabled`);
      for (let i = 0; i < 200 && !(await ready()); i++) await wait(100);
      expect(await ready()).toBe(true);
      report.opened = await page.evaluate(`({ name: document.getElementById("ie-name").textContent, size: document.getElementById("ie-size").textContent, msg: document.getElementById("ie-msg").textContent, font: document.fonts.check("20px Annotation"), zoom: document.querySelector(".ie-zoom").selectedOptions[0].textContent })`);
      expect(report.opened).toMatchObject({ name: "Customers <table> & notes", size: "800 × 500", msg: "Saved", font: true });

      // Helpers inside the page: picture points to client points through the canvas's own box, then pointer events and keys.
      const HELPERS = `(() => {
        const c = document.getElementById("ie-pic");
        const at = (x, y) => { const r = c.getBoundingClientRect(); return { clientX: r.left + x * r.width / ${W}, clientY: r.top + y * r.height / ${H} }; };
        const fire = (type, x, y) => c.dispatchEvent(new PointerEvent(type, { ...at(x, y), button: 0, buttons: type === "pointerup" ? 0 : 1, pointerId: 7, pointerType: "mouse", isPrimary: true, bubbles: true, cancelable: true }));
        window.__drag = (x1, y1, x2, y2) => { fire("pointerdown", x1, y1); for (let i = 1; i <= 8; i++) fire("pointermove", x1 + (x2 - x1) * i / 8, y1 + (y2 - y1) * i / 8); fire("pointerup", x2, y2); };
        window.__click = (x, y) => { fire("pointerdown", x, y); fire("pointerup", x, y); };
        window.__key = (key, opts = {}) => (document.activeElement || document.body).dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...opts }));
        window.__px = (x, y) => Array.from(c.getContext("2d").getImageData(x, y, 1, 1).data);
        window.__state = () => ({ msg: document.getElementById("ie-msg").textContent, undo: !document.getElementById("ie-undo").disabled, redo: !document.getElementById("ie-redo").disabled, pressed: [...document.querySelectorAll("#ie-rail [aria-pressed=true]")].map((b) => b.dataset.tool), handles: document.getElementById("ie-chrome").querySelectorAll("rect").length });
        return true;
      })()`;
      await page.evaluate(HELPERS);
      const ev = <T,>(s: string) => page.evaluate<T>(s);
      const frame = () => ev(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);

      // Rectangle (R): a red outline, selected with its eight handles (each drawn twice: halo and edge) and its outline.
      await ev(`(__key("r"), __drag(80, 80, 300, 200), true)`);
      await frame();
      const afterRect = await ev<{ pressed: string[]; handles: number; msg: string; undo: boolean }>(`__state()`);
      expect(afterRect).toMatchObject({ pressed: ["rect"], handles: 2 + 16, msg: "Unsaved changes", undo: true });
      expect(await ev<number[]>(`__px(190, 80)`)).toEqual([229, 72, 77, 255]);
      // Arrow (A): its two end handles, and the outline every selected item shows.
      await ev(`(__key("a"), __drag(360, 260, 480, 150), true)`);
      await frame();
      expect((await ev<{ handles: number }>(`__state()`)).handles).toBe(2 + 4);
      // Text (T): click, type, Enter.
      await ev(`(__key("t"), __click(100, 230), true)`);
      for (let i = 0; i < 20 && !(await ev<boolean>(`!document.getElementById("ie-textpop").hidden`)); i++) await wait(50);
      await ev(`(() => { const t = document.getElementById("ie-text-in"); t.value = "Click Save"; t.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); return true; })()`);
      await frame();
      expect(await ev<boolean>(`document.getElementById("ie-textpop").hidden`)).toBe(true);
      // Step (N): two clicks, numbered 1 and 2, each a red circle.
      await ev(`(__key("n"), __click(620, 80), __click(700, 80), true)`);
      await frame();
      expect(await ev<number[]>(`__px(620, 80 + 12)`)).toEqual([229, 72, 77, 255]);
      // Select (V): the rectangle by its outline, moved by its body and resized by a corner handle.
      await ev(`(__key("v"), __drag(80, 140, 90, 150), true)`);
      await frame();
      await ev(`__drag(310, 210, 330, 230)`);
      await frame();
      report.afterEdits = await ev(`__state()`);
      // A style change on the selection: Shadow off, and the width up by the keyboard.
      await ev(`(document.querySelector(".ie-toolbar .ie-c-shadow").click(), true)`);
      await ev(`(() => { const d = document.querySelector(".ie-toolbar .ie-dv[data-prop=width]"); d.focus(); d.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowUp", bubbles: true, cancelable: true })); return d.value; })()`);
      report.width = await ev(`document.querySelector(".ie-toolbar .ie-dv[data-prop=width]").value`);
      expect(report.width).toBe("4.0 px");
      // The colour picker, with opacity: green at half opacity typed as its code, then Escape closes it.
      await ev(`(document.querySelector(".ie-toolbar .ie-c-stroke").click(), true)`);
      expect(await ev<boolean>(`!document.getElementById("ie-picker").hidden`)).toBe(true);
      await ev(`(() => { const h = document.getElementById("ie-hex"); h.focus(); h.value = "#00ff0080"; h.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })); return true; })()`);
      await frame();
      report.picker = await ev(`({ swatch: getComputedStyle(document.querySelector(".ie-toolbar .ie-c-stroke .ie-sw-c")).backgroundColor, alpha: document.getElementById("ie-alpha").value })`);
      expect(report.picker).toEqual({ swatch: "rgba(0, 255, 0, 0.5)", alpha: "50" });
      await ev(`(document.getElementById("ie-hex").dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })), true)`);
      expect(await ev<boolean>(`document.getElementById("ie-picker").hidden && document.activeElement === document.querySelector(".ie-toolbar .ie-c-stroke")`)).toBe(true);
      // The Properties panel opens and closes, its controls showing the selection's style.
      await ev(`(document.getElementById("ie-props").click(), true)`);
      report.panel = await ev(`({ open: !document.getElementById("ie-panel").hidden, width: document.querySelector("#ie-panel .ie-dv[data-prop=width]").value, size: document.getElementById("ie-panel-size").textContent })`);
      expect(report.panel).toEqual({ open: true, width: "4.0 px", size: "800 × 500" });
      await ev(`(document.querySelector("#ie-panel [data-act=closePanel]").click(), true)`);
      expect(await ev<boolean>(`document.getElementById("ie-panel").hidden`)).toBe(true);
      // Undo (Ctrl+Z) twice and Redo (Ctrl+Y) twice: the picture comes back the same.
      const before = await ev<string>(`document.getElementById("ie-pic").toDataURL()`);
      await ev(`(document.getElementById("ie-pic").focus(), __key("z", { ctrlKey: true }), __key("z", { ctrlKey: true }), true)`);
      await frame();
      const undone = await ev<string>(`document.getElementById("ie-pic").toDataURL()`);
      expect(undone).not.toBe(before);
      expect((await ev<{ redo: boolean }>(`__state()`)).redo).toBe(true);
      await ev(`(__key("y", { ctrlKey: true }), __key("y", { ctrlKey: true }), true)`);
      await frame();
      expect(await ev<string>(`document.getElementById("ie-pic").toDataURL()`)).toBe(before);
      // Obfuscate (B): drag over the secret; inside it, no column of the stripes is left.
      await ev(`(__key("b"), __drag(${SECRET.x - 4}, ${SECRET.y - 4}, ${SECRET.x + SECRET.w + 4}, ${SECRET.y + SECRET.h + 4}), true)`);
      await frame();
      const stripes = await ev<number>(`(() => { const d = document.getElementById("ie-pic").getContext("2d").getImageData(${SECRET.x}, ${SECRET.y + 30}, 40, 1).data; let n = 0; for (let x = 1; x < 40; x++) if (Math.abs(d[x * 4] - d[x * 4 - 4]) > 128) n++; return n; })()`);
      expect(stripes).toBe(0);
      expect(await ev<boolean>(`!document.querySelector(".ie-toolbar .ie-hide").hidden`)).toBe(true);
      // A second obfuscate dragged from inside the first is a new one, as on the desktop: the tool stays Obfuscate, the new area selected.
      await ev(`__drag(${SECRET.x + 20}, ${SECRET.y + 20}, ${SECRET.x + 120}, ${SECRET.y + 90})`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ pressed: ["obfuscate"], handles: 18 });
      // A filled rectangle, then an arrow dragged from inside it: a new arrow (its two end handles), the tool still Arrow.
      await ev(`(__key("r"), __drag(420, 330, 520, 420), document.querySelector(".ie-toolbar .ie-c-fill").click(), true)`);
      await ev(`(__key("a"), __drag(470, 380, 540, 470), true)`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ pressed: ["arrow"], handles: 2 + 4 });
      // A click (no drag) with a drawing tool on an item selects it and switches to Select; Step on an item still drops a step.
      await ev(`__click(440, 340)`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ pressed: ["select"], handles: 18 });
      await ev(`(__key("n"), __click(440, 350), true)`);
      await frame();
      expect(await ev<number[]>(`__px(440, 350 + 12)`)).toEqual([229, 72, 77, 255]);

      // Save: the dialog with the mockup's words and the caution (something is hidden), then "Replace this image".
      await ev(`(document.getElementById("ie-save").click(), true)`);
      report.dialog = await ev(`({ open: !document.getElementById("ie-dialog").hidden, title: document.getElementById("ie-dialog-title").textContent, caution: document.getElementById("ie-dialog-caution").hidden ? null : document.getElementById("ie-dialog-caution").textContent, focus: document.activeElement.textContent })`);
      expect(report.dialog).toEqual({ open: true, title: "Save this image?", caution: "What you hid cannot be brought back once saved.", focus: "Replace this image" });
      expect(await ev(`document.getElementById("ie-dialog-new").hidden ? null : document.getElementById("ie-dialog-new").textContent`)).toBe("Save as a new image leaves the original as it is, at its link.");
      expect(await ev(`document.getElementById("ie-dialog-download").hidden ? null : document.getElementById("ie-dialog-download").textContent`)).toBe("Download image saves a copy on this computer. The image on the site stays as it is.");
      // The Format row starts at the image's own type (a PNG): PNG chosen, the quality slider hidden.
      const formatRow = `({ png: document.querySelector("#ie-dialog input[value=png]").checked, jpg: document.querySelector("#ie-dialog input[value=jpg]").checked, quality: getComputedStyle(document.getElementById("ie-q")).display === "none" ? null : document.getElementById("ie-quality-out").textContent })`;
      expect(await ev(formatRow)).toEqual({ png: true, jpg: false, quality: null });
      // Tab stays inside the dialog in the row's order: from the primary button to the Format row, then the four buttons.
      const tabs = await ev<string[]>(`(() => { const out = []; for (let i = 0; i < 5; i++) { document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", bubbles: true, cancelable: true })); const a = document.activeElement; out.push(a.tagName === "INPUT" ? a.type + ":" + a.value : a.textContent); } document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Tab", shiftKey: true, bubbles: true, cancelable: true })); out.push(document.activeElement.textContent); return out; })()`);
      expect(tabs).toEqual(["radio:png", "Save as a new image", "Download image", "Cancel", "Replace this image", "Cancel"]);
      // Cancel first: the dialog closes, the focus goes back where it was (the picture), nothing is made, the edits stay as they were and still unsaved.
      const picBefore = await ev<string>(`document.getElementById("ie-pic").toDataURL()`);
      const mediaRows = async () => (await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media"))?.n;
      const rowsBefore = await mediaRows();
      await ev(`(document.querySelector("#ie-dialog [data-save=cancel]").click(), true)`);
      expect(await ev(`({ open: !document.getElementById("ie-dialog").hidden, msg: document.getElementById("ie-msg").textContent, focus: document.activeElement.id })`)).toEqual({ open: false, msg: "Unsaved changes", focus: "ie-pic" });
      // Escape does the same.
      await ev(`(document.getElementById("ie-save").click(), document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })), true)`);
      expect(await ev(`({ open: !document.getElementById("ie-dialog").hidden, msg: document.getElementById("ie-msg").textContent })`)).toEqual({ open: false, msg: "Unsaved changes" });
      expect(await ev<string>(`document.getElementById("ie-pic").toDataURL()`)).toBe(picBefore);
      expect(await mediaRows()).toBe(rowsBefore);
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE replaces IS NOT NULL"))?.n).toBe(0);
      // Download image (Chrome and Edge, which can be told where downloads go): a PNG named after the title, its pixels the
      // screen's (the hidden part destroyed in it), no request of any kind, the file's address let go, and still unsaved.
      if (downloads !== null) {
        // What the status line says while the file is encoded: the existing "Saving…".
        await ev(`(window.__during = [], window.__toBlob = HTMLCanvasElement.prototype.toBlob, HTMLCanvasElement.prototype.toBlob = function (...a) { window.__during.push(document.getElementById("ie-msg").textContent); return window.__toBlob.apply(this, a); }, true)`);
        await ev(`(window.__urls = [], window.__made = URL.createObjectURL, window.__let = URL.revokeObjectURL, URL.createObjectURL = (b) => { const u = window.__made(b); window.__urls.push("made " + b.type); return u; }, URL.revokeObjectURL = (u) => { window.__urls.push("let go"); return window.__let(u); }, true)`);
        const sentBefore = requests.length;
        await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=download]").click(), true)`);
        const got = await fileNamed("Customers table & notes.png");
        const shot = decodePng(got);
        const screen = decodePng(Buffer.from((await ev<string>(`document.getElementById("ie-pic").toDataURL("image/png")`)).split(",")[1], "base64"));
        expect([shot.width, shot.height]).toEqual([W, H]);
        expect(sha(shot.rgba), "the downloaded pixels are the screen's").toBe(sha(screen.rgba));
        let dlFlips = 0;
        for (let y = SECRET.y; y < SECRET.y + SECRET.h; y++) for (let x = SECRET.x + 1; x < SECRET.x + SECRET.w; x++) if (Math.abs(shot.rgba[(y * W + x) * 4] - shot.rgba[(y * W + x - 1) * 4]) > 128) dlFlips++;
        expect(dlFlips).toBe(0);
        for (let i = 0; i < 40 && (await ev<string[]>(`window.__urls`)).length < 2; i++) await wait(500);
        expect(await ev(`window.__urls`)).toEqual(["made image/png", "let go"]);
        expect(requests.slice(sentBefore), "a download sends nothing").toEqual([]);
        report.download = await ev(`({ msg: document.getElementById("ie-msg").textContent, toast: document.getElementById("ie-toast").textContent, save: !document.getElementById("ie-save").disabled, undo: !document.getElementById("ie-undo").disabled })`);
        expect(report.download).toEqual({ msg: "Unsaved changes", toast: "Downloaded a copy. The image on the site stays as it is.", save: true, undo: true });
        expect(await mediaRows()).toBe(rowsBefore);
        expect(sha((await send(deps, "GET", `/i/${link}.png`)).bytes)).toBe(sha(file));
        expect(await ev<string[]>(`window.__during`)).toEqual([expect.stringMatching(/^\d\d:\d\d:\d\d – Saving…$/)]);
        await ev(`(URL.createObjectURL = window.__made, URL.revokeObjectURL = window.__let, HTMLCanvasElement.prototype.toBlob = window.__toBlob, true)`);
      }
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let msg = "";
      for (let i = 0; i < 300; i++) {
        msg = await ev<string>(`document.getElementById("ie-msg").textContent`);
        if (/The image is replaced\.|Nothing was|not saved/.test(msg)) break;
        await wait(100);
      }
      report.message = msg;
      expect(msg).toMatch(/^\d\d:\d\d:\d\d – The image is replaced\.$/);
      // The page reloaded the image: no items, no history, saved.
      expect(await ev(`__state()`)).toMatchObject({ undo: false, redo: false, handles: 0 });

      // The item: the page's replace is its last; the file route and the public link answer the new picture, the same bytes.
      const item = (await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json;
      report.item = { content_type: item.content_type, bytes: item.bytes, width: item.width, height: item.height, last_replace: item.last_replace, link_id: item.link_id, title: item.title };
      expect([item.link_id, item.width, item.height, item.content_type, item.title]).toEqual([link, W, H, "image/png", "Customers <table> & notes"]);
      expect(item.last_replace).toMatch(/^med_[0-9a-f]{24}$/);
      const viaFile = await send(deps, "GET", `/api/v1/media/${id}/file`, { headers: { cookie } });
      const viaPublic = await send(deps, "GET", `/i/${link}.png`);
      expect([viaFile.status, viaPublic.status]).toEqual([200, 200]);
      expect(sha(viaFile.bytes)).toBe(sha(viaPublic.bytes));
      expect(sha(viaPublic.bytes)).not.toBe(sha(file));
      writeFileSync(join(OUT, `replaced-${BROWSER}.png`), viaPublic.bytes);
      const pic = decodePng(viaPublic.bytes);
      const px = (x: number, y: number) => [...pic.rgba.subarray((y * pic.width + x) * 4, (y * pic.width + x) * 4 + 4)];
      expect([pic.width, pic.height]).toEqual([W, H]);
      // The annotations are in the file: the step circle's red, and inside the hidden part not one pixel of a stripe's column survives.
      expect(px(620, 92)).toEqual([229, 72, 77, 255]);
      let flips = 0;
      let extremes = 0;
      for (let y = SECRET.y; y < SECRET.y + SECRET.h; y++) {
        for (let x = SECRET.x + 1; x < SECRET.x + SECRET.w; x++) {
          const [r] = px(x, y);
          const [l] = px(x - 1, y);
          if (Math.abs(r - l) > 128) flips++;
          if (r === 0 || r === 255) extremes++;
        }
      }
      report.hidden = { flips, extremes };
      expect(flips).toBe(0);
      expect(extremes).toBe(0);
      // No address answers the old bytes: the file route, the public file under both extensions, the download, the preview, the page's markup.
      for (const path of [`/i/${link}.png`, `/i/${link}.jpg`, `/i/${link}/download`, `/i/${link}/preview`, `/i/${link}`]) {
        const r = await send(deps, "GET", path);
        expect(sha(r.bytes), path).not.toBe(sha(file));
        expect(Buffer.from(r.bytes).includes(Buffer.from(file.subarray(60, 2000))), path).toBe(false);
      }
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE state <> 'online'"))?.n).toBe(0);

      // "Save as a new image": a new item with the same title and who may view it, and this one unchanged.
      await ev(`(__key("r"), __drag(100, 320, 200, 420), true)`);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=new]").click(), true)`);
      let saved = "";
      for (let i = 0; i < 300; i++) {
        saved = await ev<string>(`document.getElementById("ie-msg").textContent`);
        if (/Saved as a new image\.|Nothing was|not saved/.test(saved)) break;
        await wait(100);
      }
      expect(saved).toMatch(/– Saved as a new image\.$/);
      const listed = (await send(deps, "GET", "/api/v1/media?kind=image", { token: a.token })).json.items as { id: string; title: string; access: string }[];
      expect(listed.map((i) => [i.id === id, i.title, i.access]).sort()).toEqual([[false, "Customers <table> & notes", "public"], [true, "Customers <table> & notes", "public"]]);
      expect(sha((await send(deps, "GET", `/i/${link}.png`)).bytes)).toBe(sha(viaPublic.bytes));
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE state <> 'online'"))?.n).toBe(0);

      // A replace whose read-back fails (its body cannot be read): the save stands and is said, the read-back failure on its own line, and the editor
      // takes edits again (busy ends) with the page's version moved on, never "nothing was changed".
      await ev(`(__key("r"), __drag(120, 330, 220, 430), window.__fetch = window.fetch, window.fetch = (u, i) => String(u).includes("/file") ? Promise.resolve({ status: 200, headers: new Headers({ etag: '"x"' }), blob: () => Promise.reject(new TypeError("offline")) }) : window.__fetch(u, i), true)`);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let readBack = "";
      for (let i = 0; i < 300; i++) {
        readBack = await ev<string>(`document.getElementById("ie-msg").textContent`);
        if (/loaded again|Nothing was|nothing was/.test(readBack)) break;
        await wait(100);
      }
      expect(readBack).toMatch(/– The image is replaced, but it could not be loaded again\. Reload the page to see it\.$/);
      expect(await ev(`({ save: !document.getElementById("ie-save").disabled, undo: !document.getElementById("ie-undo").disabled })`)).toEqual({ save: true, undo: false });
      const afterReadBack = (await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json.last_replace as string;
      expect(afterReadBack).not.toBe(item.last_replace);
      await ev(`(window.fetch = window.__fetch, true)`);

      // Between the commit and the end of the read-back nothing can start a save: the read-back's file request is held open.
      const beforeHold = (await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json.last_replace as string;
      await ev(`(__key("r"), __drag(140, 340, 240, 440), window.__fetch2 = window.fetch, window.fetch = (u, i) => String(u).includes("/file") ? new Promise((r) => (window.__release = () => r(window.__fetch2(u, i)))) : window.__fetch2(u, i), true)`);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      for (let i = 0; i < 300 && !(await ev<boolean>(`typeof window.__release === "function"`)); i++) await wait(100);
      const held = await ev<{ msg: string; save: boolean; dialog: boolean }>(`(() => { document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })); const was = document.getElementById("ie-save").disabled; document.getElementById("ie-save").disabled = false; document.getElementById("ie-save").click(); document.querySelector("#ie-dialog [data-save=replace]").click(); return { msg: document.getElementById("ie-msg").textContent, save: was, dialog: !document.getElementById("ie-dialog").hidden }; })()`);
      expect(held.msg).toMatch(/– The image is replaced\.$/);
      expect([held.save, held.dialog]).toEqual([true, false]);
      const committedOnce = (await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json.last_replace as string;
      expect(committedOnce).not.toBe(beforeHold);
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE state <> 'online'"))?.n).toBe(0);
      await ev(`(window.__release(), window.__release = undefined, window.fetch = window.__fetch2, true)`);
      for (let i = 0; i < 300 && (await ev<boolean>(`document.getElementById("ie-save").disabled`)); i++) await wait(100);
      expect(await ev<boolean>(`document.getElementById("ie-save").disabled`)).toBe(false);
      expect((await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json.last_replace).toBe(committedOnce);

      // A stale page cannot save over a newer file: the image replaced elsewhere (here through the API), then this page's Save
      // is refused with its own line, the link keeps the newer file, and nothing of the page's attempt is left.
      const elsewhere = sourcePng();
      const other = await send(deps, "POST", `/api/v1/media/${id}/replace`, { token: a.token, body: JSON.stringify({ content_type: "image/png", bytes: elsewhere.length, width: W, height: H }), headers: { "content-type": "application/json" } });
      expect((await send(deps, "PUT", `/api/v1/media/${other.json.id}/parts/0`, { token: a.token, body: elsewhere as NonNullable<RequestInit["body"]> })).status).toBe(204);
      expect((await send(deps, "POST", `/api/v1/media/${other.json.id}/commit`, { token: a.token })).status).toBe(200);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let refusedLine = "";
      for (let i = 0; i < 300; i++) {
        refusedLine = await ev<string>(`document.getElementById("ie-msg").textContent`);
        if (/nothing was saved|Nothing was|replaced\./.test(refusedLine)) break;
        await wait(100);
      }
      expect(refusedLine).toMatch(/– This image was changed on the site since you opened it, so nothing was saved\. Reload the page to see it\.$/);
      expect(sha((await send(deps, "GET", `/i/${link}.png`)).bytes)).toBe(sha(elsewhere));
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE state <> 'online'"))?.n).toBe(0);
      // "Save as a new image" from the same stale page is refused too, and makes nothing.
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=new]").click(), true)`);
      await wait(300);
      for (let i = 0; i < 100 && (await ev<boolean>(`document.getElementById("ie-save").disabled`)); i++) await wait(100);
      expect(await ev<string>(`document.getElementById("ie-msg").textContent`)).toMatch(/– This image was changed on the site since you opened it, so nothing was saved\. Reload the page to see it\.$/);
      expect((await send(deps, "GET", "/api/v1/media?kind=image", { token: a.token })).json.items).toHaveLength(2);
      // Download image from the same stale page still works (the user's own pixels), as a JPEG at quality 80, sends nothing,
      // and leaves the refusal's line in the status line as it was.
      if (downloads !== null) {
        const refusal = await ev<string>(`document.getElementById("ie-msg").textContent`);
        expect(refusal).toMatch(/Reload the page to see it\.$/);
        const sentBefore = requests.length;
        await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog input[value=jpg]").click(), (() => { const q = document.getElementById("ie-quality"); q.value = "80"; q.dispatchEvent(new Event("input", { bubbles: true })); })(), true)`);
        expect(await ev(formatRow)).toEqual({ png: false, jpg: true, quality: "80" });
        await ev(`(document.querySelector("#ie-dialog [data-save=download]").click(), true)`);
        const jpg = await fileNamed("Customers table & notes.jpg");
        expect([...jpg.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
        for (let i = 0; i < 50 && (await ev<string>(`document.getElementById("ie-toast").textContent`)) !== "Downloaded a copy. The image on the site stays as it is."; i++) await wait(100);
        expect(await ev(`({ msg: document.getElementById("ie-msg").textContent, toast: document.getElementById("ie-toast").textContent })`)).toEqual({ msg: refusal, toast: "Downloaded a copy. The image on the site stays as it is." });
        expect(requests.slice(sentBefore), "a download sends nothing").toEqual([]);
        expect(sha((await send(deps, "GET", `/i/${link}.png`)).bytes)).toBe(sha(elsewhere));
      }

      // The page never saves from a picture older than the image's file. A fresh page on the current version first.
      const fresh = async () => {
        await page.evaluate(CLEAR_STYLES);
        await page.navigate(`${site}/images/${id}/edit?again=${Date.now()}`);
        for (let i = 0; i < 200 && !(await ready()); i++) await wait(100);
        expect(await ready()).toBe(true);
        await page.evaluate(HELPERS);
      };
      const lastNow = async () => (await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json.last_replace as string;
      const waitIdle = async () => {
        await wait(200);
        for (let i = 0; i < 300 && (await ev<string>(`document.getElementById("ie-msg").textContent`)) === "Saving…"; i++) await wait(100);
      };
      await fresh();
      // (0) "Save as a new image" while the site's terms wait for agreement (the re-read answers 403 terms_required):
      // the terms line, nothing created, the page not sent away and usable again.
      const itemsBefore = (await send(deps, "GET", "/api/v1/media?kind=image", { token: a.token })).json.items.length as number;
      await ev(`(__key("r"), __drag(100, 300, 200, 400), window.__fetch3 = window.fetch, window.fetch = (u, i) => (String(u).endsWith("/api/v1/media/${id}") && (!i || !i.method || i.method === "GET")) ? Promise.resolve(new Response(JSON.stringify({ error: "terms_required", detail: "agree" }), { status: 403, headers: { "content-type": "application/json" } })) : window.__fetch3(u, i), true)`);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=new]").click(), true)`);
      await waitIdle();
      expect(await ev<string>(`document.getElementById("ie-msg").textContent`)).toMatch(/– The site's terms have changed and wait for your agreement, so the new picture was not saved\. Reload the page to read them\.$/);
      expect((await send(deps, "GET", "/api/v1/media?kind=image", { token: a.token })).json.items.length).toBe(itemsBefore);
      expect(await ev<{ path: string; save: boolean }>(`({ path: location.pathname, save: !document.getElementById("ie-save").disabled })`)).toEqual({ path: `/images/${id}/edit`, save: true });
      await ev(`(window.fetch = window.__fetch3, true)`);
      // (1) The picture to show once saved cannot be made: nothing is sent, the image keeps its file, and the line says so.
      let before1 = await lastNow();
      await ev(`(__key("b"), __drag(100, 100, 300, 200), window.__cib = window.createImageBitmap, window.createImageBitmap = () => Promise.reject(new Error("out of memory")), true)`);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      await waitIdle();
      expect(await ev<string>(`document.getElementById("ie-msg").textContent`)).toMatch(/– Your browser could not make the new picture\. Nothing was changed\.$/);
      expect(await lastNow()).toBe(before1);
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE state <> 'online'"))?.n).toBe(0);
      await ev(`(window.createImageBitmap = window.__cib, true)`);
      // (2) Saved, but the saved version cannot be shown (letting go of the old picture fails): the editor closes with the
      // page-level line, Save is gone with it, and no save from the old picture can reach the site.
      before1 = await lastNow();
      const oldBytes = (await send(deps, "GET", `/i/${link}.png`)).bytes;
      await ev(`(window.__close = ImageBitmap.prototype.close, ImageBitmap.prototype.close = function () { ImageBitmap.prototype.close = window.__close; throw new Error("cannot"); }, true)`);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      for (let i = 0; i < 300 && (await ev<boolean>(`document.getElementById("ie").hidden`)) === false; i++) await wait(100);
      const savedHidden = await lastNow();
      expect(savedHidden).not.toBe(before1);
      expect(await ev(`({ editor: !document.getElementById("ie").hidden, message: document.getElementById("ie-message").textContent, save: document.getElementById("ie-save").disabled })`)).toEqual({ editor: false, message: "The image is replaced, but it could not be loaded again. Reload the page to see it.", save: true });
      const savedNow = (await send(deps, "GET", `/i/${link}.png`)).bytes;
      expect(sha(savedNow)).not.toBe(sha(oldBytes));
      // Ctrl+S on the closed editor is not the browser's own Save page.
      expect(await ev<boolean>(`(() => { const k = new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true }); document.dispatchEvent(k); return k.defaultPrevented; })()`)).toBe(true);
      // Every way to save again does nothing: the button, Ctrl+S, and the dialog's own buttons.
      await ev(`(document.getElementById("ie-save").click(), document.dispatchEvent(new KeyboardEvent("keydown", { key: "s", ctrlKey: true, bubbles: true, cancelable: true })), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      await wait(1500);
      expect(await lastNow()).toBe(savedHidden);
      expect(sha((await send(deps, "GET", `/i/${link}.png`)).bytes)).toBe(sha(savedNow));
      expect((await deps.db.first<{ n: number }>("SELECT count(*) AS n FROM media WHERE state <> 'online'"))?.n).toBe(0);
      await fresh();

      // A JPEG at a chosen quality replaces the image at the same link: the row starts at PNG (the image's type), JPEG shows
      // the slider at 90, moved to 70; the item is a JPEG now, and the next time the row starts at JPEG, at 90 again.
      const beforeJpeg = await lastNow();
      await ev(`(__key("r"), __drag(100, 100, 260, 220), document.getElementById("ie-save").click(), true)`);
      expect(await ev(formatRow)).toEqual({ png: true, jpg: false, quality: null });
      await ev(`(document.querySelector("#ie-dialog input[value=jpg]").click(), true)`);
      expect(await ev(formatRow)).toEqual({ png: false, jpg: true, quality: "90" });
      await ev(`(() => { const q = document.getElementById("ie-quality"); q.value = "70"; q.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
      expect(await ev(formatRow)).toEqual({ png: false, jpg: true, quality: "70" });
      await ev(`(document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let jpegLine = "";
      for (let i = 0; i < 300; i++) {
        jpegLine = await ev<string>(`document.getElementById("ie-msg").textContent`);
        if (/The image is replaced\.$|Nothing was|nothing was/.test(jpegLine)) break;
        await wait(100);
      }
      expect(jpegLine).toMatch(/– The image is replaced\.$/);
      const asJpeg = (await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json;
      expect([asJpeg.link_id, asJpeg.content_type, asJpeg.width, asJpeg.height]).toEqual([link, "image/jpeg", W, H]);
      expect(asJpeg.last_replace).not.toBe(beforeJpeg);
      const jpegFile = (await send(deps, "GET", `/i/${link}.jpg`)).bytes;
      expect([...jpegFile.subarray(0, 3)]).toEqual([0xff, 0xd8, 0xff]);
      // The quality used: the first quantisation table's first value, 10 for quality 70 by the standard tables' scaling.
      const dqt = Buffer.from(jpegFile).indexOf(Buffer.from([0xff, 0xdb]));
      report.jpegQuality = { firstQuant: jpegFile[dqt + 5] };
      expect(jpegFile[dqt + 5]).toBe(10);
      for (let i = 0; i < 100 && (await ev<boolean>(`document.getElementById("ie-save").disabled`)); i++) await wait(100);
      await ev(`(document.getElementById("ie-save").click(), true)`);
      expect(await ev(formatRow)).toEqual({ png: false, jpg: true, quality: "90" });
      await ev(`(document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })), true)`);
      expect(await lastNow()).toBe(asJpeg.last_replace);

      // The save dialog's four buttons on one row, none wrapping, at 1440 and 1024 pixels wide (Chrome and Edge).
      if (page.setViewport !== undefined && page.screenshot !== undefined) {
        const rows: Record<string, unknown> = {};
        for (const width of [1440, 1024]) {
          await page.setViewport(width, 900);
          await wait(300);
          await ev(`(document.getElementById("ie-save").click(), true)`);
          rows[width] = await ev(`(() => { const d = document.querySelector("#ie-dialog .ie-dialog").getBoundingClientRect(); const bs = [...document.querySelectorAll("#ie-dialog .ie-dlgrow button")]; return { labels: bs.map((b) => b.textContent), tops: [...new Set(bs.map((b) => Math.round(b.getBoundingClientRect().top)))].length, heights: bs.map((b) => Math.round(b.getBoundingClientRect().height)), fits: bs.every((b) => b.scrollWidth <= b.clientWidth && b.getBoundingClientRect().right <= d.right && b.getBoundingClientRect().left >= d.left), iconFirst: (() => { const b = bs[1]; const i = b.querySelector("svg").getBoundingClientRect(); const r = document.createRange(); r.selectNodeContents(b.lastChild); return i.right <= r.getBoundingClientRect().left; })(), scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth }; })()`);
          writeFileSync(join(OUT, `save-dialog-${width}-${BROWSER}.png`), await page.screenshot());
          await ev(`(document.activeElement.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })), true)`);
        }
        report.saveDialogRows = rows;
        for (const [w, r] of Object.entries(rows) as [string, { labels: string[]; tops: number; heights: number[]; fits: boolean; iconFirst: boolean; scrollWidth: number; clientWidth: number }][]) {
          expect(r.labels, w).toEqual(["Save as a new image", "Download image", "Cancel", "Replace this image"]);
          expect([r.tops, r.fits, r.iconFirst], `one row at ${w}`).toEqual([1, true, true]);
          expect(new Set(r.heights).size, `no button wraps at ${w}`).toBe(1);
          expect(r.scrollWidth, w).toBeLessThanOrEqual(r.clientWidth);
        }
      }

      // The layout at four widths (Chrome and Edge, which can set the page's size): under 1,000 the note, and never a sideways scroll.
      if (page.setViewport !== undefined && page.screenshot !== undefined) {
        const layout: Record<string, unknown> = {};
        for (const width of [1440, 1280, 1000, 800]) {
          await page.setViewport(width, 900);
          await wait(300);
          layout[width] = await ev(`(() => { const r = (el) => { const b = el.getBoundingClientRect(); return [Math.round(b.left), Math.round(b.top), Math.round(b.width), Math.round(b.height)]; }; const narrow = document.querySelector(".ie-narrow"); return { scrollWidth: document.documentElement.scrollWidth, clientWidth: document.documentElement.clientWidth, editor: getComputedStyle(document.getElementById("ie")).display !== "none", narrow: getComputedStyle(narrow).display !== "none", rail: r(document.getElementById("ie-rail")), canvas: r(document.getElementById("ie-canvas")), toolbarRows: new Set([...document.querySelectorAll(".ie-toolbar .ie-row > *")].map((e) => Math.round(e.getBoundingClientRect().top))).size }; })()`);
          writeFileSync(join(OUT, `layout-${width}-${BROWSER}.png`), await page.screenshot());
        }
        report.layout = layout;
        for (const [w, l] of Object.entries(layout) as [string, { scrollWidth: number; clientWidth: number; editor: boolean; narrow: boolean }][]) {
          expect(l.scrollWidth, `no sideways scroll at ${w}`).toBeLessThanOrEqual(l.clientWidth);
          expect([l.editor, l.narrow], w).toEqual(Number(w) >= 1000 ? [true, false] : [false, true]);
        }
      }
    } finally {
      writeFileSync(join(OUT, `report-${BROWSER}.json`), JSON.stringify(report, null, 2));
      await page.close();
      server.close();
      // Only what this test downloaded, each by its exact name, then its own folder if nothing else is in it.
      if (downloads !== null) {
        for (const name of downloaded) if (existsSync(join(downloads, name))) unlinkSync(join(downloads, name));
        if (readdirSync(downloads).length === 0) rmdirSync(downloads);
        else report.leftInDownloads = readdirSync(downloads);
      }
    }
  }, 300_000);
  it("draws, selects, moves, resizes, restyles and undoes each of the slice-2 tools; crops with shapes kept and undoes it; saves what is shown; hides under every see-through shape", async () => {
    mkdirSync(OUT, { recursive: true });
    const report: Record<string, unknown> = { browser: BROWSER };
    const { deps } = await makeDeps();
    const server = serve({ fetch: (req) => app.fetch(req), hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as AddressInfo).port;
    const site = `http://localhost:${port}`;
    deps.config = { ...deps.config, siteHost: `localhost:${port}` };
    const app = createApp(deps);
    const page = await launch(BROWSER!);
    try {
      await seedAccount(deps, { admin: true });
      const a = await seedAccount(deps);
      const made = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edge", null);
      const file = sourcePng();
      const created = await send(deps, "POST", "/api/v1/media", { token: a.token, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: file.length, width: W, height: H, title: "Tools" }), headers: { "content-type": "application/json" } });
      const id = created.json.id as string;
      expect((await send(deps, "PUT", `/api/v1/media/${id}/parts/0`, { token: a.token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
      const link = (await send(deps, "POST", `/api/v1/media/${id}/commit`, { token: a.token })).json.link_id as string;
      await page.setCookie(SESSION_COOKIE, made!.secret, site);
      if (page.setViewport !== undefined) await page.setViewport(1440, 900);
      const ready = () => page.evaluate<boolean>(`!document.getElementById("ie").hidden && !document.getElementById("ie-save").disabled`);
      // Helpers: picture points through the canvas's own box (its size changes with a crop), handles by their place on screen.
      const HELPERS = PAGE_TOOLS;
      const ev = <T,>(s: string) => page.evaluate<T>(s);
      const frame = () => ev(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
      const open = async () => {
        await page.evaluate(CLEAR_STYLES);
        await page.navigate(`${site}/images/${id}/edit?t=${Date.now()}`);
        for (let i = 0; i < 200 && !(await ready()); i++) await wait(100);
        expect(await ready()).toBe(true);
        await page.evaluate(HELPERS);
      };
      const textOpen = async () => {
        for (let i = 0; i < 20 && !(await ev<boolean>(`!document.getElementById("ie-textpop").hidden`)); i++) await wait(50);
        return ev<boolean>(`!document.getElementById("ie-textpop").hidden`);
      };
      const undoes = async (target: string, most: number) => {
        for (let n = 1; n <= most; n++) {
          await ev(`(document.getElementById("ie-pic").focus(), __key("z", { ctrlKey: true }), true)`);
          await frame();
          if ((await ev<string>(`__url()`)) === target) return n;
        }
        return -1;
      };
      await open();
      // The highlight's Fill starts from its own yellow, not white (the rectangle's starts from white, as on the desktop).
      const fillStart = (key: string) => ev<string>(`(() => { __key("${key}"); const f = document.querySelector(".ie-toolbar .ie-c-fill"); f.click(); const c = getComputedStyle(document.querySelector(".ie-toolbar .ie-c-fillc .ie-sw-c")).backgroundColor; f.click(); return c; })()`);
      // Circle's Fill is on from the start (its see-through red); switched off and on again, it starts from that red, not white.
      await ev(`(__key("o"), document.querySelector(".ie-toolbar .ie-c-fill").click(), true)`);
      report.fillStart = { highlight: await fillStart("h"), rect: await fillStart("r"), circle: await fillStart("o") };
      expect(report.fillStart).toEqual({ highlight: "rgb(255, 230, 0)", rect: "rgb(255, 255, 255)", circle: "rgba(229, 72, 77, 0.43)" });
      await ev(`(__key("o"), document.querySelector(".ie-toolbar .ie-c-fill").click(), true)`);

      // Each tool: drawn (selected, with its handles), selected again with Select by a point on it, moved, resized by its last handle
      // where it has handles, restyled, and undone step by step back to the picture before it. Each a cell of its own on the picture.
      type Spec = { tool: string; key: string; from: [number, number]; to: [number, number]; on: [number, number]; handles: number; text?: string; restyle: string };
      const specs: Spec[] = [
        { tool: "line", key: "l", from: [60, 60], to: [160, 110], on: [110, 85], handles: 4, restyle: `__hex(".ie-c-stroke", "#00a000ff")` },
        { tool: "ellipse", key: "e", from: [200, 60], to: [300, 120], on: [200, 90], handles: 16, restyle: `__hex(".ie-c-stroke", "#00a000ff")` },
        { tool: "freehand", key: "w", from: [340, 60], to: [440, 110], on: [390, 85], handles: 0, restyle: `__hex(".ie-c-stroke", "#00a000ff")` },
        { tool: "highlight", key: "h", from: [60, 150], to: [160, 200], on: [110, 175], handles: 16, restyle: `(document.querySelector(".ie-toolbar .ie-c-fill").click(), __hex(".ie-c-fillc", "#00ffffff"))` },
        { tool: "bubble", key: "s", from: [200, 150], to: [300, 190], on: [250, 170], handles: 18, text: "Hi", restyle: `__hex(".ie-c-stroke", "#00a000ff")` },
        { tool: "circle", key: "o", from: [340, 150], to: [400, 210], on: [370, 180], handles: 16, restyle: `__hex(".ie-c-stroke", "#00a000ff")` },
        { tool: "group", key: "g", from: [60, 230], to: [160, 290], on: [110, 260], handles: 16, restyle: `__hex(".ie-c-stroke", "#00a000ff")` },
        { tool: "cone", key: "c", from: [200, 230], to: [300, 290], on: [205, 233], handles: 4, restyle: `__hex(".ie-c-stroke", "#00a000ff")` },
        { tool: "slice", key: "u", from: [340, 230], to: [440, 290], on: [345, 233], handles: 4, restyle: `__hex(".ie-c-stroke", "#00a000ff")` },
      ];
      const tools: Record<string, unknown> = {};
      for (const t of specs) {
        const start = await ev<string>(`__url()`);
        await ev(`(__key("${t.key}"), __drag(${t.from[0]}, ${t.from[1]}, ${t.to[0]}, ${t.to[1]}), true)`);
        await frame();
        if (t.text !== undefined) {
          // A bubble opens its text box when drawn, as on the desktop.
          expect(await textOpen(), t.tool).toBe(true);
          await ev(`(__type(${JSON.stringify(t.text)}), true)`);
          await frame();
        }
        const drawn = await ev<{ undo: boolean; pressed: string[]; handles: number }>(`__state()`);
        expect(drawn.pressed, t.tool).toEqual([t.tool]);
        expect(drawn.undo, t.tool).toBe(true);
        const afterDraw = await ev<string>(`__url()`);
        expect(afterDraw, `${t.tool} draws`).not.toBe(start);
        // Select it again by a point on it (nothing selected first: Escape).
        await ev(`(__key("v"), __key("Escape"), __click(${t.on[0]}, ${t.on[1]}), true)`);
        await frame();
        const picked = await ev<{ handles: number; pressed: string[] }>(`__state()`);
        expect(picked.pressed, t.tool).toEqual(["select"]);
        expect(picked.handles, `${t.tool} handles`).toBe(t.handles);
        // Moved by 20 x 12.
        await ev(`__drag(${t.on[0]}, ${t.on[1]}, ${t.on[0] + 20}, ${t.on[1] + 12})`);
        await frame();
        const afterMove = await ev<string>(`__url()`);
        expect(afterMove, `${t.tool} moves`).not.toBe(afterDraw);
        let afterResize = afterMove;
        if (t.handles > 0) {
          await ev(`__dragHandle(14, 10)`);
          await frame();
          afterResize = await ev<string>(`__url()`);
          expect(afterResize, `${t.tool} resizes`).not.toBe(afterMove);
        }
        await ev(`(${t.restyle}, true)`);
        await frame();
        const afterStyle = await ev<string>(`__url()`);
        expect(afterStyle, `${t.tool} restyles`).not.toBe(afterResize);
        // Undone: first the style, then the resize (when there was one), and on back to the picture before it.
        const stepsBack = await undoes(start, 8);
        expect(stepsBack, `${t.tool} undoes to the start`).toBeGreaterThan(0);
        tools[t.tool] = { handles: picked.handles, stepsBack };
        // Redone all the way, so the next tool draws over the picture with this one on it.
        for (let n = 0; n < stepsBack; n++) await ev(`(__key("y", { ctrlKey: true }), true)`);
        await frame();
        expect(await ev<string>(`__url()`), `${t.tool} redoes`).toBe(afterStyle);
        await ev(`(__key("Escape"), true)`);
      }
      report.tools = tools;

      // Crop with shapes on the picture: the shapes stay objects and keep their place on the picture; Undo brings back the whole picture and them.
      await ev(`(__key("v"), __key("Escape"), true)`);
      await frame();
      const beforeCrop = await ev<string>(`__url()`);
      const pxBefore = await ev<number[]>(`Array.from(document.getElementById("ie-pic").getContext("2d").getImageData(250, 170, 1, 1).data)`);
      await ev(`(__key("k"), __drag(100, 50, 700, 450), true)`);
      await frame();
      expect(await ev<boolean>(`!document.getElementById("ie-cropbar").hidden`)).toBe(true);
      await ev(`(__key("Enter"), true)`);
      await frame();
      report.cropped = await ev(`__state()`);
      expect(report.cropped).toMatchObject({ size: "600 × 400", w: 600, h: 400, undo: true });
      expect(await ev<number[]>(`Array.from(document.getElementById("ie-pic").getContext("2d").getImageData(150, 120, 1, 1).data)`)).toEqual(pxBefore);
      // A shape inside the crop is still an object: Select picks the bubble at its new place.
      await ev(`(__key("v"), __click(170, 125), true)`);
      await frame();
      expect((await ev<{ handles: number }>(`__state()`)).handles).toBe(18);
      await ev(`(__key("Escape"), document.getElementById("ie-pic").focus(), __key("z", { ctrlKey: true }), true)`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ size: "800 × 500", w: 800, h: 500 });
      expect(await ev<string>(`__url()`)).toBe(beforeCrop);
      await ev(`(__key("y", { ctrlKey: true }), true)`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ w: 600, h: 400 });

      // Save after the crop: the saved file is what the screen shows, pixel for pixel, at the crop's size.
      const shown = await ev<number[]>(`Array.from(document.getElementById("ie-pic").getContext("2d").getImageData(0, 0, 600, 400).data)`);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let msg = "";
      for (let i = 0; i < 300; i++) {
        msg = await ev<string>(`document.getElementById("ie-msg").textContent`);
        if (/The image is replaced|Nothing was|not saved/.test(msg)) break;
        await wait(100);
      }
      expect(msg).toMatch(/– The image is replaced\.$/);
      const item = (await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json;
      expect([item.width, item.height]).toEqual([600, 400]);
      const saved = decodePng((await send(deps, "GET", `/i/${link}.png`)).bytes);
      writeFileSync(join(OUT, `cropped-${BROWSER}.png`), Buffer.from((await send(deps, "GET", `/i/${link}.png`)).bytes));
      let most = 0;
      for (let i = 0; i < shown.length; i++) most = Math.max(most, Math.abs(shown[i] - saved.rgba[i]));
      report.cropSave = { width: saved.width, height: saved.height, mostDiff: most };
      expect([saved.width, saved.height, most]).toEqual([600, 400, 0]);

      // Hidden under every see-through shape: the secret obfuscated first, then each new shape over it, see-through (Pen and the
      // shapes at half opacity, the highlight multiplied, the mockup shapes' red at 110): not one stripe column is left, on screen or in the file.
      // The full picture again first (replaced through the API), then a fresh page on it.
      const again = await send(deps, "POST", `/api/v1/media/${id}/replace`, { token: a.token, body: JSON.stringify({ content_type: "image/png", bytes: file.length, width: W, height: H }), headers: { "content-type": "application/json" } });
      expect((await send(deps, "PUT", `/api/v1/media/${again.json.id}/parts/0`, { token: a.token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
      expect((await send(deps, "POST", `/api/v1/media/${again.json.id}/commit`, { token: a.token })).status).toBe(200);
      await open();
      expect(await ev(`__state()`)).toMatchObject({ w: W, h: H });
      await ev(`(__key("b"), __drag(${SECRET.x - 4}, ${SECRET.y - 4}, ${SECRET.x + SECRET.w + 4}, ${SECRET.y + SECRET.h + 4}), true)`);
      const half = `__hex(".ie-c-stroke", "#ffffff80")`;
      const over: [string, string, [number, number], [number, number], string][] = [
        ["w", "freehand", [SECRET.x + 5, SECRET.y + 10], [SECRET.x + 190, SECRET.y + 30], half],
        ["h", "highlight", [SECRET.x + 5, SECRET.y + 35], [SECRET.x + 190, SECRET.y + 60], ""],
        ["l", "line", [SECRET.x + 5, SECRET.y + 65], [SECRET.x + 190, SECRET.y + 70], half],
        ["e", "ellipse", [SECRET.x + 5, SECRET.y + 75], [SECRET.x + 90, SECRET.y + 115], `(${half}, document.querySelector(".ie-toolbar .ie-c-fill").click(), __hex(".ie-c-fillc", "#ffffff60"))`],
        ["o", "circle", [SECRET.x + 100, SECRET.y + 75], [SECRET.x + 140, SECRET.y + 115], ""],
        ["g", "group", [SECRET.x + 145, SECRET.y + 75], [SECRET.x + 195, SECRET.y + 115], ""],
        ["c", "cone", [SECRET.x + 10, SECRET.y + 5], [SECRET.x + 100, SECRET.y + 60], ""],
        ["u", "slice", [SECRET.x + 110, SECRET.y + 5], [SECRET.x + 190, SECRET.y + 60], ""],
        ["s", "bubble", [SECRET.x + 20, SECRET.y + 20], [SECRET.x + 120, SECRET.y + 50], `(${half}, document.querySelector(".ie-toolbar .ie-c-fill").click(), __hex(".ie-c-fillc", "#ffffff60"))`],
      ];
      for (const [key, tool, f, t, style] of over) {
        await ev(`(__key("${key}"), __drag(${f[0]}, ${f[1]}, ${t[0]}, ${t[1]}), true)`);
        // The bubble left empty (it keeps its box): no glyph of its own in the box measured.
        if (tool === "bubble" && (await textOpen())) await ev(`(__type(""), true)`);
        if (style !== "") await ev(`(${style}, true)`);
        await frame();
        expect((await ev<{ pressed: string[] }>(`__state()`)).pressed, tool).toEqual([tool]);
      }
      // A stripe left readable shows as a pixel that differs from both neighbours, up then down (a shape's own edge is one
      // step, never that). Under a half-transparent white stroke a stripe's columns differ by about 127, so a difference of
      // 64 counts: not one such pixel in the secret's box.
      const flipsOn = (rgba: ArrayLike<number>, width: number, x0: number, y0: number, rows = SECRET.h, from = 0) => {
        let flips = 0;
        // Brightness, as the stripes are black and white: a coloured shape's thin edge in one channel is no stripe.
        const r = (x: number, y: number) => {
          const i = (y * width + x) * 4;
          return 0.299 * rgba[i] + 0.587 * rgba[i + 1] + 0.114 * rgba[i + 2];
        };
        for (let y = y0 + from; y < y0 + from + rows; y++) {
          for (let x = x0 + 1; x < x0 + SECRET.w - 1; x++) {
            const left = r(x, y) - r(x - 1, y);
            const right = r(x + 1, y) - r(x, y);
            if (Math.abs(left) > 64 && Math.abs(right) > 64 && Math.sign(left) !== Math.sign(right)) flips++;
          }
        }
        return flips;
      };
      const screenNow = () => ev<number[]>(`Array.from(document.getElementById("ie-pic").getContext("2d").getImageData(0, 0, ${W}, ${H}).data)`);
      const redraw = async () => {
        await ev(`(document.getElementById("ie-pic").focus(), __key("z", { ctrlKey: true }), __key("y", { ctrlKey: true }), true)`);
        await frame();
      };
      // The negative control: the hiding bypassed on the page's own canvas (its pixels never put back), then the check over the
      // rows of the half-transparent pen stroke must find the stripes; with the hiding back, it finds none.
      await ev(`(document.getElementById("ie-pic").getContext("2d").putImageData = () => {}, true)`);
      await redraw();
      const bypassed = flipsOn(await screenNow(), W, SECRET.x, SECRET.y, 16, 12);
      await ev(`(delete document.getElementById("ie-pic").getContext("2d").putImageData, true)`);
      await redraw();
      const screen = await screenNow();
      const onScreen = flipsOn(screen, W, SECRET.x, SECRET.y);
      report.control = { bypassed, penRowsHidden: flipsOn(screen, W, SECRET.x, SECRET.y, 16, 12) };
      expect(bypassed, "the check sees stripes under the half-transparent pen when hiding is bypassed").toBeGreaterThan(100);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      for (let i = 0; i < 300; i++) {
        msg = await ev<string>(`document.getElementById("ie-msg").textContent`);
        if (/The image is replaced|Nothing was|not saved/.test(msg)) break;
        await wait(100);
      }
      expect(msg).toMatch(/– The image is replaced\.$/);
      const hiddenFile = await send(deps, "GET", `/i/${link}.png`);
      writeFileSync(join(OUT, `see-through-${BROWSER}.png`), Buffer.from(hiddenFile.bytes));
      const pic = decodePng(hiddenFile.bytes);
      const inFile = flipsOn(pic.rgba, pic.width, SECRET.x, SECRET.y);
      report.seeThrough = { onScreen, inFile };
      expect([onScreen, inFile]).toEqual([0, 0]);
    } finally {
      writeFileSync(join(OUT, `report-tools-${BROWSER}.json`), JSON.stringify(report, null, 2));
      await page.close();
      server.close();
    }
  }, 300_000);
  it("rework: a shaky pen click, Text on a bubble and double-clicks, the line's outline, styles kept across loads, a waiting crop's keys and Save, crop at 200% then hide then undo, hiding blocks kept after a crop", async () => {
    mkdirSync(OUT, { recursive: true });
    const report: Record<string, unknown> = { browser: BROWSER };
    const { deps } = await makeDeps();
    const server = serve({ fetch: (req) => app.fetch(req), hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as AddressInfo).port;
    const site = `http://localhost:${port}`;
    deps.config = { ...deps.config, siteHost: `localhost:${port}` };
    const app = createApp(deps);
    const page = await launch(BROWSER!);
    // Downloads (Chrome and Edge): a folder of this test's own, each file read and deleted by its exact name at once.
    const downloads = page.allowDownloads !== undefined ? mkdtempSync(join(process.env.DP_TEST_REAL_TMPDIR ?? tmpdir(), "dp-i2-dl-")) : null;
    if (downloads !== null) await page.allowDownloads!(downloads);
    const takeFile = async (name: string): Promise<Uint8Array> => {
      const full = join(downloads!, name);
      for (let i = 0; i < 200; i++) {
        if (existsSync(full) && !readdirSync(downloads!).some((f) => f.endsWith(".crdownload") || f.endsWith(".tmp"))) break;
        await wait(100);
      }
      expect(readdirSync(downloads!), "the download's file").toContain(name);
      const bytes = new Uint8Array(readFileSync(full));
      unlinkSync(full);
      return bytes;
    };
    try {
      await seedAccount(deps, { admin: true });
      const a = await seedAccount(deps);
      const made = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), "Mozilla/5.0 (Windows NT 10.0; Win64; x64) Edge", null);
      const file = sourcePng();
      const created = await send(deps, "POST", "/api/v1/media", { token: a.token, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: file.length, width: W, height: H, title: "Rework" }), headers: { "content-type": "application/json" } });
      const id = created.json.id as string;
      expect((await send(deps, "PUT", `/api/v1/media/${id}/parts/0`, { token: a.token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
      const link = (await send(deps, "POST", `/api/v1/media/${id}/commit`, { token: a.token })).json.link_id as string;
      await page.setCookie(SESSION_COOKIE, made!.secret, site);
      if (page.setViewport !== undefined) await page.setViewport(1440, 900);
      const ready = () => page.evaluate<boolean>(`!document.getElementById("ie").hidden && !document.getElementById("ie-save").disabled`);
      const ev = <T,>(s: string) => page.evaluate<T>(s);
      const frame = () => ev(`new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(() => r(true))))`);
      // A fresh page; its remembered styles cleared first unless the block checks that they last (keep).
      const open = async (keepStyles = false) => {
        if (!keepStyles) await page.evaluate(CLEAR_STYLES);
        await page.navigate(`${site}/images/${id}/edit?t=${Date.now()}`);
        for (let i = 0; i < 200 && !(await ready()); i++) await wait(100);
        expect(await ready()).toBe(true);
        await page.evaluate(PAGE_TOOLS);
      };
      const textOpen = async () => {
        for (let i = 0; i < 20 && !(await ev<boolean>(`!document.getElementById("ie-textpop").hidden`)); i++) await wait(50);
        return ev<boolean>(`!document.getElementById("ie-textpop").hidden`);
      };
      const typed = () => ev<string>(`document.getElementById("ie-text-in").value`);
      const swatch = () => ev<string>(`getComputedStyle(document.querySelector(".ie-toolbar .ie-c-stroke .ie-sw-c")).backgroundColor`);
      await open();

      // Pen: a shaky click (1.5 pixels) draws nothing; a click on an item selects it and switches to Select.
      const before = await ev<string>(`__url()`);
      await ev(`(__key("w"), __shaky(100, 100), true)`);
      await frame();
      expect([await ev<string>(`__url()`), (await ev<{ undo: boolean }>(`__state()`)).undo]).toEqual([before, false]);
      await ev(`(__key("r"), __drag(60, 60, 200, 150), __key("Escape"), __key("w"), __click(60, 100), true)`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ pressed: ["select"], handles: 16 });

      // A selected line shows the outline as every item, with only its two end handles.
      await ev(`(__key("l"), __drag(250, 60, 350, 120), true)`);
      await frame();
      expect([await ev<number>(`__chrome()`), (await ev<{ handles: number }>(`__state()`)).handles]).toEqual([2 + 4, 4]);

      // Text on a bubble: a click starts a new text; a double-click edits the bubble; its text kept as typed; emptied, it keeps its box.
      await ev(`(__key("s"), __drag(400, 60, 520, 110), true)`);
      expect(await textOpen()).toBe(true);
      await ev(`(__type("Hi"), true)`);
      await frame();
      await ev(`(__key("t"), __click(460, 80), true)`);
      expect([await textOpen(), await typed()]).toEqual([true, ""]);
      // Tool keys do nothing while typing.
      await ev(`(document.getElementById("ie-text-in").dispatchEvent(new KeyboardEvent("keydown", { key: "r", bubbles: true, cancelable: true })), true)`);
      expect((await ev<{ pressed: string[] }>(`__state()`)).pressed).toEqual(["text"]);
      await ev(`(__type(""), true)`);
      await frame();
      await ev(`__dbl(460, 80)`);
      expect([await textOpen(), await typed()]).toEqual([true, "Hi"]);
      await ev(`(__type("Hi there  "), true)`);
      await frame();
      await ev(`(__key("v"), __dbl(460, 80), true)`);
      expect([await textOpen(), await typed()]).toEqual([true, "Hi there  "]);
      await ev(`(__type(""), true)`);
      await frame();
      await ev(`__dbl(460, 80)`);
      expect([await textOpen(), await typed()], "an emptied bubble keeps its box").toEqual([true, ""]);
      await ev(`(__type(""), true)`);
      await frame();

      // Restyling a selected item keeps its whole style as its tool's, across page loads too.
      await ev(`(__key("v"), __key("Escape"), __click(300, 90), true)`);
      await frame();
      expect((await ev<{ handles: number }>(`__state()`)).handles).toBe(4);
      await ev(`(__hex(".ie-c-stroke", "#0000ffff"), __key("Escape"), __key("l"), true)`);
      expect(await swatch()).toBe("rgb(0, 0, 255)");
      report.stored = await ev(`JSON.parse(localStorage.getItem("image-editor:styles:v1")).styles.line`);
      expect(report.stored).toMatchObject({ stroke: "#0000ffff" });
      await open(true);
      await ev(`(__key("l"), true)`);
      expect(await swatch()).toBe("rgb(0, 0, 255)");

      // A waiting crop frame: Esc removes it; Enter on a focused button is the button's own; Save removes it and says so.
      await ev(`(__key("k"), __drag(50, 50, 700, 450), true)`);
      await frame();
      expect(await ev<boolean>(`!document.getElementById("ie-cropbar").hidden`)).toBe(true);
      await ev(`(__key("Escape"), true)`);
      await frame();
      expect([await ev<boolean>(`document.getElementById("ie-cropbar").hidden`), (await ev<{ size: string }>(`__state()`)).size]).toEqual([true, "800 × 500"]);
      await ev(`(__drag(50, 50, 700, 450), document.getElementById("ie-props").focus(), document.getElementById("ie-props").dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true })), true)`);
      await frame();
      expect([await ev<boolean>(`!document.getElementById("ie-cropbar").hidden`), (await ev<{ size: string }>(`__state()`)).size]).toEqual([true, "800 × 500"]);
      await ev(`(document.getElementById("ie-save").click(), true)`);
      await frame();
      report.saveWithFrame = { msg: await ev<string>(`__msg()`), dialog: await ev<boolean>(`!document.getElementById("ie-dialog").hidden`), frame: await ev<boolean>(`!document.getElementById("ie-cropbar").hidden`) };
      expect(report.saveWithFrame).toMatchObject({ dialog: true, frame: false });
      expect((report.saveWithFrame as { msg: string }).msg).toMatch(/– The crop frame was not applied, so it was removed\.$/);
      await ev(`(document.querySelector("#ie-dialog [data-save=cancel]").click(), true)`);
      if (downloads !== null) {
        // The same before Download: a waiting frame is removed when the dialog opens, so the file is the whole picture.
        await ev(`(__key("k"), __drag(50, 50, 700, 450), true)`);
        await frame();
        await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog input[name=ie-fmt][value=jpg]").click(), document.querySelector("#ie-dialog [data-save=download]").click(), true)`);
        const whole = await takeFile("Rework.jpg");
        expect([whole[0], whole[1]]).toEqual([0xff, 0xd8]);
        expect(jpegSize(whole)).toEqual({ width: 800, height: 500 });
        for (let i = 0; i < 100 && (await ev<boolean>(`document.getElementById("ie-save").disabled`)); i++) await wait(50);
        report.downloadWithFrame = { msg: await ev<string>(`__msg()`), frame: await ev<boolean>(`!document.getElementById("ie-cropbar").hidden`), size: (await ev<{ size: string }>(`__state()`)).size };
        expect(report.downloadWithFrame).toMatchObject({ frame: false, size: "800 × 500" });
        expect((report.downloadWithFrame as { msg: string }).msg).toMatch(/– The crop frame was not applied, so it was removed\.$/);
        // The format chosen is never stored with the styles.
        const stored = await ev<string>(`localStorage.getItem("image-editor:styles:v1") ?? ""`);
        expect(stored).not.toMatch(/jpg|jpeg|png|quality|format/i);
      }

      // Crop at 200%, then hide inside it, then undo: the hiding goes first, then the crop.
      await ev(`(() => { const z = document.querySelector(".ie-zoom"); z.value = "200"; z.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
      await frame();
      await ev(`(__key("k"), __drag(100, 50, 700, 450), document.getElementById("ie-pic").focus(), __key("Enter"), true)`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ size: "600 × 400", w: 600, h: 400 });
      const cropped = await ev<string>(`__url()`);
      await ev(`(__key("b"), __drag(455, 285, 600, 400), true)`);
      await frame();
      expect(await ev<string>(`__url()`)).not.toBe(cropped);
      await ev(`(document.getElementById("ie-pic").focus(), __key("z", { ctrlKey: true }), true)`);
      await frame();
      expect([await ev<string>(`__url()`), (await ev<{ size: string }>(`__state()`)).size]).toEqual([cropped, "600 × 400"]);
      await ev(`(__key("z", { ctrlKey: true }), true)`);
      await frame();
      expect((await ev<{ size: string }>(`__state()`)).size).toBe("800 × 500");
      await ev(`(() => { const z = document.querySelector(".ie-zoom"); z.value = "fit"; z.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);

      // Hiding blocks keep the loaded picture's size after a crop: pixelate the secret, crop small around it (alone it would
      // give blocks of 8), save: the saved blocks are still 13 wide (a fortieth of 500).
      await ev(`(__key("b"), __drag(${SECRET.x - 4}, ${SECRET.y - 4}, ${SECRET.x + SECRET.w + 4}, ${SECRET.y + SECRET.h + 4}), __key("k"), __drag(${SECRET.x - 20}, ${SECRET.y - 20}, ${SECRET.x + SECRET.w + 20}, ${SECRET.y + SECRET.h + 20}), document.getElementById("ie-pic").focus(), __key("Enter"), true)`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ w: SECRET.w + 40, h: SECRET.h + 40 });
      // Download first, as PNG: the same picture Save makes (checked against the saved file below).
      let downloadedPng: ReturnType<typeof decodePng> | null = null;
      if (downloads !== null) {
        await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog input[name=ie-fmt][value=png]").click(), document.querySelector("#ie-dialog [data-save=download]").click(), true)`);
        downloadedPng = decodePng(await takeFile("Rework.png"));
        for (let i = 0; i < 100 && (await ev<boolean>(`document.getElementById("ie-save").disabled`)); i++) await wait(50);
        // A download never marks the page saved.
        expect(await ev<string>(`__msg()`)).toBe("Unsaved changes");
      }
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let msg = "";
      for (let i = 0; i < 300; i++) {
        msg = await ev<string>(`__msg()`);
        if (/The image is replaced|Nothing was|not saved/.test(msg)) break;
        await wait(100);
      }
      expect(msg).toMatch(/– The image is replaced\.$/);
      const saved = decodePng((await send(deps, "GET", `/i/${link}.png`)).bytes);
      const blockOf = (pic: ReturnType<typeof decodePng>) => {
        const runs = new Map<number, number>();
        for (let y = 30; y < 30 + SECRET.h - 20; y++) {
          let run = 1;
          for (let x = 17; x < 16 + SECRET.w + 8; x++) {
            const i = (y * pic.width + x) * 4;
            const same = pic.rgba[i] === pic.rgba[i - 4] && pic.rgba[i + 1] === pic.rgba[i - 3] && pic.rgba[i + 2] === pic.rgba[i - 2];
            if (same) run++;
            else {
              runs.set(run, (runs.get(run) ?? 0) + 1);
              run = 1;
            }
          }
        }
        return [...runs.entries()].sort((p, q) => q[1] - p[1])[0][0];
      };
      const common = blockOf(saved);
      report.blocks = { width: saved.width, common, downloaded: downloadedPng === null ? null : { width: downloadedPng.width, height: downloadedPng.height, common: blockOf(downloadedPng) } };
      expect(common).toBe(13);
      if (downloadedPng !== null) {
        // The cropped download is the cropped save, pixel for pixel, its hidden blocks the same size.
        expect([downloadedPng.width, downloadedPng.height, blockOf(downloadedPng)]).toEqual([saved.width, saved.height, 13]);
        let most = 0;
        for (let i = 0; i < saved.rgba.length; i++) most = Math.max(most, Math.abs(saved.rgba[i] - downloadedPng.rgba[i]));
        expect(most).toBe(0);
      }

      // A picture with transparency, cropped, as JPEG: the download is the crop's size on white, and after a JPEG Replace whose
      // read-back fails the page shows the picture on white too, never a transparency the saved file does not have.
      const clear = alphaPng(200, 100);
      const alphaItem = await send(deps, "POST", "/api/v1/media", { token: a.token, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: clear.length, width: 200, height: 100, title: "Alpha" }), headers: { "content-type": "application/json" } });
      const alphaId = alphaItem.json.id as string;
      expect((await send(deps, "PUT", `/api/v1/media/${alphaId}/parts/0`, { token: a.token, body: clear as NonNullable<RequestInit["body"]> })).status).toBe(204);
      expect((await send(deps, "POST", `/api/v1/media/${alphaId}/commit`, { token: a.token })).status).toBe(200);
      await page.evaluate(CLEAR_STYLES);
      await page.navigate(`${site}/images/${alphaId}/edit?t=${Date.now()}`);
      for (let i = 0; i < 200 && !(await ready()); i++) await wait(100);
      expect(await ready()).toBe(true);
      await page.evaluate(PAGE_TOOLS);
      await ev(`(__key("k"), __drag(10, 10, 190, 90), document.getElementById("ie-pic").focus(), __key("Enter"), true)`);
      await frame();
      expect(await ev(`__state()`)).toMatchObject({ w: 180, h: 80 });
      const pxAt = (x: number, y: number) => ev<number[]>(`Array.from(document.getElementById("ie-pic").getContext("2d").getImageData(${x}, ${y}, 1, 1).data)`);
      expect(await pxAt(20, 40)).toEqual([0, 0, 0, 0]);
      if (downloads !== null) {
        await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog input[name=ie-fmt][value=jpg]").click(), document.querySelector("#ie-dialog [data-save=download]").click(), true)`);
        const jpg = await takeFile("Alpha.jpg");
        expect(jpegSize(jpg)).toEqual({ width: 180, height: 80 });
        const b64 = Buffer.from(jpg).toString("base64");
        const onWhite = await ev<number[]>(`(async () => { const bm = await createImageBitmap(new Blob([Uint8Array.from(atob("${b64}"), (c) => c.charCodeAt(0))], { type: "image/jpeg" })); const c = new OffscreenCanvas(bm.width, bm.height); const x = c.getContext("2d"); x.drawImage(bm, 0, 0); return Array.from(x.getImageData(20, 40, 1, 1).data); })()`);
        report.alphaDownload = { size: jpegSize(jpg), px: onWhite };
        for (const v of onWhite.slice(0, 3)) expect(v).toBeGreaterThan(245);
        for (let i = 0; i < 100 && (await ev<boolean>(`document.getElementById("ie-save").disabled`)); i++) await wait(50);
      }
      await ev(`(window.__fetch = window.fetch, window.fetch = (u, i) => String(u).includes("/file") ? Promise.resolve({ status: 200, headers: new Headers({ etag: '"x"' }), blob: () => Promise.reject(new TypeError("offline")) }) : window.__fetch(u, i), true)`);
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog input[name=ie-fmt][value=jpg]").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let alphaMsg = "";
      for (let i = 0; i < 300; i++) {
        alphaMsg = await ev<string>(`__msg()`);
        if (/loaded again|Nothing was|nothing was/.test(alphaMsg)) break;
        await wait(100);
      }
      expect(alphaMsg).toMatch(/– The image is replaced, but it could not be loaded again\. Reload the page to see it\.$/);
      expect(await ev(`__state()`)).toMatchObject({ w: 180, h: 80 });
      report.alphaShown = await pxAt(20, 40);
      expect(report.alphaShown).toEqual([255, 255, 255, 255]);
    } finally {
      writeFileSync(join(OUT, `report-rework-${BROWSER}.json`), JSON.stringify(report, null, 2));
      await page.close();
      server.close();
      // This test's own download folder, only when nothing else is in it (each file was deleted by its name when read).
      if (downloads !== null && readdirSync(downloads).length === 0) rmdirSync(downloads);
    }
  }, 300_000);

  it("touches up (Plan 21): Erase and Replace text filled in the worker under the page's own policy, undone, saved with the note, nothing of the erased box left", async () => {
    mkdirSync(OUT, { recursive: true });
    const report: Record<string, unknown> = { browser: BROWSER };
    const { deps } = await makeDeps();
    const server = serve({ fetch: (req) => app.fetch(req), hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as AddressInfo).port;
    const site = `http://localhost:${port}`;
    deps.config = { ...deps.config, siteHost: `localhost:${port}` };
    const app = createApp(deps);
    const page = await launch(BROWSER!);
    const TW = 400;
    const TH = 240;
    /** The secret erased: noise in this box, on a white card with row lines. */
    const SECRET_BOX = { x: 230, y: 103, w: 90, h: 14 };
    const ERASE = { x: 226, y: 101, w: 98, h: 18 };
    const card = (withSecret: boolean): Pic => {
      const p = blank(TW, TH, [255, 255, 255, 255]);
      // Row lines away from the word; one through the erased box, which the fill must carry across.
      for (const y of [30, 90, 112, 150, 210]) rect(p, 0, y, TW, 1, [205, 210, 218, 255]);
      const m = new Mask4(TW, TH);
      glyphs(m, "HELLO", 40 * 4, 64 * 4, 64, 6);
      m.paintOn(p, [26, 32, 44, 255]);
      if (withSecret) {
        const n = blank(TW, TH, [0, 0, 0, 255]);
        noise(n, 11, [90, 90, 90, 255], 120);
        for (let y = SECRET_BOX.y; y < SECRET_BOX.y + SECRET_BOX.h; y++) for (let x = SECRET_BOX.x; x < SECRET_BOX.x + SECRET_BOX.w; x++) p.data.set(n.data.subarray((y * TW + x) * 4, (y * TW + x) * 4 + 4), (y * TW + x) * 4);
      }
      return p;
    };
    const pngOf = (p: Pic) => {
      const raw = Buffer.alloc((TW * 4 + 1) * TH);
      for (let y = 0; y < TH; y++) raw.set(p.data.subarray(y * TW * 4, (y + 1) * TW * 4), y * (TW * 4 + 1) + 1);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(TW, 0);
      ihdr.writeUInt32BE(TH, 4);
      ihdr[8] = 8;
      ihdr[9] = 6;
      return new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
    };
    const clean = card(false);
    // What the engine fills on the whole picture, here in Node: the browser's fill must be these very bytes.
    const want = eraseWithStats(card(true), ERASE, "lines").patch;
    expect(want.reason).toBe("ok");
    try {
      await seedAccount(deps, { admin: true });
      const a = await seedAccount(deps);
      const made = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), "a headless test browser", null);
      const file = pngOf(card(true));
      const created = await send(deps, "POST", "/api/v1/media", { token: a.token, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: file.length, width: TW, height: TH, title: "Touch" }), headers: { "content-type": "application/json" } });
      expect(created.status, created.text).toBe(201);
      const id = created.json.id as string;
      expect((await send(deps, "PUT", `/api/v1/media/${id}/parts/0`, { token: a.token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
      const link = (await send(deps, "POST", `/api/v1/media/${id}/commit`, { token: a.token })).json.link_id as string;

      // The page's policy is the one it had: no worker-src, no blob: or data:, the editor's own script named in script-src.
      const pageAnswer = await send(deps, "GET", `/images/${id}/edit`, { origin: site });
      const policy = pageAnswer.headers.get("content-security-policy") ?? "";
      report.policy = policy;
      expect(policy).not.toMatch(/worker-src|child-src|blob:|data:|unsafe-/);

      await page.setCookie(SESSION_COOKIE, made!.secret, site);
      if (page.setViewport !== undefined) await page.setViewport(1440, 900);
      await page.navigate(`${site}/images/${id}/edit`);
      const ready = () => page.evaluate<boolean>(`!document.getElementById("ie").hidden && !document.getElementById("ie-save").disabled`);
      for (let i = 0; i < 200 && !(await ready()); i++) await wait(100);
      expect(await ready()).toBe(true);
      await page.evaluate(PAGE_TOOLS);
      // Every policy violation the page meets is kept (the worker must start under the policy as it is).
      await page.evaluate(`(window.__violations = [], document.addEventListener("securitypolicyviolation", (e) => window.__violations.push(e.violatedDirective + " " + e.blockedURI)), true)`);
      const ev = <T,>(s: string) => page.evaluate<T>(s);
      const msg = () => ev<string>(`__msg()`);
      const veils = () => ev<number>(`[...document.getElementById("ie-chrome").querySelectorAll("rect")].filter((r) => r.getAttribute("fill") === "#77737f").length`);
      const until = async (what: string, ok: () => Promise<boolean>) => {
        for (let i = 0; i < 300 && !(await ok()); i++) await wait(50);
        expect(await ok(), what).toBe(true);
      };
      /** The canvas's pixels in the engine's patch, against the engine's own bytes: the count that differ. */
      const offPatch = async () => {
        const px = await ev<number[]>(`Array.from(document.getElementById("ie-pic").getContext("2d").getImageData(${want.x}, ${want.y}, ${want.w}, ${want.h}).data)`);
        return px.filter((v, i) => v !== want.data[i]).length;
      };
      /** The canvas's pixels in a box, against the clean picture: the largest difference in any channel. */
      const diffFromClean = async (b: { x: number; y: number; w: number; h: number }) => {
        const px = await ev<number[]>(`Array.from(document.getElementById("ie-pic").getContext("2d").getImageData(${b.x}, ${b.y}, ${b.w}, ${b.h}).data)`);
        let most = 0;
        for (let y = 0; y < b.h; y++) for (let x = 0; x < b.w; x++) for (let k = 0; k < 3; k++) most = Math.max(most, Math.abs(px[(y * b.w + x) * 4 + k] - clean.data[((b.y + y) * TW + b.x + x) * 4 + k]));
        return most;
      };

      // The rail fits at 900 pixels high, the Touch up group last; X and I choose the two tools, each saying what it does.
      report.rail = await ev(`(() => { const r = document.getElementById("ie-rail"); return { fits: r.scrollHeight <= r.clientHeight, height: r.clientHeight, last: [...r.querySelectorAll(".ie-gh")].pop().textContent }; })()`);
      expect(report.rail).toMatchObject({ fits: true, last: "Touch up" });
      await ev(`(document.getElementById("ie-pic").focus(), __key("x"), true)`);
      expect((await ev<{ pressed: string[] }>(`__state()`)).pressed).toEqual(["erase"]);
      expect(await msg()).toMatch(/– Drag over something to remove it\. The gap is filled from what is around it\.$/);

      // Erase: the box is made at once and filled in the worker (a neutral veil until then), then said.
      const veiled = await ev<number>(`(__drag(${ERASE.x}, ${ERASE.y}, ${ERASE.x + ERASE.w}, ${ERASE.y + ERASE.h}), [...document.getElementById("ie-chrome").querySelectorAll("rect")].filter((r) => r.getAttribute("fill") === "#77737f").length)`);
      report.veiledAtOnce = veiled;
      await until("the erase filled", async () => (await veils()) === 0 && /Erased\./.test(await msg()));
      expect(await msg()).toMatch(/– Erased\. The gap is filled from what is around it\. Press Delete to bring it back\.$/);
      report.afterErase = { offPatch: await offPatch(), fromClean: await diffFromClean(ERASE) };
      expect(report.afterErase).toMatchObject({ offPatch: 0 });
      // Moved away, the secret is back on screen; Undo puts the erase back where it was, filled again from what was kept.
      await ev(`(__key("v"), true)`);
      await ev(`(__drag(${ERASE.x + 40}, ${ERASE.y + 9}, ${ERASE.x + 40}, ${ERASE.y + 9 + 60}), true)`);
      await until("moved and filled", async () => (await veils()) === 0);
      expect(await diffFromClean(SECRET_BOX)).toBeGreaterThan(20);
      await ev(`(__key("z", { ctrlKey: true }), true)`);
      await until("undone and filled", async () => (await veils()) === 0);
      expect(await offPatch()).toBe(0);

      // Replace text in this release (REPLACE_TEXT_OFFERED): not offered, it has no button, I chooses nothing,
      // and a frame dragged after pressing it reads nothing. Offered, its steps below run as they did.
      const retextShown = await ev<boolean>(`!!document.querySelector("#ie-rail [data-tool=retext]")`);
      expect(retextShown).toBe(REPLACE_TEXT_OFFERED);
      if (!REPLACE_TEXT_OFFERED) {
        const before = await ev<{ pressed: string[] }>(`(__key("Escape"), __state())`);
        await ev(`(__key("i"), __key("I"), true)`);
        report.retextKey = await ev(`({ pressed: __state().pressed, msg: __msg(), controls: document.querySelectorAll(".ie-font, .ie-keep, .ie-c-bold, .ie-textwrap").length })`);
        expect(report.retextKey).toMatchObject({ pressed: before.pressed, controls: 0 });
        expect((report.retextKey as { msg: string }).msg).not.toMatch(/Replace|Type the new text/);
      }
      if (REPLACE_TEXT_OFFERED) {
      // A new Replace text's box open and Delete pressed: nothing is made, nothing to undo back to.
      await ev(`(__key("Escape"), __key("i"), true)`);
      const undoBefore = (await ev<{ undo: boolean }>(`__state()`)).undo;
      await ev(`(__drag(36, 42, 132, 70), true)`);
      await until("the text box", async () => ev<boolean>(`!document.getElementById("ie-textpop").hidden`));
      await ev(`(document.querySelector(".ie-toolbar [data-act=delete]").click(), true)`);
      report.deletedWhileTyping = await ev(`({ open: !document.getElementById("ie-textpop").hidden, msg: __msg(), undo: !document.getElementById("ie-undo").disabled, veils: [...document.getElementById("ie-chrome").querySelectorAll("rect")].filter((r) => r.getAttribute("fill") === "#77737f").length })`);
      expect(report.deletedWhileTyping).toMatchObject({ open: false, undo: undoBefore, veils: 0 });
      expect((report.deletedWhileTyping as { msg: string }).msg).toMatch(/– Cancelled\. Nothing changed\.$/);

      // Replace text: a frame over HELLO; its old text is read, its area erased, the box opens with the guesses in the toolbar.
      await ev(`(__drag(36, 42, 132, 70), true)`);
      await until("the text box", async () => ev<boolean>(`!document.getElementById("ie-textpop").hidden`));
      report.retext = await ev(`({ placeholder: document.getElementById("ie-text-in").placeholder, keys: document.getElementById("ie-text-keys").textContent, font: document.querySelector(".ie-toolbar .ie-font").value, keep: document.querySelector(".ie-toolbar .ie-keep").value, size: document.querySelector(".ie-toolbar .ie-dv[data-prop=size]").value, textwrap: !document.querySelector(".ie-toolbar .ie-textwrap").hidden, msg: __msg() })`);
      expect(report.retext).toMatchObject({ placeholder: "Type the new text", keys: "Enter places it · Esc cancels", font: "interface", keep: "left", textwrap: true });
      expect((report.retext as { msg: string }).msg).toMatch(/– Type the new text\. Size, colour and weight are guessed from the old text: change them in the toolbar if they look wrong\.$/);
      await ev(`(__type("TILE"), true)`);
      await until("placed and filled", async () => (await veils()) === 0 && /Text replaced\./.test(await msg()));
      expect(await msg()).toMatch(/– Text replaced\. Double-click it to change the words; drag it to move it\.$/);
      }

      // Save: the dialog says what cannot come back and that the file notes it; the saved file carries the note,
      // and in it nothing of the secret is left: the erased box is the clean picture's.
      await ev(`(document.getElementById("ie-save").click(), true)`);
      report.dialog = await ev(`({ caution: document.getElementById("ie-dialog-caution").hidden ? null : document.getElementById("ie-dialog-caution").textContent, note: document.getElementById("ie-dialog-note").hidden ? null : document.getElementById("ie-dialog-note").textContent, other: document.getElementById("ie-dialog-new").hidden })`);
      expect(report.dialog).toEqual({ caution: "What you erased or replaced cannot be brought back once saved.", note: "The saved file notes that it was touched up.", other: false });
      await ev(`(document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let saved = "";
      for (let i = 0; i < 300; i++) {
        saved = await msg();
        if (/The image is replaced\.|Nothing was|nothing was/.test(saved)) break;
        await wait(100);
      }
      expect(saved).toMatch(/– The image is replaced\.$/);
      const png = (await send(deps, "GET", `/i/${link}.png`)).bytes;
      writeFileSync(join(OUT, `touched-${BROWSER}.png`), png);
      expect(noteOf(png)).toBe(TOUCH_NOTE);
      const pic = decodePng(png);
      let off = 0;
      for (let y = 0; y < want.h; y++) for (let x = 0; x < want.w * 4; x++) if (pic.rgba[((want.y + y) * TW + want.x) * 4 + x] !== want.data[y * want.w * 4 + x]) off++;
      report.savedOffPatch = off;
      expect(off).toBe(0);
      // With Replace text: the old word is gone from where it was and new text is there (dark pixels in the line, not HELLO's).
      let changed = 0;
      for (let y = 46; y < 66; y++) for (let x = 38; x < 130; x++) if (Math.abs(pic.rgba[(y * TW + x) * 4] - clean.data[(y * TW + x) * 4]) > 60) changed++;
      report.textChanged = changed;
      if (REPLACE_TEXT_OFFERED) expect(changed).toBeGreaterThan(40);
      else expect(changed).toBe(0);

      // A JPEG: erase again, save as JPEG; the note is a comment segment, and the browser decodes the file to the
      // same pixels with or without it (its picture data is untouched).
      await ev(`(__key("x"), __drag(300, 150, 360, 170), true)`);
      await until("filled again", async () => (await veils()) === 0 && /Erased\./.test(await msg()));
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog input[name=ie-fmt][value=jpg]").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      for (let i = 0; i < 300; i++) {
        saved = await msg();
        if (/The image is replaced\.|Nothing was|nothing was/.test(saved)) break;
        await wait(100);
      }
      expect(saved).toMatch(/– The image is replaced\.$/);
      const jpg = (await send(deps, "GET", `/i/${link}.jpg`)).bytes;
      expect(noteOf(jpg)).toBe(TOUCH_NOTE);
      expect(jpegSize(jpg)).toEqual({ width: TW, height: TH });
      // The file without its comment segment.
      let at = 2;
      while (jpg[at + 1] !== 0xfe) at += 2 + ((jpg[at + 2] << 8) | jpg[at + 3]);
      const bare = Buffer.concat([Buffer.from(jpg.subarray(0, at)), Buffer.from(jpg.subarray(at + 2 + ((jpg[at + 2] << 8) | jpg[at + 3])))]);
      const decode = (b: Uint8Array) => `(async () => { const bm = await createImageBitmap(new Blob([Uint8Array.from(atob("${Buffer.from(b).toString("base64")}"), (c) => c.charCodeAt(0))], { type: "image/jpeg" })); const c = new OffscreenCanvas(bm.width, bm.height); const x = c.getContext("2d"); x.drawImage(bm, 0, 0); const d = x.getImageData(0, 0, bm.width, bm.height).data; let h = 0; for (let i = 0; i < d.length; i++) h = (h * 31 + d[i]) | 0; return h; })()`;
      const [withNoteHash, bareHash] = [await ev<number>(decode(jpg)), await ev<number>(decode(bare))];
      expect(withNoteHash).toBe(bareHash);
      // And no policy was broken on the way, the worker's start included.
      report.violations = await ev(`window.__violations`);
      expect(report.violations).toEqual([]);
    } finally {
      writeFileSync(join(OUT, `report-touch-${BROWSER}.json`), JSON.stringify(report, null, 2));
      await page.close();
      server.close();
    }
  }, 300_000);

  it("touches up at the engine's cap (Plan 21): the page keeps drawing while the worker fills, and Save waits for the fill", async () => {
    mkdirSync(OUT, { recursive: true });
    const report: Record<string, unknown> = { browser: BROWSER };
    const { deps } = await makeDeps();
    const server = serve({ fetch: (req) => app.fetch(req), hostname: "127.0.0.1", port: 0 });
    await new Promise<void>((r) => server.once("listening", () => r()));
    const port = (server.address() as AddressInfo).port;
    const site = `http://localhost:${port}`;
    deps.config = { ...deps.config, siteHost: `localhost:${port}` };
    const app = createApp(deps);
    const page = await launch(BROWSER!);
    const S = 1000;
    try {
      await seedAccount(deps, { admin: true });
      const a = await seedAccount(deps);
      const made = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), "a headless test browser", null);
      // A checkerboard of two colours of equal brightness with two lines crossing it: the engine's slowest known case (SPEC.md 10).
      const raw = Buffer.alloc((S * 3 + 1) * S);
      for (let y = 0; y < S; y++) for (let x = 0; x < S; x++) raw.set(y === 500 ? [200, 30, 30] : x === 500 ? [30, 30, 200] : (x + y) % 2 === 0 ? [120, 120, 120] : [100, 133, 110], y * (S * 3 + 1) + 1 + x * 3);
      const ihdr = Buffer.alloc(13);
      ihdr.writeUInt32BE(S, 0);
      ihdr.writeUInt32BE(S, 4);
      ihdr[8] = 8;
      ihdr[9] = 2;
      const file = new Uint8Array(Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", deflateSync(raw)), chunk("IEND", Buffer.alloc(0))]));
      const created = await send(deps, "POST", "/api/v1/media", { token: a.token, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: file.length, width: S, height: S, title: "Cap" }), headers: { "content-type": "application/json" } });
      expect(created.status, created.text).toBe(201);
      const id = created.json.id as string;
      expect((await send(deps, "PUT", `/api/v1/media/${id}/parts/0`, { token: a.token, body: file as NonNullable<RequestInit["body"]> })).status).toBe(204);
      const link = (await send(deps, "POST", `/api/v1/media/${id}/commit`, { token: a.token })).json.link_id as string;
      await page.setCookie(SESSION_COOKIE, made!.secret, site);
      if (page.setViewport !== undefined) await page.setViewport(1440, 900);
      await page.navigate(`${site}/images/${id}/edit`);
      const ready = () => page.evaluate<boolean>(`!document.getElementById("ie").hidden && !document.getElementById("ie-save").disabled`);
      for (let i = 0; i < 200 && !(await ready()); i++) await wait(100);
      expect(await ready()).toBe(true);
      await page.evaluate(PAGE_TOOLS);
      const ev = <T,>(s: string) => page.evaluate<T>(s);
      // Frames drawn while the fill is made: none could be if the engine ran on the page's own thread.
      await ev(`(window.__frames = 0, window.__count = () => { window.__frames++; requestAnimationFrame(window.__count); }, requestAnimationFrame(window.__count), true)`);
      const t0 = Date.now();
      await ev(`(__key("x"), __drag(6, 6, 994, 994), window.__frames = 0, true)`);
      // Save at once, the fill still being made: the dialog stays, the status line says why, and Cancel ends the wait with nothing saved.
      report.waiting = await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), { msg: __msg(), open: !document.getElementById("ie-dialog").hidden, replaceOff: document.querySelector("#ie-dialog [data-save=replace]").disabled })`);
      expect(report.waiting).toMatchObject({ open: true, replaceOff: true });
      expect((report.waiting as { msg: string }).msg).toMatch(/– Finishing the touch-ups before saving…$/);
      await ev(`(document.querySelector("#ie-dialog [data-save=cancel]").click(), true)`);
      await wait(1500);
      const afterCancel = await ev<{ open: boolean; msg: string }>(`({ open: !document.getElementById("ie-dialog").hidden, msg: __msg() })`);
      expect(afterCancel.open).toBe(false);
      expect(afterCancel.msg).not.toMatch(/replaced|Saving/);
      expect((await send(deps, "GET", `/api/v1/media/${id}`, { token: a.token })).json.last_replace ?? null).toBeNull();
      // Saved again: it waits, if it must, then saves.
      await ev(`(document.getElementById("ie-save").click(), document.querySelector("#ie-dialog [data-save=replace]").click(), true)`);
      let saved = "";
      for (let i = 0; i < 1200; i++) {
        saved = await ev<string>(`__msg()`);
        if (/The image is replaced\.|Nothing was|nothing was/.test(saved)) break;
        await wait(100);
      }
      report.ms = Date.now() - t0;
      report.frames = await ev(`window.__frames`);
      expect(saved).toMatch(/– The image is replaced\.$/);
      expect(report.frames as number).toBeGreaterThan(10);
      const pic = decodePng((await send(deps, "GET", `/i/${link}.png`)).bytes);
      expect(noteOf((await send(deps, "GET", `/i/${link}.png`)).bytes)).toBe(TOUCH_NOTE);
      // The box was erased: the checkerboard and the lines' crossing are gone inside it, not saved as they were.
      let same = 0;
      for (let y = 300; y < 700; y += 7) for (let x = 300; x < 700; x += 7) if (pic.rgba[(y * S + x) * 4 + 1] === ((x + y) % 2 === 0 ? 120 : 133)) same++;
      report.unchangedSamples = same;
      expect(same).toBeLessThan(200);
    } finally {
      writeFileSync(join(OUT, `report-touch-cap-${BROWSER}.json`), JSON.stringify(report, null, 2));
      await page.close();
      server.close();
    }
  }, 300_000);
});
