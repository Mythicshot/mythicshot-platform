// Embedding is off unless the site switches it on (EMBEDDING=on, src/embed.ts). Off, the default:
// a public tour's page and its not-found page may be framed by the site's own dashboard alone
// (frame-ancestors, tourFrameAncestors in src/page.ts), and the Tours page has no Embed box. On:
// every page, header and script is what it was before the switch, byte for byte. A restricted
// tour's pages, and shared images and clips, refuse every frame in both modes, as before.
// Both runtimes: the app through its own routes, and the Worker's vars (the Node settings are in
// test/node-embedding.test.ts).
import { VERSION } from "../src/version.ts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { makeDeps, seedWorkspace } from "#harness";
import { newId, newLinkId } from "../src/auth.ts";
import { DASH_PAGES, TOURS_PAGE_NO_EMBED, dashPagesFor } from "../src/dash/routes.ts";
import { TOURS_HTML, TOURS_HTML_NO_EMBED, TOURS_JS, TOURS_JS_NO_EMBED } from "../src/dash/tours.ts";
import { EMBEDDING_SETTING, EMBEDDING_UNUSABLE, embeddingSetting } from "../src/embed.ts";
import type { Hosts } from "../src/hosts.ts";
import { tourFrameAncestors } from "../src/page.ts";
import type { Config, Deps } from "../src/ports.ts";
import { ACCOUNT_PAGE_HEADERS } from "../src/pages.ts";
import { RESTRICTED_PAGE_CSP, RESTRICTED_PAGE_HEADERS } from "../src/restricted.ts";
import { fixtures, png, send, sha256Hex, uploadTour, type Call, type Json } from "./bundle.ts";
import { withoutAccountMenu } from "./dash-checks.ts";

const TWO: Hosts = { tours: "tours.example.com", app: "app.example.com" };
const TOURS = "https://tours.example.com";
const APP = "https://app.example.com";
const ON: Partial<Config> = { embedding: true };

/** A tour page's policy before the switch (and with it on): no frame-ancestors. */
const PAGE_CSP = "default-src 'none'; img-src 'self'; style-src 'self'; font-src 'self'; script-src 'self'; base-uri 'none'; form-action 'none'";
/** The Tours page's script and document with embedding on, by hash and length. The script's pin was taken again when the snippet gained its width and height attributes, and both pins again when the Embed box gained its size choice (5j), with the hint's first sentence hidden for a fixed size. */
// Both script pins were taken again in 0.1.105: each Tours row gained its "Edit" link to the web
// editor (394 bytes in both scripts), and nothing about embedding changed.
const TOURS_JS_BEFORE = { sha256: "e4d82600985c5c8b506a10c39713f3541438e58c51c35d74bc9e8c8f2a04422c", length: 77708 };
const TOURS_HTML_BEFORE = { sha256: "a5eb8afea1c5ca3020967995d39d7d44308259c00cf6e1dd1ae97511b19c1326", length: 10255 };
/** The same with embedding off, taken before the Embed box gained its size choice (5j): the choice leaves no trace there. */
const TOURS_JS_NO_EMBED_PIN = { sha256: "f525ea78e591618921864ee7219699903e2457bb7a09a55db79649b19d08ac72", length: 69138 };
const TOURS_HTML_NO_EMBED_PIN = { sha256: "3d4fb252ae3d4e13302a665b01ac085f59d9b58618c339aad2b9c6175aad1c4a", length: 7974 };

const hashOf = async (text: string) => ({ sha256: await sha256Hex(new TextEncoder().encode(text)), length: text.length });
/** The Tours script with its view link's fragment (src/back-link.ts, added later, nothing about embedding) put back to the link alone, for the pins taken before it. */
const BACK_LINE = '    // The fragment that tells the page it was opened from here (src/back-link.ts); never on a link to share.\n    a.setAttribute("href", link + "#from=dashboard");';
const withoutBackLink = (js: string) => {
  expect(js.split(BACK_LINE)).toHaveLength(2);
  return js.replace(BACK_LINE, '    a.setAttribute("href", link);');
};
const page = (deps: Deps, slug: string, origin?: string, headers: Record<string, string> = {}) => send(deps, "GET", `/t/${slug}`, { headers, ...(origin === undefined ? {} : { origin }) });

