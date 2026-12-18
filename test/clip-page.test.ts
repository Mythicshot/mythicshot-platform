// The clip editor page (src/dash/clip.ts, src/dash/clip-routes.ts, card W4a), on both targets: where it
// answers, its headers and its policy, that its answer is the same fixed text for every item id and
// costs no database or storage call, the worker file served through the app's static files with its
// own policy (the Node build's module and Cloudflare's ASSETS binding), its words, and that its
// document and script make no markup of data. The GIFs page's Edit link is held here too.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { CLIP_SCALES, CLIP_SPEEDS, CLIP_WORDS, CLIP_WORKER_CSP, CLIP_WORKER_PATH, clipCsp, clipHtml } from "../src/dash/clip.ts";
import { CLIP_CSS, CLIP_JS, CLIP_WORKER_BYTES, CLIP_WORKER_SHA256 } from "../src/clip/assets.ts";
import { MAKE_FAILED, PROBLEM, SEND_FAILED, TEXT, UNSUPPORTED } from "../src/clip/words.ts";
import { GIFS_JS, IMAGES_JS } from "../src/dash/media.ts";
import { DEFAULT_MEDIA_LIMITS, PART_BYTES } from "../src/media.ts";
import { RESTRICTED_SERVED_PARTS } from "../src/limits.ts";
import type { Hosts } from "../src/hosts.ts";
import { SESSION_COOKIE, createSignInCode, redeemSignInCode } from "../src/sessions.ts";
import { mp4, send } from "./bundle.ts";
import { expectNoForbiddenApis, expectPageShape, withoutSourceLine } from "./dash-checks.ts";
import { FakeDocument, textNodes } from "./pages-dom.ts";

const HOSTS: Hosts = { tours: "tours.example.com", app: "app.example.com" };
const TOURS = "https://tours.example.com";
const APP = "https://app.example.com";
const NOT_FOUND = '{"error":"not_found"}';
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const BASE_POLICY = "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; worker-src 'self'; media-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TIGHT = `default-src 'none'; img-src https://app.example.com/dash/mark.svg https://app.example.com/dash/wordmark-dark.png https://app.example.com/dash/wordmark-light.png https://app.example.com/favicon.svg https://app.example.com/favicon.ico; style-src https://app.example.com/dash/dash.css https://app.example.com/dash/clip.css; font-src https://app.example.com/fonts/; script-src https://app.example.com/dash/theme.js https://app.example.com/dash/dash.js https://app.example.com/dash/clip.js https://app.example.com/dash/billing.js; worker-src https://app.example.com${CLIP_WORKER_PATH}; media-src blob:; connect-src https://app.example.com/api/v1/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'`;
const OTHER_HEADERS = { "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-opener-policy": "same-origin" };
const ID = (c: string) => `med_${c.repeat(24)}`;
const JS = "text/javascript; charset=utf-8";

