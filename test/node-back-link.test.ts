// "Back to dashboard" on a shared image's or clip's page (SHARE_JS, src/media-assets.ts): the
// script run in a fresh Node `vm` context against the stand-in document (test/pages-dom.ts) made
// from the page's exact HTML. The player's part is in test/node-player-embed.test.ts. What this
// leaves unproven, for docs/dashboard-browser-check.md: the link's place on a real screen. Node
// only: the Workers runtime runs no code from a string.
import vm from "node:vm";
import { describe, expect, it } from "vitest";
import { BACK_TO_DASHBOARD, FROM_DASHBOARD } from "../src/back-link.ts";
import { SHARE_JS } from "../src/media-assets.ts";
import { sharePageHtml, type ShareItem } from "../src/media-page.ts";
import { FakeDocument, type FakeElement } from "./pages-dom.ts";

const item = (over: Partial<ShareItem> = {}): ShareItem => ({
  id: "med_" + "1".repeat(24),
  workspaceId: "ws_" + "1".repeat(24),
  kind: "image",
  contentType: "image/png",
  bytes: 1000,
  width: 640,
  height: 400,
  durationMs: null,
  title: "Loot window",
  sharedAt: Date.UTC(2026, 10, 19),
  access: "public",
  parts: ["k"],
  preview: null,
  credit: 0,
  brand: null,
  stamped: false,
  link: "abcdefghijkl",
  ...over,
});

function run(html: string, opts: { path: string; hash: string; framed?: boolean | "throws"; referrer?: string }) {
  const doc = new FakeDocument(html);
  Object.defineProperty(doc, "referrer", { value: opts.referrer ?? "" });
  const replaced: unknown[] = [];
  const win: Record<string, unknown> = {};
  win.self = win;
  if (opts.framed === "throws") Object.defineProperty(win, "top", { get() { throw new Error("a frame of another origin"); } });
  else win.top = opts.framed === true ? {} : win;
  const context: Record<string, unknown> = {
    document: doc,
    window: win,
    location: { origin: "https://tours.example.com", pathname: opts.path, search: "", hash: opts.hash },
    history: { state: null, replaceState: (_s: unknown, _t: unknown, url: unknown) => replaced.push(url) },
  };
  vm.runInContext(SHARE_JS, vm.createContext(context), { filename: "share.js" });
  const links = doc.root.all().filter((e: FakeElement) => e.tagName === "a" && e.textContent === BACK_TO_DASHBOARD);
  return { doc, replaced, links };
}

describe("Back to dashboard on a shared item's page", () => {
  it("with the dashboard's fragment: one link at the end of the header to the dashboard's page of that kind, and the fragment taken out of the address", () => {
    for (const [it_, path, href] of [[item(), "/i/abcdefghijkl", "/dashboard/images"], [item({ kind: "clip", contentType: "image/gif", durationMs: 1500 }), "/r/abcdefghijkl", "/dashboard/gifs"], [item({ kind: "clip", contentType: "video/mp4", durationMs: 9000 }), "/r/abcdefghijkl", "/dashboard/gifs"]] as const) {
      const r = run(sharePageHtml(it_, "https://tours.example.com"), { path, hash: FROM_DASHBOARD });
      expect(r.links, path).toHaveLength(1);
      const a = r.links[0];
      expect([a.getAttribute("href"), a.className, a.parent?.tagName, a.parent?.className]).toEqual([href, "back", "header", "top"]);
      expect(a.parent!.children.filter((c) => (c as FakeElement).tagName !== undefined).at(-1)).toBe(a);
      expect(r.replaced).toEqual([path]);
    }
  });

  it("a restricted item's page shows it the same way", () => {
    const r = run(sharePageHtml(item({ access: "people" }), "https://tours.example.com", "viewer@example.com"), { path: "/i/abcdefghijkl", hash: FROM_DASHBOARD });
    expect(r.links.map((a) => a.getAttribute("href"))).toEqual(["/dashboard/images"]);
  });

  it("without the fragment, with another one, or inside a frame, there is no link and the address is left alone", () => {
    for (const [hash, framed] of [["", false], ["#from=dashboard2", false], ["#chapter-1", false], [FROM_DASHBOARD, true], [FROM_DASHBOARD, "throws"]] as const) {
      const r = run(sharePageHtml(item(), "https://tours.example.com"), { path: "/i/abcdefghijkl", hash, framed });
      expect(r.links, `${hash} ${framed}`).toEqual([]);
      expect(r.replaced, `${hash} ${framed}`).toEqual([]);
    }
  });

  it("a page whose address is no item's page shows nothing", () => {
    const r = run(sharePageHtml(item(), "https://tours.example.com"), { path: "/x/abcdefghijkl", hash: FROM_DASHBOARD });
    expect(r.links).toEqual([]);
  });

  it("a page reached from another site's page shows no link, even with the fragment; from this address, or with no referrer, it does", () => {
    const html = sharePageHtml(item(), "https://tours.example.com");
    for (const [referrer, shown] of [["https://chat.example.net/room/1", false], ["http://tours.example.com/", false], ["https://tours.example.com.evil.example.net/x", false], ["https://tours.example.com/i/other", true], ["", true]] as const) {
      const r = run(html, { path: "/i/abcdefghijkl", hash: FROM_DASHBOARD, referrer });
      expect(r.links.length, referrer).toBe(shown ? 1 : 0);
    }
  });
});
