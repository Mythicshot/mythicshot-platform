// The tour editor page (src/dash/editor.ts, card W1b), on both targets: where it answers, its
// headers and its policy, that its answer is the same fixed text for every tour id (the caller's,
// another workspace's, one that never existed) and costs no database or storage call, its words,
// and that its document and its generated script hold nothing that makes markup of data. What the
// client does with hostile text is held in test/node-editor-dom.test.ts; its saving queue in
// test/editor-queue.test.ts.
import { describe, expect, it } from "vitest";
import { makeDeps, seedAccount } from "#harness";
import { EDITOR_HTML, EDITOR_SWATCHES, EDITOR_WORDS, editorCsp } from "../src/dash/editor.ts";
import { EDITOR_CSS, EDITOR_JS } from "../src/editor/assets.ts";
import { CHANGES, CONFLICT, DUPLICATE, PICTURE, PREVIEW, REFUSED, SETTING_NAMES, TEXT, UNDO } from "../src/editor/words.ts";
import type { Hosts } from "../src/hosts.ts";
import { SESSION_COOKIE, createSignInCode, redeemSignInCode } from "../src/sessions.ts";
import { clone, fixtures, send, uploadTour } from "./bundle.ts";
import { expectNoForbiddenApis, expectPageShape, withoutSourceLine } from "./dash-checks.ts";
import { FakeDocument, textNodes } from "./pages-dom.ts";

const HOSTS: Hosts = { tours: "tours.example.com", app: "app.example.com" };
const TOURS = "https://tours.example.com";
const APP = "https://app.example.com";
const UNKNOWN = "https://evil.example.net";
const NOT_FOUND = '{"error":"not_found"}';
const BROWSER = "Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0";
const BASE_POLICY = "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const TIGHT =
  "default-src 'none'; img-src https://app.example.com/api/v1/tours/ https://app.example.com/dash/mark.svg https://app.example.com/dash/wordmark-dark.png https://app.example.com/dash/wordmark-light.png https://app.example.com/favicon.svg https://app.example.com/favicon.ico; style-src https://app.example.com/dash/dash.css https://app.example.com/dash/editor.css; font-src https://app.example.com/fonts/; script-src https://app.example.com/dash/theme.js https://app.example.com/dash/dash.js https://app.example.com/dash/editor.js https://app.example.com/dash/billing.js; connect-src https://app.example.com/api/v1/; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const OTHER_HEADERS = { "x-frame-options": "DENY", "referrer-policy": "no-referrer", "cache-control": "no-store", "x-content-type-options": "nosniff", "cross-origin-opener-policy": "same-origin" };
const ID = (c: string) => `tour_${c.repeat(24)}`;

async function cookieOf(deps: Parameters<typeof seedAccount>[0], userId: string): Promise<string> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), BROWSER, null);
  return `${SESSION_COOKIE}=${made!.secret}`;
}