describe("the clip editor page: where and how it answers", () => {
  it("answers one fixed document for any item id of the API's shape, with the dashboard's headers, its own policy and no database or storage call", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const r = await send(deps, "GET", `/gifs/${ID("a")}/edit`, { origin: APP });
    expect(r.status).toBe(200);
    expect(Object.fromEntries(r.headers.entries())).toEqual({ ...OTHER_HEADERS, "content-security-policy": TIGHT, "content-type": "text/html; charset=utf-8" });
    expect(r.calls).toBe(0);
    expect(withoutSourceLine(r.text)).toContain('<script src="/dash/clip.js" defer></script>');
    expect(r.text).toContain('<link rel="stylesheet" href="/dash/clip.css">');
    // The site's own limits, the only setting in it: the clip limit and the restricted one.
    expect(r.text).toContain(`data-max-bytes="${DEFAULT_MEDIA_LIMITS.clipMaxBytes}" data-restricted-max-bytes="${RESTRICTED_SERVED_PARTS * PART_BYTES}"`);
    for (const [path, type, body] of [["/dash/clip.js", JS, CLIP_JS], ["/dash/clip.css", "text/css; charset=utf-8", CLIP_CSS]] as const) {
      const f = await send(deps, "GET", path, { origin: APP });
      expect([f.status, f.headers.get("content-type"), f.text === body, f.calls, f.headers.get("cache-control")], path).toEqual([200, type, true, 0, "no-store"]);
    }
  });

  it("serves the worker by its hashed name from the app's static files, with the dashboard's headers and a policy of its own; any other name is the app's 404", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const w = await send(deps, "GET", CLIP_WORKER_PATH, { origin: APP });
    expect(w.status).toBe(200);
    // Named by its content: kept for good, as the image editor's static files (card I1).
    expect(Object.fromEntries(w.headers.entries())).toEqual({ ...OTHER_HEADERS, "cache-control": "public, max-age=31536000, immutable", "content-security-policy": CLIP_WORKER_CSP, "content-type": JS });
    // One call: the static file's read (on Cloudflare a fetch of the ASSETS binding); no database or store call.
    expect(w.calls).toBe(1);
    expect(w.bytes.length).toBe(CLIP_WORKER_BYTES);
    const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", w.bytes));
    expect([...digest].map((b) => b.toString(16).padStart(2, "0")).join("")).toBe(CLIP_WORKER_SHA256);
    expect(CLIP_WORKER_PATH).toBe(`/dash/clip-worker.${CLIP_WORKER_SHA256.slice(0, 16)}.js`);
    for (const path of ["/dash/clip-worker.0123456789abcdef.js", "/dash/clip-worker.js", `${CLIP_WORKER_PATH}x`, "/dash/clip-worker.ABCDEF0123456789.js"]) {
      const r = await send(deps, "GET", path, { origin: APP });
      expect([r.status, r.text], path).toEqual([404, NOT_FOUND]);
    }
    // A site whose deps carry no static files serves no worker (the page then says the browser cannot make a clip).
    const { statics: _s, ...bare } = deps;
    expect((await send(bare, "GET", CLIP_WORKER_PATH, { origin: APP })).status).toBe(404);
  });

  it("is the same answer, byte for byte, for the caller's own clip, another workspace's clip and an id that never existed, signed in or not", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    const b = await seedAccount(deps);
    const made = await redeemSignInCode(deps, await createSignInCode(deps, a.userId), BROWSER, null);
    const cookie = `${SESSION_COOKIE}=${made!.secret}`;
    const share = async (token: string) => {
      const c = await send(deps, "POST", "/api/v1/media", { origin: APP, token, body: JSON.stringify({ kind: "clip", content_type: "video/mp4", bytes: 5000, width: 64, height: 48, duration_ms: 1000, title: "Send an invoice" }), headers: { "content-type": "application/json" } });
      await send(deps, "PUT", `/api/v1/media/${c.json.id}/parts/0`, { origin: APP, token, body: mp4(5000) as NonNullable<RequestInit["body"]> });
      await send(deps, "POST", `/api/v1/media/${c.json.id}/commit`, { origin: APP, token });
      return c.json.id as string;
    };
    const mine = await share(a.token);
    const theirs = await share(b.token);
    const seen = new Set<string>();
    for (const id of [mine, theirs, ID("f")]) {
      for (const headers of [{ cookie }, {}] as Record<string, string>[]) {
        const r = await send(deps, "GET", `/gifs/${id}/edit`, { origin: APP, headers });
        expect([r.status, r.calls]).toEqual([200, 0]);
        seen.add(JSON.stringify([r.text, [...r.headers.entries()].sort()]));
      }
    }
    expect(seen.size).toBe(1);
    const one = [...seen][0];
    for (const id of [mine, theirs]) expect(one).not.toContain(id);
    expect(one).not.toContain("Send an invoice");
  });

  it("an id of another shape, or another path under the item, is the app's own 404; it lives on the app address only", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    for (const path of ["/gifs/med_abc/edit", `/gifs/${ID("A")}/edit`, `/gifs/${ID("a")}x/edit`, "/gifs/%3Cscript%3E/edit", `/gifs/${ID("a")}/edit/more`, `/gifs/tour_${"a".repeat(24)}/edit`]) {
      const r = await send(deps, "GET", path, { origin: APP });
      expect([r.status, r.text], path).toEqual([404, NOT_FOUND]);
    }
    const path = `/gifs/${ID("b")}/edit`;
    expect((await send(deps, "GET", path, { origin: TOURS })).status).toBe(404);
    expect((await send(deps, "GET", CLIP_WORKER_PATH, { origin: TOURS })).status).toBe(404);
    const one = await makeDeps();
    const r = await send(one.deps, "GET", path);
    expect([r.status, r.headers.get("content-security-policy")]).toEqual([200, BASE_POLICY]);
  });
});

describe("the clip editor page: its policy", () => {
  it("is the tour editor's, with only the worker file, the preview from the page's own bytes and no picture route added", () => {
    expect(clipCsp({ hosts: HOSTS })).toBe(TIGHT);
    expect(clipCsp({ hosts: null, siteHost: "demo.example.org" })).toBe(TIGHT.replaceAll("https://app.example.com", "https://demo.example.org"));
    expect(clipCsp({ hosts: null })).toBe(BASE_POLICY);
    expect(clipCsp({ hosts: null, siteHost: "bad host<script>" })).toBe(BASE_POLICY);
    for (const policy of [TIGHT, BASE_POLICY]) {
      expect(policy).not.toMatch(/unsafe-|wasm|data:|\*|frame-src|https?:\/\/(?!app\.example\.com)[a-z]/);
      expect(policy.match(/blob:/g)).toEqual(["blob:"]);
      expect(policy).toContain("media-src blob:");
      expect(policy).toContain("frame-ancestors 'none'");
    }
    expect(TIGHT.split("; ").find((d) => d.startsWith("worker-src "))).toBe(`worker-src https://app.example.com${CLIP_WORKER_PATH}`);
    expect(TIGHT.split("; ").find((d) => d.startsWith("connect-src "))).toBe("connect-src https://app.example.com/api/v1/");
    expect(CLIP_WORKER_CSP).toBe("default-src 'none'");
  });
});

