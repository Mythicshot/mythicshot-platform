// The image editor page (src/dash/image-editor.ts, src/dash/image-editor-routes.ts, card I1), on both
// targets: where it answers, its headers and its policy, that its answer is the same fixed text for
// every item id and costs no database or storage call, its four static files served through the
// app's static files by their hashed names (the Node build's module and Cloudflare's ASSETS binding,
// never the Worker's own script), its words and the mockup's frame, that its document and script make
// no markup of data, the Save decisions that need no page (src/image/save-rules.ts), and the Images
// page's Edit link.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { ANNOTATION_FONT_PATH, ANNOTATION_LICENCE_PATH, IMAGE_FILES, IMAGE_SCRIPT_PATH, IMAGE_STYLE_PATH } from "../src/image/assets.ts";
import { IMAGE_WORDS, imageEditorCsp, imageEditorHtml } from "../src/dash/image-editor.ts";
import { MAKE_FAILED, NEW_RESTRICTED_TOO_LARGE, SEND_FAILED, TEXT, TOOL_HINT, TOOL_LABEL, TOUCH_WORDS, notYet } from "../src/image/words.ts";
import { Leftover, PREVIEW_MAX_BYTES, PREVIEW_MAX_SIDE, imageType, maxBytesFor, previewSize, saveEncodings } from "../src/image/save-rules.ts";
import { readSource, sourceNow, stillSource } from "../src/source-now.ts";
import { toolsFor } from "../src/draw/tools.ts";

/** Every tool, Replace text included: the page as it is with Replace text offered (kept for when it is again). */
const TOOLS = toolsFor(true);
import { IMAGES_JS } from "../src/dash/media.ts";
import { DEFAULT_MEDIA_LIMITS, PART_BYTES, PREVIEW_RULE } from "../src/media.ts";
import { RESTRICTED_SERVED_PARTS } from "../src/limits.ts";
import type { Hosts } from "../src/hosts.ts";
import { SESSION_COOKIE, createSignInCode, redeemSignInCode } from "../src/sessions.ts";
import { png, send } from "./bundle.ts";
import { expectNoForbiddenApis, expectPageShape, withoutSourceLine } from "./dash-checks.ts";
import { FakeDocument, textNodes } from "./pages-dom.ts";

const HOSTS: Hosts = { tours: "tours.example.com", app: "app.example.com" };
const TOURS = "https://tours.example.com";
const APP = "https://app.example.com";
const NOT_FOUND = '{"error":"not_found"}';
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const BASE_POLICY = "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TIGHT = `default-src 'none'; img-src https://app.example.com/dash/mark.svg https://app.example.com/dash/wordmark-dark.png https://app.example.com/dash/wordmark-light.png https://app.example.com/favicon.svg https://app.example.com/favicon.ico; style-src https://app.example.com/dash/dash.css https://app.example.com${IMAGE_STYLE_PATH}; font-src https://app.example.com/fonts/ https://app.example.com${ANNOTATION_FONT_PATH}; script-src https://app.example.com/dash/theme.js https://app.example.com/dash/dash.js https://app.example.com${IMAGE_SCRIPT_PATH} https://app.example.com/dash/billing.js; connect-src https://app.example.com/api/v1/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const OTHER_HEADERS = { "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-opener-policy": "same-origin" };
const ACCOUNT_CSP = "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const ID = (c: string) => `med_${c.repeat(24)}`;
const FILES: [string, string][] = [
  [IMAGE_SCRIPT_PATH, "text/javascript; charset=utf-8"],
  [IMAGE_STYLE_PATH, "text/css; charset=utf-8"],
  [ANNOTATION_FONT_PATH, "font/ttf"],
  [ANNOTATION_LICENCE_PATH, "text/plain; charset=utf-8"],
];
const hex = (b: ArrayBuffer) => [...new Uint8Array(b)].map((x) => x.toString(16).padStart(2, "0")).join("");