async function world(config: Partial<Config> = {}) {
  const ctx = await makeDeps(config);
  const a = await seedWorkspace(ctx.deps, "Workspace A");
  return { ...ctx, a };
}

/** A tour of fixture v3, uploaded and published; its id and slug. */
async function published(deps: Deps, token: string): Promise<{ id: string; slug: string }> {
  const t = await uploadTour(deps, token, fixtures.v3 as Json);
  const r = await send(deps, "POST", `/api/v1/tours/${t.tour_id}/publish`, { token });
  expect(r.status, r.text).toBe(200);
  return { id: t.tour_id, slug: r.json.slug };
}

const slugOf = async (deps: Deps, id: string) => (await deps.db.first<{ slug: string }>("SELECT slug FROM tour WHERE id = ?", [id]))!.slug;
const framing = (r: Call) => ({ csp: r.headers.get("content-security-policy"), xfo: r.headers.get("x-frame-options") });

afterEach(() => vi.restoreAllMocks());

describe("the EMBEDDING setting", () => {
  it("only the exact text on switches it on", () => {
    expect(EMBEDDING_SETTING).toBe("EMBEDDING");
    expect(embeddingSetting("on")).toEqual({ on: true, problem: null });
  });

  it("unset, empty and off are off and say nothing", () => {
    for (const v of [undefined, null, "", "off"]) expect(embeddingSetting(v), JSON.stringify(v)).toEqual({ on: false, problem: null });
  });

  it("anything else is off, never on, with the one fixed line that names the setting and never the value", () => {
    for (const v of ["On", "ON", " on", "on ", "yes", "true", "1", "enabled", "of", " ", "made-up", 1, true, { on: true }]) {
      expect(embeddingSetting(v), JSON.stringify(v)).toEqual({ on: false, problem: EMBEDDING_UNUSABLE });
    }
    expect(EMBEDDING_UNUSABLE).toBe("embedding: off, because EMBEDDING is neither on nor off. The site runs; no tour can be shown inside another website.");
    expect(EMBEDDING_UNUSABLE.split("\n")).toHaveLength(1);
  });

  it("frame-ancestors with it off: the dashboard alone, 'self' on one address and the app address's origin on two; none with it on", () => {
    expect(tourFrameAncestors({})).toBe("'self'");
    expect(tourFrameAncestors({ hosts: null })).toBe("'self'");
    expect(tourFrameAncestors({ hosts: TWO })).toBe(APP);
    expect(tourFrameAncestors({ hosts: { ...TWO, img: "img.example.com" } })).toBe(APP);
    expect(tourFrameAncestors({ hosts: { tours: "tours.localhost:8787", app: "app.localhost:8787" } })).toBe("http://app.localhost:8787");
    expect(tourFrameAncestors({ embedding: true })).toBeNull();
    expect(tourFrameAncestors({ embedding: true, hosts: TWO })).toBeNull();
  });
});

