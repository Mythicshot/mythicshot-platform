// The image editor's routes on the app address (card I1, src/dash/image-editor.ts): its page for every
// item id of the API's shape (any other path under /images/ is the app's 404), and its four static
// files (script, stylesheet, annotation font and that font's licence) by the hashed addresses the
// build named. The page is fixed text with the dashboard's headers and its own policy, made with no
// database or storage call; each file is read from the app's static files (deps.statics: the Node
// build's module, or the Worker's ASSETS binding) with the dashboard's headers, never from the
// Worker's own script. No answer here depends on who asks.
import type { Hono } from "hono";
import { withHome } from "../brand.ts";
import { IMAGE_FILES } from "../image/assets.ts";
import { DEFAULT_MEDIA_LIMITS } from "../media.ts";
import { RESTRICTED_SERVED_PARTS, PART_BYTES } from "../limits.ts";
import { ACCOUNT_PAGE_HEADERS } from "../pages.ts";
import type { Deps } from "../ports.ts";
import { withSource } from "../source.ts";
import { IMAGE_EDITOR_PATH, imageEditorCsp, imageEditorHtml } from "./image-editor.ts";

/** The route of the editor's static files: their names and the 16 hex characters of their content's hash. */
export const IMAGE_FILES_ROUTE = "/dash/:file{(?:image-editor\\.[0-9a-f]{16}\\.(?:js|css)|annotation\\.[0-9a-f]{16}\\.ttf|annotation-licence\\.[0-9a-f]{16}\\.txt)}";

/** The files' caching: each address names its content, so its answer never changes. */
export const IMMUTABLE = "public, max-age=31536000, immutable";

/** Each file's type, by its extension. */
const TYPES: Record<string, string> = { js: "text/javascript; charset=utf-8", css: "text/css; charset=utf-8", ttf: "font/ttf", txt: "text/plain; charset=utf-8" };

export function imageEditorRoutes(app: Hono, deps: Deps): void {
  const config = deps.config;
  const maxBytes = config.mediaImageMaxBytes ?? DEFAULT_MEDIA_LIMITS.imageMaxBytes;
  // Made once: the document is the same for every item and everyone on this site.
  const html = withHome(withSource(imageEditorHtml({ maxBytes, restrictedMaxBytes: RESTRICTED_SERVED_PARTS * PART_BYTES }), config.sourceUrl), config.homeUrl);
  const pageHeaders = { ...ACCOUNT_PAGE_HEADERS, "content-security-policy": imageEditorCsp(config), "content-type": "text/html; charset=utf-8" };
  app.get("/images/:id/edit", (c) => (IMAGE_EDITOR_PATH.test(new URL(c.req.url).pathname) ? new Response(html, { status: 200, headers: pageHeaders }) : c.notFound()));
  app.get(IMAGE_FILES_ROUTE, async (c) => {
    const path = new URL(c.req.url).pathname;
    // Only a file of this build: another build's hash is no file, without asking the store.
    const bytes = IMAGE_FILES[path] !== undefined ? ((await deps.statics?.get(path)) ?? null) : null;
    if (bytes === null) return c.notFound();
    const ext = path.slice(path.lastIndexOf(".") + 1);
    // Named by its content and holding no one's data: a browser may keep it for good.
    return new Response(bytes.slice(), { status: 200, headers: { ...ACCOUNT_PAGE_HEADERS, "cache-control": IMMUTABLE, "content-type": TYPES[ext] } });
  });
}