describe("the editor page: where and how it answers", () => {
  it("answers one fixed document for any tour id of the API's shape, with the dashboard's headers, its own policy and no database or storage call", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const r = await send(deps, "GET", `/tours/${ID("a")}/edit`, { origin: APP });
    expect(r.status).toBe(200);
    expect(Object.fromEntries(r.headers.entries())).toEqual({ ...OTHER_HEADERS, "content-security-policy": TIGHT, "content-type": "text/html; charset=utf-8" });
    expect(r.calls).toBe(0);
    expect(withoutSourceLine(r.text)).toContain('<script src="/dash/editor.js" defer></script>');
    expect(r.text).toContain('<link rel="stylesheet" href="/dash/editor.css">');
    for (const [path, type, body] of [["/dash/editor.js", "text/javascript; charset=utf-8", EDITOR_JS], ["/dash/editor.css", "text/css; charset=utf-8", EDITOR_CSS]] as const) {
      const f = await send(deps, "GET", path, { origin: APP });
      expect([f.status, f.headers.get("content-type"), f.text === body, f.calls], path).toEqual([200, type, true, 0]);
      expect(f.headers.get("cache-control"), path).toBe("no-store");
    }
  });

  it("is the same answer, byte for byte, for the caller's own tour, another workspace's tour and an id that never existed, signed in or not", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    await seedAccount(deps, { admin: true });
    const a = await seedAccount(deps);
    const b = await seedAccount(deps);
    const mine = await uploadTour(deps, a.token, clone(fixtures.v3));
    const theirs = await uploadTour(deps, b.token, clone(fixtures.v3));
    const cookie = await cookieOf(deps, a.userId);
    const seen = new Set<string>();
    for (const id of [mine.tour_id, theirs.tour_id, ID("f")]) {
      for (const headers of [{ cookie }, {}] as Record<string, string>[]) {
        const r = await send(deps, "GET", `/tours/${id}/edit`, { origin: APP, headers });
        expect([r.status, r.calls]).toEqual([200, 0]);
        seen.add(JSON.stringify([r.text, [...r.headers.entries()].sort()]));
      }
    }
    expect(seen.size).toBe(1);
    // The document names no tour, no workspace and no person.
    const one = [...seen][0];
    for (const id of [mine.tour_id, theirs.tour_id]) expect(one).not.toContain(id);
    expect(one).not.toContain("Send an invoice");
  });

  it("an id of another shape, or another path under the tour, is the app's own 404", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    for (const path of ["/tours/tour_abc/edit", `/tours/${ID("A")}/edit`, `/tours/${ID("a")}x/edit`, "/tours/%3Cscript%3E/edit", `/tours/${ID("a")}/edit/more`]) {
      const r = await send(deps, "GET", path, { origin: APP });
      expect([r.status, r.text], path).toEqual([404, NOT_FOUND]);
    }
  });

  it("lives on the app address only: 404 on the tours address, 421 on an unknown host; in one-address mode it answers on the one address with the dashboard's own sources", async () => {
    const { deps } = await makeDeps({ hosts: HOSTS });
    const path = `/tours/${ID("b")}/edit`;
    expect((await send(deps, "GET", path, { origin: TOURS })).status).toBe(404);
    expect((await send(deps, "GET", path, { origin: UNKNOWN })).status).toBe(421);
    const one = await makeDeps();
    const r = await send(one.deps, "GET", path);
    expect(r.status).toBe(200);
    expect(r.headers.get("content-security-policy")).toBe(BASE_POLICY);
  });
});

describe("the editor page: its policy", () => {
  it("is as tight as the page allows: no inline or eval, no other origin, pictures only from the tour routes and the brand's marks", () => {
    expect(editorCsp({ hosts: HOSTS })).toBe(TIGHT);
    expect(editorCsp({ hosts: null, siteHost: "demo.example.org" })).toBe(TIGHT.replaceAll("https://app.example.com", "https://demo.example.org"));
    expect(editorCsp({ hosts: null, siteHost: "localhost:8787" })).toContain("img-src http://localhost:8787/api/v1/tours/ ");
    expect(editorCsp({ hosts: null })).toBe(BASE_POLICY);
    expect(editorCsp({ hosts: null, siteHost: "bad host<script>" })).toBe(BASE_POLICY);
    for (const policy of [TIGHT, editorCsp({ hosts: null })]) {
      expect(policy).not.toMatch(/unsafe-|data:|blob:|\*|frame-src|worker-src/);
      expect(policy).toContain("frame-ancestors 'none'");
      expect(policy).toContain("form-action 'none'");
    }
    // The pictures' only sources: the tour routes (the draft pictures and the logo, each checked per request) and the brand's files.
    const img = TIGHT.split("; ").find((d) => d.startsWith("img-src "))!.slice(8).split(" ");
    expect(img.filter((s) => s.startsWith("https://app.example.com/api/"))).toEqual(["https://app.example.com/api/v1/tours/"]);
    expect(img.every((s) => s.startsWith("https://app.example.com/"))).toBe(true);
  });
});