describe("a public tour's page with embedding off (the default)", () => {
  it("one address: the page, its 304 and its not-found page before publish and after unpublish may be framed by this address alone, with no X-Frame-Options", async () => {
    const { deps, a } = await world();
    const draft = await uploadTour(deps, a.token, fixtures.v3 as Json);
    const before = await page(deps, await slugOf(deps, draft.tour_id));
    expect([before.status, framing(before)]).toEqual([404, { csp: `${PAGE_CSP}; frame-ancestors 'self'`, xfo: null }]);
    const p = await published(deps, a.token);
    const shown = await page(deps, p.slug);
    expect([shown.status, framing(shown)]).toEqual([200, { csp: `${PAGE_CSP}; frame-ancestors 'self'`, xfo: null }]);
    const again = await page(deps, p.slug, undefined, { "if-none-match": shown.headers.get("etag")! });
    expect([again.status, framing(again)]).toEqual([304, { csp: `${PAGE_CSP}; frame-ancestors 'self'`, xfo: null }]);
    expect((await send(deps, "POST", `/api/v1/tours/${p.id}/unpublish`, { token: a.token })).status).toBe(204);
    const after = await page(deps, p.slug);
    expect([after.status, framing(after)]).toEqual([404, { csp: `${PAGE_CSP}; frame-ancestors 'self'`, xfo: null }]);
    const unknown = await page(deps, "abcdefghij");
    expect([unknown.status, framing(unknown)]).toEqual([404, { csp: `${PAGE_CSP}; frame-ancestors 'self'`, xfo: null }]);
  });

  it("only the policy and the ETag change: the page's bytes and every other header are those of the same site with embedding on", async () => {
    const { deps, a } = await world();
    const on: Deps = { ...deps, config: { ...deps.config, embedding: true } };
    const p = await published(deps, a.token);
    for (const slug of [p.slug, "abcdefghij"]) {
      const offPage = await page(deps, slug);
      const onPage = await page(on, slug);
      const rest = (r: Call) => [...r.headers].filter(([k]) => k !== "content-security-policy" && k !== "etag" && k !== "date").sort();
      expect([offPage.status, offPage.text, rest(offPage)]).toEqual([onPage.status, onPage.text, rest(onPage)]);
      expect(offPage.headers.get("content-security-policy")).toBe(`${onPage.headers.get("content-security-policy")}; frame-ancestors 'self'`);
    }
  });

  it("the ETag: with it on, today's (the page's own hash); with it off another, and another again on two addresses, so a cache that keeps a page's headers on a 304 never keeps a policy of the other mode", async () => {
    const { deps, a } = await world();
    const p = await published(deps, a.token);
    const as = (config: Partial<Config>) => ({ ...deps, config: { ...deps.config, ...config } }) as Deps;
    const onOne = await page(as({ embedding: true }), p.slug);
    const offOne = await page(as({}), p.slug);
    const onTwo = await page(as({ embedding: true, hosts: TWO }), p.slug, TOURS);
    const offTwo = await page(as({ hosts: TWO }), p.slug, TOURS);
    // The same page on all four; today's rule: the first 16 bytes of the page's SHA-256, quoted.
    for (const r of [offOne, onTwo, offTwo]) expect(r.text).toBe(onOne.text);
    const today = `"${(await sha256Hex(new TextEncoder().encode(onOne.text))).slice(0, 32)}"`;
    expect([onOne.headers.get("etag"), onTwo.headers.get("etag")]).toEqual([today, today]);
    const tags = [onOne, offOne, offTwo].map((r) => r.headers.get("etag"));
    expect(new Set(tags).size).toBe(3);
    for (const t of tags) expect(t).toMatch(/^"[0-9a-f]{32}"$/);
    // A tag of the other mode is not a match: the page is sent again, with this mode's policy.
    const stale = await page(as({}), p.slug, undefined, { "if-none-match": today });
    expect([stale.status, stale.headers.get("etag"), stale.headers.get("content-security-policy")]).toEqual([200, offOne.headers.get("etag"), `${PAGE_CSP}; frame-ancestors 'self'`]);
    expect((await page(as({}), p.slug, undefined, { "if-none-match": offOne.headers.get("etag")! })).status).toBe(304);
    expect((await page(as({ embedding: true }), p.slug, undefined, { "if-none-match": offOne.headers.get("etag")! })).status).toBe(200);
  });

  it("HEAD of the page and of the not-found page carry the same framing", async () => {
    const { deps, a } = await world();
    const p = await published(deps, a.token);
    for (const slug of [p.slug, "abcdefghij"]) {
      const head = await send(deps, "HEAD", `/t/${slug}`);
      expect([head.bytes.length, framing(head)], slug).toEqual([0, { csp: `${PAGE_CSP}; frame-ancestors 'self'`, xfo: null }]);
    }
  });

  it("a published snapshot that cannot be read answers the not-found page with the same framing", async () => {
    const { deps, a } = await world({ hosts: TWO });
    const p = await published(deps, a.token);
    vi.spyOn(console, "error").mockImplementation(() => {});
    await deps.db.run("UPDATE snapshot SET data = ? WHERE tour_id = ?", ['{"title":1}', p.id]);
    const r = await page(deps, p.slug, TOURS);
    expect([r.status, framing(r)]).toEqual([404, { csp: `${PAGE_CSP}; frame-ancestors ${APP}`, xfo: null }]);
  });

  it("two addresses: the tours address's pages may be framed by the app address alone, where the Tours page's frame-src names the tours address", async () => {
    const { deps, a } = await world({ hosts: TWO });
    const p = await published(deps, a.token);
    const shown = await page(deps, p.slug, TOURS);
    expect([shown.status, framing(shown)]).toEqual([200, { csp: `${PAGE_CSP}; frame-ancestors ${APP}`, xfo: null }]);
    const gone = await page(deps, "abcdefghij", TOURS);
    expect([gone.status, framing(gone)]).toEqual([404, { csp: `${PAGE_CSP}; frame-ancestors ${APP}`, xfo: null }]);
    // The dashboard's side of the same frame: the Tours page on the app address may frame the tours address.
    const tours = await send(deps, "GET", "/tours", { origin: APP });
    expect(tours.status).toBe(200);
    expect(tours.headers.get("content-security-policy")).toContain(`; frame-src ${TOURS}; `);
  });

  it("one address: the Tours page's frame-src is 'self', the origin the tour's frame-ancestors names", async () => {
    const { deps } = await world();
    const tours = await send(deps, "GET", "/tours");
    expect(tours.headers.get("content-security-policy")).toContain("; frame-src 'self'; ");
  });
});