describe("the image editor page: where and how it answers", () => {
  it("answers one fixed document for any item id of the API's shape, with the dashboard's headers, its own policy and no database or storage call", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const r = await send(deps, "GET", `/images/${ID("a")}/edit`, { origin: APP });
    expect(r.status).toBe(200);
    expect(Object.fromEntries(r.headers.entries())).toEqual({ ...OTHER_HEADERS, "content-security-policy": TIGHT, "content-type": "text/html; charset=utf-8" });
    expect(r.calls).toBe(0);
    expect(withoutSourceLine(r.text)).toContain(`<script src="${IMAGE_SCRIPT_PATH}" defer></script>`);
    expect(r.text).toContain(`<link rel="stylesheet" href="${IMAGE_STYLE_PATH}">`);
    // The site's own limits, the only setting in it: the image limit and the restricted one.
    expect(r.text).toContain(`data-max-bytes="${DEFAULT_MEDIA_LIMITS.imageMaxBytes}" data-restricted-max-bytes="${RESTRICTED_SERVED_PARTS * PART_BYTES}"`);
    // A site's own image limit is the one it carries.
    const small = await makeDeps({ hosts: HOSTS, mediaImageMaxBytes: 3_000_000 });
    expect((await send(small.deps, "GET", `/images/${ID("a")}/edit`, { origin: APP })).text).toContain('data-max-bytes="3000000"');
  });

  it("serves its four files by their hashed names from the app's static files, with the dashboard's headers; any other name is the app's 404", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    expect(Object.keys(IMAGE_FILES).sort()).toEqual(FILES.map(([p]) => p).sort());
    for (const [path, type] of FILES) {
      const f = await send(deps, "GET", path, { origin: APP });
      expect(f.status, path).toBe(200);
      // Named by their content and holding no one's data, they may be kept for good; nothing else of the page is.
      expect(Object.fromEntries(f.headers.entries()), path).toEqual({ ...OTHER_HEADERS, "cache-control": "public, max-age=31536000, immutable", "content-security-policy": ACCOUNT_CSP, "content-type": type });
      // One call: the static file's read (on Cloudflare a fetch of the ASSETS binding); no database or store call.
      expect(f.calls, path).toBe(1);
      expect(f.bytes.length, path).toBe(IMAGE_FILES[path].bytes);
      const digest = hex(await crypto.subtle.digest("SHA-256", f.bytes));
      expect(digest, path).toBe(IMAGE_FILES[path].sha256);
      expect(path, path).toContain(`.${digest.slice(0, 16)}.`);
    }
    const wrong = ["/dash/image-editor.0123456789abcdef.js", "/dash/image-editor.js", `${IMAGE_SCRIPT_PATH}x`, IMAGE_SCRIPT_PATH.toUpperCase(), "/dash/annotation.0123456789abcdef.ttf", "/dash/annotation-licence.0123456789abcdef.txt", IMAGE_STYLE_PATH.replace(".css", ".js")];
    for (const path of wrong) {
      const r = await send(deps, "GET", path, { origin: APP });
      expect([r.status, r.text], path).toEqual([404, NOT_FOUND]);
      // Another build's hash costs no read of the static files.
      expect(r.calls, path).toBe(0);
    }
    // A site whose deps carry no static files serves none of them.
    const { statics: _s, ...bare } = deps;
    expect((await send(bare, "GET", IMAGE_SCRIPT_PATH, { origin: APP })).status).toBe(404);
  });

  it("is the same answer, byte for byte, for the caller's own image, another workspace's image and an id that never existed, signed in or not", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    const b = await seedAccount(deps);
    const made = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), BROWSER, null);
    const cookie = `${SESSION_COOKIE}=${made!.secret}`;
    const share = async (token: string) => {
      const c = await send(deps, "POST", "/api/v1/media", { origin: APP, token, body: JSON.stringify({ kind: "image", content_type: "image/png", bytes: 5000, width: 64, height: 48, title: "<b>Customers & co</b>" }), headers: { "content-type": "application/json" } });
      await send(deps, "PUT", `/api/v1/media/${c.json.id}/parts/0`, { origin: APP, token, body: png(64, 48, 5000) as NonNullable<RequestInit["body"]> });
      await send(deps, "POST", `/api/v1/media/${c.json.id}/commit`, { origin: APP, token });
      return c.json.id as string;
    };
    const mine = await share(a.token);
    const theirs = await share(b.token);
    const seen = new Set<string>();
    for (const id of [mine, theirs, ID("f")]) {
      for (const headers of [{ cookie }, {}] as Record<string, string>[]) {
        const r = await send(deps, "GET", `/images/${id}/edit`, { origin: APP, headers });
        expect([r.status, r.calls]).toEqual([200, 0]);
        seen.add(JSON.stringify([r.text, [...r.headers.entries()].sort()]));
      }
    }
    expect(seen.size).toBe(1);
    const one = [...seen][0];
    for (const id of [mine, theirs]) expect(one).not.toContain(id);
    expect(one).not.toContain("Customers");
  });

  it("an id of another shape, or another path under the item, is the app's own 404; it lives on the app address only", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    for (const path of ["/images/med_abc/edit", `/images/${ID("A")}/edit`, `/images/${ID("a")}x/edit`, "/images/%3Cscript%3E/edit", `/images/${ID("a")}/edit/more`, `/images/tour_${"a".repeat(24)}/edit`]) {
      const r = await send(deps, "GET", path, { origin: APP });
      expect([r.status, r.text], path).toEqual([404, NOT_FOUND]);
    }
    const path = `/images/${ID("b")}/edit`;
    expect((await send(deps, "GET", path, { origin: TOURS })).status).toBe(404);
    for (const [file] of FILES) expect((await send(deps, "GET", file, { origin: TOURS })).status, file).toBe(404);
    const one = await makeDeps();
    const r = await send(one.deps, "GET", path);
    expect([r.status, r.headers.get("content-security-policy")]).toEqual([200, BASE_POLICY]);
  });
});

