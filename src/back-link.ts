// The way back to the dashboard from a shared page its owner opened from the dashboard.
//
// Shared pages (a tour's page, an image's or a clip's page, restricted ones too) live on other
// addresses than the dashboard and never know who is looking: no cookie of the dashboard is ever
// sent there. So the dashboard says where a page was opened from in the address's fragment, which
// never reaches a server, a log or a referrer: every link the dashboard offers to view an item
// (its name on the Tours, Images and GIFs pages, and an item's preview) ends with FROM_DASHBOARD.
// Copy link, the embed code and its preview never carry it. A page opened with it, in a window of
// its own (never inside a frame, never the offline copy of the zip export, never the editor's
// preview), takes the fragment out of its address and shows one small link, BACK_TO_DASHBOARD,
// to GET /dashboard/<kind> on its own address (BACK_PATHS). That route, on every address of the
// site, answers a redirect to the dashboard's page for that kind on the app address from the
// configuration alone (on a one-address site, the same address): never from the fragment, the
// request or anything a viewer sends. Nothing is added to what any other viewer sees: the pages'
// markup holds no trace of it, only the scripts every viewer loads.
//
// The Windows app can add the same fragment to its "Open in browser" address after publishing:
// the tour's link followed by exactly "#from=dashboard".
import type { Hono } from "hono";
import { originOf } from "./hosts.ts";
import type { Deps } from "./ports.ts";

/** The fragment the dashboard's own view links end with. */
export const FROM_DASHBOARD = "#from=dashboard";

/** The link's words, in one place (the owner may choose "Back to portal"). */
export const BACK_TO_DASHBOARD = "Back to dashboard";

/** Where the link leads, on the page's own address, for each kind of page. */
export const BACK_PATHS = { tours: "/dashboard/tours", images: "/dashboard/images", gifs: "/dashboard/gifs" } as const;

const PAGES: Readonly<Record<string, string>> = { tours: "/tours", images: "/images", gifs: "/gifs" };

export function backLinkRoutes(app: Hono, deps: Deps): void {
  /**
   * The redirect to the dashboard's page for the kind: on the app address (on a one-address
   * site, a path on this one). Any other kind is the plain 404. No database call, no cookie.
   */
  app.get("/dashboard/:kind", (c) => {
    const page = Object.hasOwn(PAGES, c.req.param("kind")) ? PAGES[c.req.param("kind")] : null;
    if (page === null) return c.notFound();
    const hosts = deps.config.hosts ?? null;
    const to = (hosts === null ? "" : originOf(hosts.app)) + page;
    return new Response(null, { status: 302, headers: { location: to, "cache-control": "no-store", "referrer-policy": "no-referrer" } });
  });
}