describe("a public tour's page with EMBEDDING=on", () => {
  it("one address: no frame-ancestors and no X-Frame-Options, on the page, its 304 and its not-found page, as before the switch", async () => {
    const { deps, a } = await world(ON);
    const draft = await uploadTour(deps, a.token, fixtures.v3 as Json);
    expect(framing(await page(deps, await slugOf(deps, draft.tour_id)))).toEqual({ csp: PAGE_CSP, xfo: null });
    const p = await published(deps, a.token);
    const shown = await page(deps, p.slug);
    expect([shown.status, framing(shown)]).toEqual([200, { csp: PAGE_CSP, xfo: null }]);
    expect(framing(await page(deps, p.slug, undefined, { "if-none-match": shown.headers.get("etag")! }))).toEqual({ csp: PAGE_CSP, xfo: null });
    expect((await send(deps, "POST", `/api/v1/tours/${p.id}/unpublish`, { token: a.token })).status).toBe(204);
    expect(framing(await page(deps, p.slug))).toEqual({ csp: PAGE_CSP, xfo: null });
  });

  it("two addresses: the same, on the tours address", async () => {
    const { deps, a } = await world({ ...ON, hosts: TWO });
    const p = await published(deps, a.token);
    expect(framing(await page(deps, p.slug, TOURS))).toEqual({ csp: PAGE_CSP, xfo: null });
    expect(framing(await page(deps, "abcdefghij", TOURS))).toEqual({ csp: PAGE_CSP, xfo: null });
  });
});