describe("the image editor page: its policy", () => {
  it("is the clip editor's without the worker and the media, with its own hashed files and the annotation font", () => {
    expect(imageEditorCsp({ hosts: HOSTS })).toBe(TIGHT);
    expect(imageEditorCsp({ hosts: null, siteHost: "demo.example.org" })).toBe(TIGHT.replaceAll("https://app.example.com", "https://demo.example.org"));
    expect(imageEditorCsp({ hosts: null })).toBe(BASE_POLICY);
    expect(imageEditorCsp({ hosts: null, siteHost: "bad host<script>" })).toBe(BASE_POLICY);
    for (const policy of [TIGHT, BASE_POLICY]) {
      expect(policy).not.toMatch(/unsafe-|wasm|data:|blob:|\*|frame-src|worker-src|media-src|https?:\/\/(?!app\.example\.com)[a-z]/);
      expect(policy).toContain("frame-ancestors 'none'");
    }
    expect(TIGHT.split("; ").find((d) => d.startsWith("connect-src "))).toBe("connect-src https://app.example.com/api/v1/");
  });
});

describe("the image editor page in this release: Replace text not offered (14 Dec 2026)", () => {
  const html = imageEditorHtml({ maxBytes: 10_485_760, restrictedMaxBytes: 70_000_000 });
  const doc = new FakeDocument(html);

  it("has no Replace text button, control or word: the Touch up group holds Erase alone, with its own control", () => {
    const tools = doc.root.all().filter((e) => e.tagName === "button" && e.hasAttribute("data-tool")).map((b) => b.getAttribute("data-tool"));
    expect(tools).not.toContain("retext");
    expect(tools.slice(-1)).toEqual(["erase"]);
    expect(html).not.toMatch(/ie-font|ie-keep|ie-c-bold|ie-textwrap|data-tool="retext"/);
    const texts = textNodes(doc.body).map((t) => t.trim());
    // (Its bold toggle's "B" is left out by the markup check above: Obfuscate's key letter is a "B" too.)
    for (const word of ["Replace text", "Typeface", "Interface", "Serif", "Monospace", "Bold", "Keep in place", "Keep left edge", "Keep centre", "Keep right edge"]) expect(texts.some((t) => t.includes(word)), word).toBe(false);
    expect(html).not.toContain("Replace text");
    expect(html).not.toContain("Typeface");
    // Erase's own control stays.
    expect(doc.root.all().filter((e) => (e.className ?? "").split(" ").includes("ie-fillas"))).toHaveLength(2);
  });

  it("its script refuses a reading in the worker (the engine's text code is in it, never reached)", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const js = (await send(deps, "GET", IMAGE_SCRIPT_PATH, { origin: APP })).text;
    expect(js).toMatch(/\.job==="text"\?[\w$]+\(\):/);
    expect(js).toContain('"not offered"');
  });
});

