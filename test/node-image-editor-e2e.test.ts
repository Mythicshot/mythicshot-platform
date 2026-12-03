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

const BROWSER = process.env.IMAGE_E2E as BrowserName | undefined;
const LAB = join(process.env.DP_TEST_REAL_TMPDIR ?? tmpdir(), "dp-i1-lab");
const OUT = join(LAB, "e2e");
const W = 800;
const H = 500;
/** The secret: one-pixel black and white columns in this box, which no hiding may leave readable. */
const SECRET = { x: 560, y: 340, w: 200, h: 120 };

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
      // Arrow (A): only its two end handles, no outline.
      await ev(`(__key("a"), __drag(360, 260, 480, 150), true)`);
      await frame();
      expect((await ev<{ handles: number }>(`__state()`)).handles).toBe(4);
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
      expect(await ev(`__state()`)).toMatchObject({ pressed: ["arrow"], handles: 4 });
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
});