describe("the editor page: its words and its markup", () => {
  const doc = new FakeDocument(EDITOR_HTML);

  it("is a dashboard page of the usual shape, its words those of the mockup and the pages it borrows from, nothing else", () => {
    expectPageShape(EDITOR_HTML, "editor");
    const texts = textNodes(doc.body).filter((t) => t.trim() !== "");
    const allowed = new Set<string>([
      "Mythicshot", "Images", "GIFs", "Tours", "Storage", "Connections", "Settings", "Account", "Admin", "Account", "Help", "Appearance", "System", "Light", "Dark", "Sign out", "This page needs JavaScript.",
      ...Object.values(EDITOR_WORDS),
    ]);
    for (const t of texts) expect(allowed.has(t.trim()), t).toBe(true);
    // Each of the mockup's words that W1 builds is on the page.
    for (const word of ["Publish changes", "This step", "Tour", "Points at", "Sits", "Where it fits best", "Where I clicked", "Zoom to the spotlight", "Continue on a click anywhere", "Card style", "Accent colour", "Backdrop", "Progress bar", "Zoom toward each step's spot", "Soft edge", "Darken", "Show a cover card first", "Always-on button", "End card", "Show Replay", "Move on by itself", "Copy to all steps", "Remove step", "Publish these changes?", "Keep editing", "Undo", "Redo", "Preview", "Duplicate", "The version live now is kept for 30 days, so you can go back to it."]) {
      expect(texts.map((t) => t.trim()), word).toContain(word);
    }
    // The top bar and the strip in the mockup's order (card W1c); Undo and Redo start off, with their keys named.
    expect(EDITOR_HTML.indexOf(">Undo<")).toBeLessThan(EDITOR_HTML.indexOf(">Redo<"));
    expect(EDITOR_HTML.indexOf(">Redo<")).toBeLessThan(EDITOR_HTML.indexOf(">Preview<"));
    expect(EDITOR_HTML.indexOf(">Preview<")).toBeLessThan(EDITOR_HTML.indexOf(">Publish changes<"));
    expect(EDITOR_HTML.indexOf(">Copy to all steps<")).toBeLessThan(EDITOR_HTML.indexOf(">Duplicate<"));
    expect(EDITOR_HTML.indexOf(">Duplicate<")).toBeLessThan(EDITOR_HTML.indexOf(">Remove step<"));
    expect(EDITOR_HTML).toMatch(/id="ed-undo" aria-keyshortcuts="Control\+Z Meta\+Z" disabled>/);
    expect(EDITOR_HTML).toMatch(/id="ed-redo" aria-keyshortcuts="Control\+Y Control\+Shift\+Z Meta\+Shift\+Z" disabled>/);
    // The list of changes, or its one line, is part of the dialog's description; the removal's sentence is true in every case.
    expect(EDITOR_HTML).toContain('aria-describedby="publish-text publish-line publish-list publish-hint"');
    // Card W5: the mockup's line, shown for a published tour only, and the way back under it while a previous version is kept.
    expect(EDITOR_HTML).toContain(`<p class="hint" id="publish-hint" hidden>${EDITOR_WORDS.publishHint}</p>`);
    expect(EDITOR_HTML).toContain(`<p class="hint" id="publish-back-line" hidden><button type="button" class="link-button" id="publish-back" disabled>${EDITOR_WORDS.goBack}</button></p>`);
    expect(EDITOR_HTML).toContain('id="goback-box" aria-modal="true" aria-labelledby="goback-title" aria-describedby="goback-text"');
    expect(EDITOR_HTML).toContain('<p class="sub" id="publish-line" hidden></p>');
    expect(EDITOR_HTML).toContain('<ul class="changes" id="publish-list" hidden></ul>');
    expect(EDITOR_WORDS.removeText).toBe("This cannot be undone. Visitors keep seeing the tour as it is until you publish.");
    // The picture tools (card W3): the rail's Draw group, each tagged "picture", in the mockup's order after the W1 tools; the step's
    // Picture section; "+ Add step" right after the strip's pictures; the Obfuscate panel's words.
    for (const word of ["Draw", "Arrow", "Rectangle", "Highlight", "Obfuscate", "Crop", "picture", "Picture", "Replace picture…", "PNG or JPG, up to 2 MB. The step keeps its card, pulse and spotlight.", "+ Add step", "Hide as", "Pixelate", "Blur", "Once published, what was hidden cannot be brought back from the tour."]) {
      expect(texts.map((t) => t.trim()), word).toContain(word);
    }
    for (const [a, b] of [[">Bubble<", ">Draw<"], [">Draw<", ">Arrow<"], [">Arrow<", ">Rectangle<"], [">Rectangle<", ">Highlight<"], [">Highlight<", ">Obfuscate<"], [">Obfuscate<", ">Crop<"]]) {
      expect(EDITOR_HTML.indexOf(a), `${a} before ${b}`).toBeLessThan(EDITOR_HTML.indexOf(b));
    }
    expect(EDITOR_HTML).toContain('<ol class="ths" id="ed-thumbs"></ol>\n      <button type="button" class="th add" id="ed-add">+ Add step</button>');
    // The file picker takes PNG and JPEG only, and is the page's own (hidden) control.
    expect(EDITOR_HTML).toContain('<input type="file" id="ed-file" accept="image/png,image/jpeg" hidden>');
    // What belongs to later pieces is left out, with no placeholder.
    for (const word of ["Save as a new clip", "Replace this clip"]) {
      expect(EDITOR_HTML, word).not.toContain(`>${word}<`);
    }
  });

  it("holds no data, no inline script or style, and links only to its own paths", () => {
    const html = withoutSourceLine(EDITOR_HTML);
    expect(html).not.toMatch(/<script(?![^>]*\bsrc=")/);
    expect(html).not.toMatch(/\sstyle=|\son[a-z]+=/i);
    for (const m of html.matchAll(/\s(?:href|src)="([^"]*)"/g)) expect(m[1], m[1]).toMatch(/^\/(?!\/)/);
    // The swatches, named by colour.
    for (const c of EDITOR_SWATCHES) expect(html).toContain(`data-colour="${c.colour}" aria-label="${c.name}"`);
    // The tools are actions: none holds a pressed state.
    expect(html).not.toMatch(/class="tool"[^>]*aria-pressed/);
  });

  it("its script makes no markup of anything and asks for nothing but this site's own paths", () => {
    expectNoForbiddenApis(EDITOR_JS, "editor");
    expect(EDITOR_JS).not.toMatch(/\beval\(|new Function|setAttribute\("style"|\.cssText|document\.cookie|localStorage|sessionStorage/);
    // The one address in it that is not a path of this site is the SVG namespace.
    expect([...EDITOR_JS.matchAll(/https?:\/\/[^"'\s)]+/g)].map((m) => m[0])).toEqual(["http://www.w3.org/2000/svg"]);
    // Every word the script shows is in its TEXT, listed with its source.
    const decoded = EDITOR_JS.replace(/\\x([0-9a-fA-F]{2})|\\u([0-9a-fA-F]{4})/g, (_m, x: string | undefined, u: string | undefined) => String.fromCharCode(parseInt(x ?? u ?? "0", 16)));
    for (const word of [...Object.values(TEXT), ...Object.values(CONFLICT), ...Object.values(REFUSED), ...Object.values(CHANGES), ...Object.values(SETTING_NAMES), ...Object.values(UNDO), ...Object.values(DUPLICATE), ...Object.values(PREVIEW), ...Object.values(PICTURE)]) expect(decoded, word).toContain(word);
    // The list of changes and the preview are asked of this tour's own paths only.
    expect(decoded).toContain("/changes");
    expect(decoded).toContain("/preview");
    expect(decoded).toContain("/duplicate");
    // The picture tools ask for the step's picture route and the chapter's steps of this tour only.
    expect(decoded).toContain("/image");
    expect(decoded).toContain("/chapters/");
  });

  it("its stylesheet is the player's stage rules then its own, with no other origin", () => {
    expect(EDITOR_CSS).toContain(".dp-card.dark{");
    expect(EDITOR_CSS).toMatch(/\.dp-ring\.pulse::?after/);
    expect(EDITOR_CSS).toContain(".ed-spot{");
    // The always-on button's own look, in the picture's corner, as the player has it.
    expect(EDITOR_CSS).toContain(".dp-frame>.dp-cta{");
    expect(EDITOR_CSS).not.toMatch(/url\(|@import|https?:/);
  });
});