describe("the image editor page with Replace text offered: its words and its markup", () => {
  const html = imageEditorHtml({ maxBytes: 10_485_760, restrictedMaxBytes: 70_000_000 }, { replaceText: true });
  const doc = new FakeDocument(html);

  it("is a dashboard page of the usual shape, its words those of the mockup and the pages it borrows from, nothing else", () => {
    expectPageShape(html, "image editor");
    const texts = textNodes(doc.body).filter((t) => t.trim() !== "").map((t) => t.trim());
    const allowed = new Set<string>([
      // The shared shell, with its account menu.
      "Mythicshot", "Images", "GIFs", "Tours", "Storage", "Connections", "Settings", "Account", "Admin", "Help", "Appearance", "System", "Light", "Dark", "Sign out", "This page needs JavaScript.",
      ...Object.values(IMAGE_WORDS), TEXT.groupDraw, TEXT.groupShapes, TEXT.groupMore, TEXT.groupTouch, TEXT.fitTo, ...TEXT.resizes, ...TEXT.effects, TEXT.hue, TEXT.opacity, TEXT.code,
      ...["25%", "50%", "75%", "100%", "150%", "200%", "400%"],
      // The rail's key letters, and the digits drawn in two icons (the Step tool's "1", Actual size's "1:1").
      ...TOOLS.map((t) => t.key).filter((k) => k !== ""), "1", "1:1",
    ]);
    for (const t of texts) expect(allowed.has(t), t).toBe(true);
    for (const word of ["← Images", "Save", "Properties", "This shape", "Fill", "Line width", "Text size", "Shadow", "Hide as", "Pixelate", "Blur", "Picture", "Resize", "Effects", "In this editor", "Zoom", "Draw", "Shapes", "More", "Save this image?", "Your browser makes the new picture and replaces the image. The link stays the same.", "What you hid cannot be brought back once saved.", "Save as a new image", "Download image", "Cancel", "Replace this image", "Format", "PNG", "JPEG", "quality", "Download image saves a copy on this computer. The image on the site stays as it is.", "Save as a new image leaves the original as it is, at its link.", "Enter done · Shift+Enter new line · Esc cancel", "Done", "The image editor needs a wider window. Make this window at least 1000 pixels wide to edit the image.",
      // Plan 21: the touch-up tools' words, from the approved mockup's new-wording.md.
      "Touch up", "Fill the gap by", "Follow lines", "Smooth only", "Typeface", "Interface", "Serif", "Monospace", "B", "Bold", "Keep in place", "Keep left edge", "Keep centre", "Keep right edge", "The saved file notes that it was touched up."]) {
      expect(texts, word).toContain(word);
    }
    expect(texts).not.toContain("Keep editing");
  });

  it("has the save dialog of mockup 2: the Format row, its lines, and one row of four real buttons in the mockup's order", () => {
    const dialog = doc.getElementById("ie-dialog")!;
    const buttons = dialog.all().filter((e) => e.tagName === "button");
    expect(buttons.map((b) => [b.getAttribute("type"), b.getAttribute("data-save"), b.textContent.trim()])).toEqual([
      ["button", "new", "Save as a new image"],
      ["button", "download", "Download image"],
      ["button", "cancel", "Cancel"],
      ["button", "replace", "Replace this image"],
    ]);
    // All four in one row, the primary last; the download icon before its label.
    expect(new Set(buttons.map((b) => b.parent))).toHaveProperty("size", 1);
    expect(buttons.map((b) => b.className)).toEqual(["ie-btn", "ie-btn ie-dlbtn", "ie-btn", "ie-btn ie-primary"]);
    const dl = html.slice(html.indexOf('data-save="download"'));
    expect(dl.indexOf("<svg")).toBeLessThan(dl.indexOf("Download image"));
    expect(dl).toContain('<path d="M5 55V95H95V55M50 5V70M25 45L50 70L75 45"></path>');
    // The Format row: PNG and JPEG radios in one group, the quality slider 40 to 100 starting at 90.
    const radios = dialog.all().filter((e) => e.tagName === "input" && e.getAttribute("type") === "radio");
    expect(radios.map((r) => [r.getAttribute("name"), r.getAttribute("value")])).toEqual([["ie-fmt", "png"], ["ie-fmt", "jpg"]]);
    // The radio group holds the two radios alone, labelled "Format"; the quality slider sits beside it, not in it.
    const groups = dialog.all().filter((e) => e.getAttribute("role") === "radiogroup");
    expect(groups).toHaveLength(1);
    expect(groups[0].all().filter((e) => e.tagName === "input").map((e) => e.getAttribute("type"))).toEqual(["radio", "radio"]);
    expect(doc.getElementById(groups[0].getAttribute("aria-labelledby")!)!.textContent).toBe("Format");
    const q = doc.getElementById("ie-quality")!;
    expect([q.getAttribute("type"), q.getAttribute("min"), q.getAttribute("max"), q.getAttribute("step"), q.getAttribute("value"), q.getAttribute("aria-label")]).toEqual(["range", "40", "100", "1", "90", "quality"]);
    expect(doc.getElementById("ie-dialog-download")!.textContent).toBe("Download image saves a copy on this computer. The image on the site stays as it is.");
    // The lines in the mockup's order: the text, the Format row, the caution, the other choice, the download line, then the buttons.
    const order = ['id="ie-dialog-text"', 'class="ie-fmt"', 'id="ie-dialog-caution"', 'id="ie-dialog-note"', 'id="ie-dialog-new"', 'id="ie-dialog-download"', 'data-save="new"', 'data-save="download"', 'data-save="cancel"', 'data-save="replace"'];
    for (let i = 1; i < order.length; i++) expect(html.indexOf(order[i - 1]), `${order[i - 1]} before ${order[i]}`).toBeLessThan(html.indexOf(order[i]));
  });

  it("has all seventeen tools in the rail, in the desktop's places and with its keys; all but Picture work (slice 2), Picture is dimmed and says Later", () => {
    const buttons = doc.root.all().filter((e) => e.tagName === "button" && e.hasAttribute("data-tool"));
    expect(buttons.map((b) => b.getAttribute("data-tool"))).toEqual(TOOLS.map((t) => t.id));
    for (const b of buttons) {
      const tool = TOOLS.find((t) => t.id === b.getAttribute("data-tool"))!;
      const label = tool.key !== "" ? `${TOOL_LABEL[tool.id]}  (${tool.key})` : TOOL_LABEL[tool.id];
      expect(b.getAttribute("aria-label"), tool.id).toBe(label);
      if (tool.makes !== null) {
        expect([b.getAttribute("title"), b.hasAttribute("aria-disabled"), b.className.includes("ie-later")], tool.id).toEqual([`${label}\n${TOOL_HINT[tool.id] ?? TEXT.dragHint}`, false, false]);
      } else {
        expect([b.getAttribute("title"), b.getAttribute("aria-disabled"), b.className.includes("ie-later")], tool.id).toEqual([TEXT.later, "true", true]);
      }
    }
    expect(buttons.filter((b) => b.className.includes("ie-later")).map((b) => b.getAttribute("data-tool"))).toEqual(["picture"]);
    // Plan 21: the group "Touch up" last, Erase and Replace text in one row under it.
    const touch = buttons.filter((b) => ["erase", "retext"].includes(b.getAttribute("data-tool")!));
    expect(touch.map((b) => b.getAttribute("aria-label"))).toEqual(["Erase tool  (X)", "Replace text tool  (I)"]);
    expect(touch[0].parent).toBe(touch[1].parent);
    const rail = doc.getElementById("ie-rail")!;
    const headings = rail.all().filter((e) => e.className === "ie-gh").map((e) => e.textContent);
    expect(headings).toEqual(["Draw", "Shapes", "More", "Touch up"]);
    expect(rail.all().filter((e) => e.className === "ie-rrow").pop()).toBe(touch[0].parent);
    // The toolbar's buttons the desktop has and this slice does not, dimmed and saying Later.
    const later = doc.root.all().filter((e) => e.tagName === "button" && e.getAttribute("aria-disabled") === "true" && !e.hasAttribute("data-tool")).map((e) => e.getAttribute("aria-label") ?? e.textContent);
    // Out of the Tab order, still read by assistive technology (they keep their labels and say they are unavailable).
    for (const e of doc.root.all().filter((e) => e.tagName === "button" && e.getAttribute("aria-disabled") === "true")) expect(e.getAttribute("tabindex"), e.getAttribute("aria-label") ?? e.textContent).toBe("-1");
    expect(later).toEqual(["Save as…", "Copy the selected annotation, or the image  (Ctrl+C)", "Send to…", "Open captures folder", "Effects (flatten annotations into the image)", ...TEXT.resizes, ...TEXT.effects]);
  });

  it("has the touch-up controls of the approved mockup in the toolbar and the Properties panel, hidden until a touch-up tool or object is chosen", () => {
    const byClass = (c: string) => doc.root.all().filter((e) => (e.className ?? "").split(" ").includes(c));
    // Each control twice (toolbar, panel), labelled; their rows hidden in the fixed document.
    for (const [cls, label, values] of [
      ["ie-fillas", "Fill the gap by", ["lines", "smooth"]],
      ["ie-font", "Typeface", ["interface", "serif", "mono"]],
      ["ie-keep", "Keep in place", ["left", "centre", "right"]],
    ] as const) {
      const selects = byClass(cls);
      expect(selects.map((e) => [e.tagName, e.getAttribute("aria-label")]), cls).toEqual([["select", label], ["select", label]]);
      for (const sel of selects) expect(sel.all().filter((o) => o.tagName === "option").map((o) => o.getAttribute("value")), cls).toEqual([...values]);
    }
    expect(byClass("ie-fillas")[0].all().map((o) => o.textContent)).toEqual(["Follow lines", "Smooth only"]);
    expect(byClass("ie-font")[0].all().map((o) => o.textContent)).toEqual(["Interface", "Serif", "Monospace"]);
    expect(byClass("ie-keep")[0].all().map((o) => o.textContent)).toEqual(["Keep left edge", "Keep centre", "Keep right edge"]);
    expect(byClass("ie-fillas")[0].getAttribute("title")).toBe("Fill the gap by: following lines and edges that cross it, or a smooth blend only");
    expect(byClass("ie-font")[0].getAttribute("title")).toBe("Typeface. The old one cannot be known for sure: pick the closest.");
    expect(byClass("ie-keep")[0].getAttribute("title")).toBe("Which side of the old text the new text keeps");
    const bold = byClass("ie-c-bold");
    expect(bold.map((e) => [e.tagName, e.getAttribute("type"), e.getAttribute("aria-label") ?? null])).toEqual([["button", "button", "Bold"], ["input", "checkbox", null]]);
    expect(bold[0].textContent).toBe("B");
    for (const w of [...byClass("ie-fillwrap"), ...byClass("ie-textwrap")]) expect(w.hasAttribute("hidden"), w.className).toBe(true);
    expect(byClass("ie-fillwrap")).toHaveLength(2);
    expect(byClass("ie-textwrap").length).toBeGreaterThanOrEqual(2);
    // The save dialog's note, hidden until a touch-up is saved.
    expect([doc.getElementById("ie-dialog-note")!.textContent, doc.getElementById("ie-dialog-note")!.hasAttribute("hidden")]).toEqual(["The saved file notes that it was touched up.", true]);
    expect(doc.getElementById("ie-dialog-caution-text")!.textContent).toBe("What you hid cannot be brought back once saved.");
  });

  it("holds no data, no inline script or style, and links only to its own paths", () => {
    const page = withoutSourceLine(html);
    expect(page).not.toMatch(/<script(?![^>]*\bsrc=")/);
    expect(page).not.toMatch(/\sstyle=|\son[a-z]+=/i);
    for (const m of page.matchAll(/\s(?:href|src)="([^"]*)"/g)) expect(m[1], m[1]).toMatch(/^\/(?!\/)/);
  });

  it("its script makes no markup of anything, asks for nothing but this site's own paths, and shows only its listed words", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const js = (await send(deps, "GET", IMAGE_SCRIPT_PATH, { origin: APP })).text;
    const css = (await send(deps, "GET", IMAGE_STYLE_PATH, { origin: APP })).text;
    expectNoForbiddenApis(js, "image editor");
    // The browser's storage is reached once, for the remembered tool styles under their one key (src/image/remember.ts,
    // styles only, tested in test/image-remember.test.ts); no other storage, and no other use of it.
    expect([...js.matchAll(/localStorage/g)].length).toBe(1);
    expect(js).toMatch(/window\.localStorage\b/);
    expect(js).toContain('"image-editor:styles:v1"');
    expect(js.replace("window.localStorage", "")).not.toMatch(/\beval\(|new Function|setAttribute\("style"|\.cssText|document\.cookie|localStorage|sessionStorage|indexedDB|importScripts|XMLHttpRequest|WebAssembly|["'`](?:blob|data):/);
    // One worker (Plan 21: the touch-up engine off the main thread), made from this very script's own address
    // (document.currentScript), which the page's policy already allows as a script: no worker-src, no other file.
    expect([...js.matchAll(/new Worker\(/g)].length).toBe(1);
    expect(js).toMatch(/document\.currentScript/);
    expect([...js.matchAll(/https?:\/\/[^"'\s)]+/g)].map((m) => m[0])).toEqual(["http://www.w3.org/2000/svg"]);
    const decoded = js.replace(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})/g, (_m, x: string | undefined, u: string | undefined) => String.fromCharCode(parseInt(x ?? u ?? "0", 16)));
    const words = [...Object.values(TOUCH_WORDS), TEXT.cautionTouched, TEXT.cautionBoth, TEXT.cautionHid, TEXT.retextPlaceholder, TEXT.retextKeys, TEXT.saved, TEXT.unsaved, TEXT.notYet, TEXT.tooLarge, TEXT.reloadFailed, TEXT.untitled, TEXT.loading, TEXT.notFound, TEXT.reloaded, TEXT.unreadable, TEXT.saving, TEXT.replaced, TEXT.savedNew, TEXT.downloaded, ...Object.values(MAKE_FAILED), NEW_RESTRICTED_TOO_LARGE, ...Object.values(SEND_FAILED), ...Object.values(TOOL_LABEL)];
    for (const word of words) expect(decoded, word).toContain(word);
    // The stylesheet names only the annotation font's own address, and nothing outside this site.
    expect([...css.matchAll(/url\(([^)]*)\)/g)].map((m) => m[1].replace(/["']/g, ""))).toEqual([ANNOTATION_FONT_PATH]);
    expect(css).not.toMatch(/@import|https?:/);
  });
});

describe("the image editor's Save decisions", () => {
  it("edits an online image of the two types it writes back, nothing else", () => {
    const item = { id: ID("1"), kind: "image", content_type: "image/png", title: null, access: "public", width: 1, height: 1, bytes: 1 };
    expect(imageType(item)).toBe("png");
    expect(imageType({ ...item, content_type: "image/jpeg" })).toBe("jpg");
    expect(imageType({ ...item, content_type: "image/gif" })).toBeNull();
    expect(imageType({ ...item, kind: "clip", content_type: "video/mp4" })).toBeNull();
  });

  it("keeps the new picture within the image limit, and the restricted one too whenever the image is not public", () => {
    const limits = { max: 10_000_000, restricted: 4_000_000 };
    expect(maxBytesFor("public", limits)).toBe(10_000_000);
    expect(maxBytesFor("people", limits)).toBe(4_000_000);
    expect(maxBytesFor("me", { max: 3_000_000, restricted: 4_000_000 })).toBe(3_000_000);
  });

  it("tries the picture's own type first (a PNG lossless), then JPEG at falling quality, as the tour editor does", () => {
    expect(saveEncodings("png")).toEqual([{ type: "png" }, { type: "jpg", quality: 0.92 }, { type: "jpg", quality: 0.85 }, { type: "jpg", quality: 0.75 }, { type: "jpg", quality: 0.6 }]);
    expect(saveEncodings("jpg")[0]).toEqual({ type: "jpg", quality: 0.92 });
  });

  it("makes a preview within the site's preview rule, never enlarged", () => {
    expect([PREVIEW_MAX_SIDE, PREVIEW_MAX_BYTES]).toEqual([PREVIEW_RULE.maxSide, PREVIEW_RULE.maxBytes]);
    expect(previewSize(1600, 1000)).toEqual({ width: 512, height: 320 });
    expect(previewSize(300, 4000)).toEqual({ width: 38, height: 512 });
    expect(previewSize(200, 100)).toEqual({ width: 200, height: 100 });
  });
});

describe("the status line for what is not available yet", () => {
  it("names the tool or button without its key hint", () => {
    expect(notYet("Pen (freehand) tool")).toBe("Pen (freehand) tool is not available yet.");
    expect(notYet("Copy the selected annotation, or the image  (Ctrl+C)")).toBe("Copy the selected annotation, or the image is not available yet.");
    expect(notYet("Line tool  (L)")).toBe("Line tool is not available yet.");
    expect(notYet("Drop shadow")).toBe("Drop shadow is not available yet.");
  });
});

describe("Save as a new image, from the image as it is now", () => {
  it("is refused when the file changed since the page opened it, and is never more public than the image is now", () => {
    const opened = { last_replace: null };
    expect(sourceNow(opened, { last_replace: null, access: "public", title: "A" })).toEqual({ ok: true, access: "public", title: "A" });
    expect(sourceNow(opened, { last_replace: null, access: "people", title: "B" })).toEqual({ ok: true, access: "me", title: "B" });
    expect(sourceNow(opened, { last_replace: null, access: "me", title: null })).toEqual({ ok: true, access: "me", title: null });
    expect(sourceNow(opened, { last_replace: ID("5"), access: "public", title: "A" })).toEqual({ ok: false });
    expect(sourceNow({ last_replace: ID("5") }, { last_replace: ID("5"), access: "public", title: "A" }).ok).toBe(true);
  });
});

describe("reading the item again before a new one is sent (both editors)", () => {
  it("maps every answer to its reason, and a rejection or a timeout to failed", async () => {
    const item = { last_replace: null, access: "public", title: "A" };
    expect(await readSource(async () => ({ status: 200, data: item }))).toEqual({ ok: true, item });
    expect(await readSource(async () => ({ status: 401, data: { error: "unauthorized" } }))).toEqual({ ok: false, reason: "signed_out" });
    expect(await readSource(async () => ({ status: 403, data: { error: "terms_required" } }))).toEqual({ ok: false, reason: "terms" });
    expect(await readSource(async () => ({ status: 404, data: { error: "not_found" } }))).toEqual({ ok: false, reason: "gone" });
    for (const a of [{ status: 403, data: { error: "forbidden" } }, { status: 500, data: null }, { status: 0, data: null }, { status: 200, data: null }]) expect(await readSource(async () => a), JSON.stringify(a)).toEqual({ ok: false, reason: "failed" });
    expect(await readSource(() => Promise.reject(new TypeError("network")))).toEqual({ ok: false, reason: "failed" });
  });

  it("right before the commit: still the version opened, and the source now at least as wide as the copy (all nine)", () => {
    const opened = { last_replace: null };
    const width = { public: 3, people: 2, me: 1 } as const;
    for (const now of ["public", "people", "me"] as const) {
      for (const chosen of ["public", "people", "me"] as const) {
        expect(stillSource(opened, chosen, { last_replace: null, access: now, title: "A" }), `${now} -> ${chosen}`).toBe(width[now] >= width[chosen]);
      }
    }
    // The nine, spelled out: the copy may only be as wide or narrower.
    expect(stillSource(opened, "me", { last_replace: null, access: "people", title: "A" })).toBe(true);
    expect(stillSource(opened, "people", { last_replace: null, access: "me", title: "A" })).toBe(false);
    expect(stillSource(opened, "public", { last_replace: null, access: "people", title: "A" })).toBe(false);
    // Another version, or an access this does not know: never.
    expect(stillSource(opened, "me", { last_replace: ID("2"), access: "public", title: "A" })).toBe(false);
    expect(stillSource(opened, "me", { last_replace: null, access: "odd", title: "A" })).toBe(false);
    expect(stillSource(opened, "odd", { last_replace: null, access: "public", title: "A" })).toBe(false);
  });
});

describe("what a save leaves if the page is left", () => {
  it("gives up what it created until its commit is sent, never after (a new image already saved stays), and nothing for a page kept in the back/forward cache", () => {
    const l = new Leftover();
    expect(l.onPageHide(false)).toBeNull();
    l.created(ID("4"));
    expect(l.onPageHide(false)).toBe(ID("4"));
    expect(l.onPageHide(true)).toBeNull();
    // The commit is sent: from then on "Save as a new image" (or a replace) may be saved, and leaving deletes nothing.
    l.done();
    expect([l.onPageHide(false), l.onPageHide(true)]).toEqual([null, null]);
  });

  it("is wired so: created and committing name and forget it, and pagehide asks with its persisted flag", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const js = (await send(deps, "GET", IMAGE_SCRIPT_PATH, { origin: APP })).text;
    expect(js).toMatch(/created:[\w$]+=>[\w$]+\.created\([\w$]+\),committing:\(\)=>[\w$]+\.done\(\)/);
    expect(js).toMatch(/addEventListener\("pagehide",[\w$]+=>\{(?:let|const|var) [\w$]+=[\w$]+\.onPageHide\([\w$]+\.persisted\)/);
  });
});

describe("the Images page's Edit link", () => {
  it("links every PNG and JPEG image to the image editor by its id, and no other item", () => {
    expect(IMAGES_JS).toContain('if ((KIND === "clip" && it.content_type === "video/mp4") || (KIND === "image" && (it.content_type === "image/png" || it.content_type === "image/jpeg"))) {');
    expect(IMAGES_JS).toContain('var TOTAL = KIND === "image" ? "images" : "gifs";');
    expect(IMAGES_JS).toContain('"/" + TOTAL + "/" + encodeURIComponent(it.id) + "/edit"');
  });
});
