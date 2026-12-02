// The way back to the dashboard from a shared page its owner opened from the dashboard
// (src/back-link.ts): the dashboard's own "view" links carry the fragment FROM_DASHBOARD, never
// a link meant for sharing; a page opened with it shows "Back to dashboard", which leads to
// GET /dashboard/<kind> on the page's own address, and that answers a redirect to the dashboard's
// page for that kind on the app address from the configuration alone. The scripts' behaviour is
// in test/node-back-link.test.ts. Runs on both targets.
import { describe, expect, it } from "vitest";
import { makeDeps } from "#harness";
import { BACK_PATHS, BACK_TO_DASHBOARD, FROM_DASHBOARD } from "../src/back-link.ts";
import { GIFS_JS, IMAGES_JS } from "../src/dash/media.ts";
import { TOURS_JS, TOURS_JS_NO_EMBED } from "../src/dash/tours.ts";
import { SHARE_JS_PATH } from "../src/media-assets.ts";
import { sharePageHtml, type ShareItem } from "../src/media-page.ts";
import type { Hosts } from "../src/hosts.ts";
import { send } from "./bundle.ts";

const TWO: Hosts = { tours: "tours.example.com", app: "app.example.com" };
const THREE: Hosts = { ...TWO, img: "img.example.com" };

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

describe("the way back to the dashboard", () => {
  it("is one fragment, one sentence and one path per kind", () => {
    expect(FROM_DASHBOARD).toBe("#from=dashboard");
    expect(BACK_TO_DASHBOARD).toBe("Back to dashboard");
    expect(BACK_PATHS).toEqual({ tours: "/dashboard/tours", images: "/dashboard/images", gifs: "/dashboard/gifs" });
  });

  it("on one address, GET /dashboard/<kind> sends the browser to that dashboard page, whatever the query; another kind is not found", async () => {
    const { deps } = await makeDeps();
    for (const [kind, page] of [["tours", "/tours"], ["images", "/images"], ["gifs", "/gifs"]]) {
      const r = await send(deps, "GET", `/dashboard/${kind}?next=https://evil.example.net/`);
      expect([r.status, r.headers.get("location"), r.headers.get("cache-control"), r.headers.get("referrer-policy"), r.bytes.length], kind).toEqual([302, page, "no-store", "no-referrer", 0]);
      expect(r.calls, kind).toBe(0);
    }
    for (const bad of ["/dashboard/admin", "/dashboard/", "/dashboard/tours/x", "/dashboard/TOURS"]) expect((await send(deps, "GET", bad)).status, bad).toBe(404);
  });

  it("with addresses of their own, it leads from the tours, the img and the app address to the app address's page, from the configuration alone", async () => {
    const { deps } = await makeDeps({ hosts: THREE });
    for (const origin of ["https://tours.example.com", "https://img.example.com", "https://app.example.com"]) {
      const r = await send(deps, "GET", "/dashboard/images", { origin });
      expect([r.status, r.headers.get("location")], origin).toEqual([302, "https://app.example.com/images"]);
    }
    expect((await send(deps, "GET", "/dashboard/tours", { origin: "https://evil.example.net" })).status).toBe(421);
  });

  it("the dashboard's view links carry the fragment, and Copy link and the embed code never do", () => {
    for (const [name, js] of [["tours", TOURS_JS], ["tours without embedding", TOURS_JS_NO_EMBED], ["images", IMAGES_JS], ["gifs", GIFS_JS]] as const) {
      // Once, in the one helper that makes a row's view link (its name, and an item's preview).
      expect(js.split(FROM_DASHBOARD).length - 1, name).toBe(1);
      expect(js, name).toContain(`a.setAttribute("href", link + ${JSON.stringify(FROM_DASHBOARD)});`);
      // Copy link copies the link itself.
      expect(js, name).toContain("copyLink(copy, link,");
    }
    // The embed code and its preview are made from the tour's link, which holds no fragment.
    expect(TOURS_JS).toContain("var link = linkOf(t);");
    expect(TOURS_JS).not.toMatch(/linkOf\(t\) \+/);
  });

  it("every shared item's page loads the share script, which draws the link: images, GIFs, MP4s, restricted ones too", () => {
    const tag = `<script src="${SHARE_JS_PATH}" defer></script>`;
    const pages = [
      sharePageHtml(item(), "https://tours.example.com"),
      sharePageHtml(item({ kind: "clip", contentType: "image/gif", durationMs: 1500 }), "https://tours.example.com"),
      sharePageHtml(item({ kind: "clip", contentType: "video/mp4", durationMs: 12_000 }), "https://tours.example.com"),
      sharePageHtml(item({ access: "people" }), "https://tours.example.com", "viewer@example.com"),
    ];
    for (const html of pages) {
      expect(html.split(tag)).toHaveLength(2);
      // Nothing about the dashboard is in the page itself: the script draws the link only with the fragment.
      expect(html).not.toContain(BACK_TO_DASHBOARD);
      expect(html).not.toContain("/dashboard/");
    }
  });
});
