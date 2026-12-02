// The clip editor's routes on the app address (card W4a, src/dash/clip.ts): its page for every item
// id of the API's shape (any other path under /gifs/ is the app's 404), its script and stylesheet,
// and its worker by the hashed path the build named. The page and its two files are fixed text with
// the dashboard's headers and the page's own policy, made with no database or storage call; the
// worker is read from the app's static files (deps.statics) with the dashboard's headers and its own
// policy. No answer here depends on who asks.
import type { Hono } from "hono";
import { withHome } from "../brand.ts";
import { CLIP_CSS, CLIP_JS } from "../clip/assets.ts";
import { DEFAULT_MEDIA_LIMITS } from "../media.ts";
import { RESTRICTED_SERVED_PARTS, PART_BYTES } from "../limits.ts";
import { ACCOUNT_PAGE_HEADERS } from "../pages.ts";
import type { Deps } from "../ports.ts";
import { withSource } from "../source.ts";
import { IMMUTABLE } from "./image-editor-routes.ts";
import { CLIP_PATH, CLIP_SCRIPT_PATH, CLIP_STYLE_PATH, CLIP_WORKER_CSP, CLIP_WORKER_PATH, clipCsp, clipHtml } from "./clip.ts";

/** The route of the worker file: its name and the 16 hex characters of its content's hash. */
export const CLIP_WORKER_ROUTE = "/dash/:file{clip-worker\\.[0-9a-f]{16}\\.js}";

const JS = "text/javascript; charset=utf-8";

export function clipRoutes(app: Hono, deps: Deps): void {
  const config = deps.config;
  const maxBytes = config.mediaClipMaxBytes ?? DEFAULT_MEDIA_LIMITS.clipMaxBytes;
  // Made once: the document is the same for every item and everyone on this site.
  const html = withHome(withSource(clipHtml({ maxBytes, restrictedMaxBytes: RESTRICTED_SERVED_PARTS * PART_BYTES }), config.sourceUrl), config.homeUrl);
  const pageHeaders = { ...ACCOUNT_PAGE_HEADERS, "content-security-policy": clipCsp(config), "content-type": "text/html; charset=utf-8" };
  app.get("/gifs/:id/edit", (c) => (CLIP_PATH.test(new URL(c.req.url).pathname) ? new Response(html, { status: 200, headers: pageHeaders }) : c.notFound()));
  app.get(CLIP_SCRIPT_PATH, () => new Response(CLIP_JS, { status: 200, headers: { ...ACCOUNT_PAGE_HEADERS, "content-type": JS } }));
  app.get(CLIP_STYLE_PATH, () => new Response(CLIP_CSS, { status: 200, headers: { ...ACCOUNT_PAGE_HEADERS, "content-type": "text/css; charset=utf-8" } }));
  app.get(CLIP_WORKER_ROUTE, async (c) => {
    const path = new URL(c.req.url).pathname;
    const bytes = path === CLIP_WORKER_PATH ? ((await deps.statics?.get(path)) ?? null) : null;
    if (bytes === null) return c.notFound();
    // Named by its content and holding no one's data: a browser may keep it for good, as the image editor's files.
    return new Response(bytes.slice(), { status: 200, headers: { ...ACCOUNT_PAGE_HEADERS, "cache-control": IMMUTABLE, "content-security-policy": CLIP_WORKER_CSP, "content-type": JS } });
  });
}