describe("the clip editor page: its words and its markup", () => {
  const html = clipHtml({ maxBytes: 52_428_800, restrictedMaxBytes: 70_000_000 });
  const doc = new FakeDocument(html);

  it("is a dashboard page of the usual shape, its words those of the mockup and the pages it borrows from, nothing else", () => {
    expectPageShape(html, "clip editor");
    const texts = textNodes(doc.body).filter((t) => t.trim() !== "").map((t) => t.trim());
    // The shared shell, with its account menu (Account, Help, Sign out).
    const allowed = new Set<string>(["Mythicshot", "Images", "GIFs", "Tours", "Storage", "Connections", "Settings", "Account", "Admin", "Help", "Appearance", "System", "Light", "Dark", "Sign out", "This page needs JavaScript.", ...Object.values(CLIP_WORDS), ...CLIP_SPEEDS.map((s) => s.text), ...CLIP_SCALES.map((s) => s.text)]);
    for (const t of texts) expect(allowed.has(t), t).toBe(true);
    for (const word of ["← GIFs", "Undo", "Redo", "Save as a new clip", "Replace this clip", "This clip", "Playback", "Speed", "Output", "Scale", "After your edits", "Your browser makes the new clip. Longer clips take longer, and the tab has to stay open.", "Play", "Previous frame", "Next frame", "Start here", "End here", "Cut out a part", "Making the new clip", "Your browser is making it. Keep this tab open.", "Cancel", "0.25×", "4×", "100%", "25%"]) {
      expect(texts, word).toContain(word);
    }
    // The mockup's order in the top bar and the timeline's row.
    for (const [a, b] of [[">Undo<", ">Redo<"], [">Redo<", ">Save as a new clip<"], [">Save as a new clip<", ">Replace this clip<"], [">Play<", ">Previous frame<"], [">Next frame<", ">Start here<"], [">End here<", ">Cut out a part<"]]) {
      expect(html.indexOf(a), `${a} before ${b}`).toBeLessThan(html.indexOf(b));
    }
    // What belongs to later slices is left out, with no placeholder.
    for (const word of ["Arrow", "Rectangle", "Text", "Bubble", "Highlight", "Obfuscate", "Spotlight", "Crop", "Clear crop", "Reverse", "Format", "GIF", "Draw", "More", "Select"]) expect(html, word).not.toContain(`>${word}<`);
  });

  it("holds no data, no inline script or style, and links only to its own paths", () => {
    const page = withoutSourceLine(html);
    expect(page).not.toMatch(/<script(?![^>]*\bsrc=")/);
    expect(page).not.toMatch(/\sstyle=|\son[a-z]+=/i);
    for (const m of page.matchAll(/\s(?:href|src)="([^"]*)"/g)) expect(m[1], m[1]).toMatch(/^\/(?!\/)/);
  });

  it("its script makes no markup of anything, asks for nothing but this site's own paths, and shows only its listed words", () => {
    expectNoForbiddenApis(CLIP_JS, "clip editor");
    expect(CLIP_JS).not.toMatch(/\beval\(|new Function|setAttribute\("style"|\.cssText|document\.cookie|localStorage|sessionStorage|importScripts/);
    expect([...CLIP_JS.matchAll(/https?:\/\/[^"'\s)]+/g)].map((m) => m[0])).toEqual([]);
    expect(CLIP_JS).toContain(JSON.stringify(CLIP_WORKER_PATH));
    const decoded = CLIP_JS.replace(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})/g, (_m, x: string | undefined, u: string | undefined) => String.fromCharCode(parseInt(x ?? u ?? "0", 16)));
    for (const word of [...Object.values(TEXT), ...Object.values(UNSUPPORTED), ...Object.values(PROBLEM), ...Object.values(MAKE_FAILED), ...Object.values(SEND_FAILED)]) expect(decoded, word).toContain(word);
    expect(CLIP_CSS).not.toMatch(/url\(|@import|https?:/);
  });

  // The Images page, one module with it, links its PNG and JPEG images to the image editor (card I1, test/image-editor-page.test.ts).
  it("the GIFs page links every MP4 clip to its editor, and no GIF", () => {
    for (const js of [GIFS_JS, IMAGES_JS]) {
      expect(js).toContain('if ((KIND === "clip" && it.content_type === "video/mp4") || (KIND === "image" && (it.content_type === "image/png" || it.content_type === "image/jpeg"))) {');
      expect(js).toContain('"/" + TOTAL + "/" + encodeURIComponent(it.id) + "/edit"');
      expect(js).toContain('var TOTAL = KIND === "image" ? "images" : "gifs";');
    }
    expect(GIFS_JS).toContain('var KIND = "clip";');
    expect(IMAGES_JS).toContain('var KIND = "image";');
  });
});