describe("a restricted tour's page refuses every frame in both modes", () => {
  for (const [mode, config] of [["off", {}], ["on", ON]] as const) {
    it(`embedding ${mode}: frame-ancestors 'none' and X-Frame-Options: DENY, as before`, async () => {
      const { deps, a } = await world(config);
      const p = await published(deps, a.token);
      // Restricted as a finished switch leaves it: the setting, and its live pictures in the private store.
      await deps.db.run("UPDATE tour SET access = 'people' WHERE id = ?", [p.id]);
      await deps.db.run("UPDATE snapshot_object SET image_key = 'v/' || substr(image_key, 3) WHERE tour_id = ?", [p.id]);
      const { data } = (await deps.db.first<{ data: string }>("SELECT data FROM snapshot WHERE tour_id = ?", [p.id]))!;
      const privateData = data.replace(/"(image|logo)":"(?:[a-z]\/)?([0-9a-f]{32}\.(?:png|jpg))"/g, '"$1":"v/$2"');
      await deps.db.run("UPDATE snapshot SET private_data = ? WHERE tour_id = ?", [privateData, p.id]);
      // A visitor who proved no address gets the gate, with the pages' own headers.
      const gate = await page(deps, p.slug);
      expect(gate.status, gate.text).toBe(403);
      expect(framing(gate)).toEqual({ csp: ACCOUNT_PAGE_HEADERS["content-security-policy"], xfo: "DENY" });
      expect(gate.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      // The page itself, for an address that may view it, as the restricted page's own headers say.
      expect([RESTRICTED_PAGE_HEADERS["content-security-policy"], RESTRICTED_PAGE_HEADERS["x-frame-options"]]).toEqual([RESTRICTED_PAGE_CSP, "DENY"]);
      expect(RESTRICTED_PAGE_CSP).toBe(`${PAGE_CSP}; frame-ancestors 'none'`);
    });
  }
});

describe("a shared image's page is the same in both modes", () => {
  it("its page and its not-found page answer the same headers and bytes, frame-ancestors 'none' included", async () => {
    const seen = async (config: Partial<Config>) => {
      const { deps, a } = await world(config);
      const link = newLinkId();
      const file = png(64, 40, 2_000, 1);
      const id = newId("med");
      const at = Date.UTC(2026, 10, 19, 15, 30);
      await deps.db.run(
        "INSERT INTO media (id, workspace_id, link_id, kind, content_type, bytes, parts, width, height, duration_ms, title, state, created_at, online_at) VALUES (?, ?, ?, 'image', 'image/png', ?, 1, 64, 40, NULL, 'Loot window', 'online', ?, ?)",
        [id, a.workspaceId, link, file.length, at - 60_000, at],
      );
      const claim = newId("med").slice(4);
      await deps.db.run("INSERT INTO media_object (media_id, claim, n, ext, bytes, claimed_at, stored_at, current) VALUES (?, ?, 0, NULL, ?, ?, ?, 1)", [id, claim, file.length, at, at]);
      await deps.drafts.put(`m/${id}/part-000.${claim}`, file, { contentType: "image/png", cacheControl: "no-store" });
      const item = await send(deps, "GET", `/i/${link}`);
      const gone = await send(deps, "GET", `/i/${newLinkId()}`);
      const shape = (r: Call) => ({ status: r.status, headers: [...r.headers].filter(([k]) => k !== "date" && k !== "etag").sort(), body: r.text.split(link).join("LINK") });
      return { item: shape(item), gone: shape(gone) };
    };
    const off = await seen({});
    const on = await seen(ON);
    expect(off.item.status).toBe(200);
    expect(off).toEqual(on);
    expect(Object.fromEntries(off.item.headers)["content-security-policy"]).toContain("frame-ancestors 'none'");
    expect(Object.fromEntries(off.gone.headers)["content-security-policy"]).toContain("frame-ancestors 'none'");
  });
});

describe("the Tours page", () => {
  it("with EMBEDDING=on is the page and script of before the switch, byte for byte, served as built", async () => {
    // The page carries the version it was built as; the pin was taken at 0.1.92, so the version is put back to that before comparing.
    // And the bar's account menu (test/dash-checks.ts) is put back to the bare username of before.
    expect(await hashOf(withoutAccountMenu(TOURS_HTML).split(VERSION).join("0.1.92"))).toEqual(TOURS_HTML_BEFORE);
    expect(await hashOf(withoutBackLink(TOURS_JS))).toEqual(TOURS_JS_BEFORE);
    expect(DASH_PAGES.find((p) => p.path === "/tours")).toEqual({ path: "/tours", html: TOURS_HTML, script: { path: "/dash/tours.js", body: TOURS_JS } });
    expect(dashPagesFor({ embedding: true })).toBe(DASH_PAGES);
    for (const config of [ON, { ...ON, hosts: TWO }]) {
      const { deps } = await makeDeps(config);
      const origin = config.hosts ? APP : undefined;
      const html = await send(deps, "GET", "/tours", origin === undefined ? {} : { origin });
      const js = await send(deps, "GET", "/dash/tours.js", origin === undefined ? {} : { origin });
      expect([html.status, html.text, js.status, js.text]).toEqual([200, TOURS_HTML, 200, TOURS_JS]);
      expect(html.text).toContain('id="embed-dialog"');
      expect(js.text).toContain('items.push({ text: TEXT.embed, kind: "embed" })');
    }
  });

  it("with embedding off has no Embed box, button, snippet or word of embedding, in its document or its script", async () => {
    expect(dashPagesFor({}).find((p) => p.path === "/tours")).toBe(TOURS_PAGE_NO_EMBED);
    expect(dashPagesFor({}).map((p) => p.path)).toEqual(DASH_PAGES.map((p) => p.path));
    for (const config of [{}, { hosts: TWO }] as Partial<Config>[]) {
      const { deps } = await makeDeps(config);
      const origin = config.hosts ? APP : undefined;
      const html = await send(deps, "GET", "/tours", origin === undefined ? {} : { origin });
      const js = await send(deps, "GET", "/dash/tours.js", origin === undefined ? {} : { origin });
      expect([html.status, html.text, js.status, js.text]).toEqual([200, TOURS_HTML_NO_EMBED, 200, TOURS_JS_NO_EMBED]);
      // As every dashboard page: no database or storage call.
      expect([html.calls, js.calls]).toEqual([0, 0]);
      for (const text of [html.text, js.text]) {
        expect(text).not.toMatch(/embed/i);
        expect(text).not.toMatch(/iframe/i);
        expect(text).not.toContain("Copy the code");
        expect(text).not.toContain("How it looks");
      }
      expect(html.text).toContain('"More" holds: Sharing, Chapters, Publish changes, Unpublish, Delete.');
      for (const text of [html.text, js.text]) for (const trace of ["Fixed size", "Width in pixels", "Fit the page", "aspect-ratio", "240 to 2400"]) expect(text, trace).not.toContain(trace);
    }
    // Byte for byte the page and script of before the size choice (the version put back to the pin's, as above).
    expect(await hashOf(withoutAccountMenu(TOURS_HTML_NO_EMBED).split(VERSION).join("0.1.92"))).toEqual(TOURS_HTML_NO_EMBED_PIN);
    expect(await hashOf(withoutBackLink(TOURS_JS_NO_EMBED))).toEqual(TOURS_JS_NO_EMBED_PIN);
  });

  it("with embedding off, every other dashboard page and file is the same as with it on", async () => {
    for (const p of DASH_PAGES.filter((p) => p.path !== "/tours")) {
      const off = await makeDeps({});
      const on = await makeDeps(ON);
      const a = await send(off.deps, "GET", p.path);
      const b = await send(on.deps, "GET", p.path);
      expect([a.status, a.text, [...a.headers].sort()], p.path).toEqual([b.status, b.text, [...b.headers].sort()]);
    }
  });

  it("the Tours page's headers are the same in both modes, on one address and on two", async () => {
    for (const hosts of [null, TWO]) {
      const origin = hosts === null ? {} : { origin: APP };
      const off = await send((await makeDeps({ hosts })).deps, "GET", "/tours", origin);
      const on = await send((await makeDeps({ ...ON, hosts })).deps, "GET", "/tours", origin);
      expect([...off.headers].filter(([k]) => k !== "date").sort()).toEqual([...on.headers].filter(([k]) => k !== "date").sort());
    }
  });

  it("the tours list the page reads carries no snippet in either mode", async () => {
    for (const config of [{}, ON]) {
      const { deps, a } = await world(config);
      await published(deps, a.token);
      const list = await send(deps, "GET", "/api/v1/tours", { token: a.token });
      expect(list.status).toBe(200);
      expect(list.text).not.toMatch(/iframe|embed/i);
    }
  });
});

describe("EMBEDDING on Workers", () => {
  type Entry = {
    depsFromEnv(env: Record<string, unknown>, hosts: null): { config: Record<string, unknown> };
    default: { fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Response | Promise<Response> };
  };
  const load = import.meta.glob("../src/cloudflare/entry.ts");
  const entry = async () => (await load["../src/cloudflare/entry.ts"]()) as Entry;

  it("the var switches embedding on only as the exact text on; unset, empty, off and anything else leave the config without it", async () => {
    const e = await entry();
    const config = (env: Record<string, unknown>) => e.depsFromEnv({ DB: {}, DRAFTS: {}, PUB: {}, ...env }, null).config;
    expect(config({ EMBEDDING: "on" }).embedding).toBe(true);
    for (const v of [undefined, "", "off", "On", " on", "yes", "true", 1, true]) expect("embedding" in config({ EMBEDDING: v }), JSON.stringify(v)).toBe(false);
  });

  // End to end through the Worker's own fetch, on the test database: only under the Workers runtime.
  it.runIf(typeof navigator !== "undefined" && navigator.userAgent === "Cloudflare-Workers")("a tour's page through the Worker: frame-ancestors with the var unset, empty or off, none with it on", async () => {
    const e = await entry();
    const { deps, a } = await world();
    const p = await published(deps, a.token);
    const name = "cloudflare:workers";
    const { env } = (await import(/* @vite-ignore */ name)) as { env: Record<string, unknown> };
    const get = async (extra: Record<string, unknown>, slug: string) => {
      const r = await e.default.fetch(new Request(`https://tours.example.com/t/${slug}`), { ...env, PUBLIC_IMAGE_BASE: "", ...extra }, {});
      await r.arrayBuffer();
      return { status: r.status, csp: r.headers.get("content-security-policy"), xfo: r.headers.get("x-frame-options") };
    };
    for (const extra of [{}, { EMBEDDING: "off" }, { EMBEDDING: "" }]) {
      expect(await get(extra, p.slug), JSON.stringify(extra)).toEqual({ status: 200, csp: `${PAGE_CSP}; frame-ancestors 'self'`, xfo: null });
      expect(await get(extra, "abcdefghij"), JSON.stringify(extra)).toEqual({ status: 404, csp: `${PAGE_CSP}; frame-ancestors 'self'`, xfo: null });
    }
    expect(await get({ EMBEDDING: "on" }, p.slug)).toEqual({ status: 200, csp: PAGE_CSP, xfo: null });
    expect(await get({ EMBEDDING: "on" }, "abcdefghij")).toEqual({ status: 404, csp: PAGE_CSP, xfo: null });
    expect(await get({ EMBEDDING: "on", TOURS_HOST: "tours.example.com", APP_HOST: "app.example.com" }, p.slug)).toEqual({ status: 200, csp: PAGE_CSP, xfo: null });
    expect(await get({ TOURS_HOST: "tours.example.com", APP_HOST: "app.example.com" }, p.slug)).toEqual({ status: 200, csp: `${PAGE_CSP}; frame-ancestors ${APP}`, xfo: null });
  });

  it("a value that is neither on nor off never stops the Worker, and its one line is logged once per isolate without the value", async () => {
    const e = await entry();
    const logged = vi.spyOn(console, "error").mockImplementation(() => {});
    const db = { prepare: () => ({ first: async () => ({ ok: 1 }) }) };
    for (const value of ["made-up", "ON", 42]) {
      const health = await e.default.fetch(new Request("https://tours.example.com/healthz"), { DB: db, DRAFTS: {}, PUB: {}, PUBLIC_IMAGE_BASE: "", EMBEDDING: value }, {});
      expect([health.status, await health.text()], JSON.stringify(value)).toEqual([200, '{"ok":true}']);
    }
    const lines = logged.mock.calls.map((c) => String(c[0]));
    expect(lines.filter((l) => l.includes("EMBEDDING"))).toEqual([EMBEDDING_UNUSABLE]);
    for (const l of lines) expect(l.toLowerCase()).not.toContain("made-up");
  });
});
