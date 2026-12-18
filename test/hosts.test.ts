// Which address answers what: one row per route in the route table, sent to the app in
// one-address mode and, in two-address mode, to the tours address, the app address and
// a host the install does not serve; and with the optional img address set, to it too.
import { Hono } from "hono";
import { CLIP_WORKER_PATH } from "../src/clip/assets.ts";
import { CLIP_WORKER_ROUTE } from "../src/dash/clip-routes.ts";
import { IMAGE_FILES_ROUTE } from "../src/dash/image-editor-routes.ts";
import { IMAGE_SCRIPT_PATH } from "../src/image/assets.ts";
import { describe, expect, it } from "vitest";
import { makeDeps, seedWorkspace } from "#harness";
import { createApp } from "../src/app.ts";
import { setClientAddress } from "../src/client.ts";
import { DASH_LINK_PAGES, DASH_PAGES, TERMS_PAGE } from "../src/dash/routes.ts";
import { ADMIN_BILLING_ROUTE_KEYS, BILLING_ROUTE_KEYS, withBilling } from "./fake-stripe.ts";
import { SIGNUP_ROUTE_KEYS, withSignup } from "./signup-kit.ts";
import { IDEAS_ROUTE_KEYS, withIdeas } from "./ideas-kit.ts";
import { HOST_RULES, hostGate, type HostRule } from "../src/host-gate.ts";
import { HOST_ROLES, type HostRole, type Hosts } from "../src/hosts.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE } from "../src/sessions.ts";
import { VERSION } from "../src/version.ts";
import { count, fixtures, send, uploadTour, type Call, type Json } from "./bundle.ts";

const HOSTS: Hosts = { tours: "tours.example.com", app: "app.example.com" };
const THREE: Hosts = { ...HOSTS, img: "img.example.com" };
const TOURS = "https://tours.example.com";
const APP = "https://app.example.com";
const IMG = "https://img.example.com";

/** The two ids GET /api/v1/me names for a seeded workspace's first token, as its JSON writes them: the workspace's and its owner's. */
async function idsOf(deps: Deps, workspaceId: string): Promise<string> {
  const owner = await deps.db.first<{ id: string }>("SELECT id FROM user WHERE workspace_id = ?", [workspaceId]);
  return `"workspace_id":"${workspaceId}","account_id":"${owner!.id}"`;
}
const UNKNOWN = "https://evil.example.net";
const OTHER = "https://other.example.net"; // any host, for one-address mode
const CODE = "correct-horse-battery-staple";
const NOT_FOUND = '{"error":"not_found"}';
const TOUR = "tour_0123456789abcdef01234567";
const UPLOAD = "up_0123456789abcdef01234567";
const MEDIA = "med_0123456789abcdef01234567";
const STEP = "st_0123456789abcdef01234567";
const SESSION = "ses_0123456789abcdef01234567";
const WORKSPACE = "ws_0123456789abcdef01234567";
const ACCOUNT = "usr_0123456789abcdef01234567";
const TOKEN = "tok_0123456789abcdef01234567";
const INVITE = "inv_0123456789abcdef01234567";

type Row = {
  method: string;
  path: string;
  /** A JSON body; the request then also carries its own address as Origin, as the wizard's page does. */
  body?: unknown;
  /**
   * The expected status: one-address mode on any host, the tours address, the app address,
   * an unknown host, and the img address (set beside the other two, which answer the same
   * with it as without it).
   */
  one: number;
  tours: number;
  app: number;
  unknown: number;
  img: number;
  /** The tours address when the img address is set beside it: as `tours` unless given (a media route moves to the img address). */
  toursImg?: number;
};

const api = (method: string, path: string): Row => ({ method, path, one: 401, tours: 401, app: 401, unknown: 421, img: 404 });
const wizard = (method: string, path: string, status: number, body?: unknown): Row => ({ method, path, body, one: status, tours: status, app: 404, unknown: 421, img: 404 });
const session = (method: string, path: string, status: number, body?: unknown): Row => ({ method, path, body, one: status, tours: 404, app: status, unknown: 421, img: 404 });
/** A sign-in page or one of its files: static, on the app address only (on any host in one-address mode). */
const page = (path: string): Row => ({ method: "GET", path, one: 200, tours: 404, app: 200, unknown: 421, img: 404 });
/** A visitor proving an address (src/viewers.ts): on the tours address only (on any host in one-address mode). */
const viewer = (method: string, path: string, status: number, body?: unknown): Row => ({ method, path, body, one: status, tours: status, app: 404, unknown: 421, img: 404 });
/** An admin route: the one 404 to anyone but an admin's session, and on the app address only. */
const admin = (method: string, path: string, body?: unknown): Row => ({ method, path, body, one: 404, tours: 404, app: 404, unknown: 421, img: 404 });

/**
 * A shared item's page, file, download or preview, or the pages' stylesheet and script: rule
 * `media`. The sample link id is one nobody has, so an item route answers the 404 page
 * wherever it answers at all; the two files answer 200.
 */
/** One of the brand's files that every address serves (rule `every`): the tab icon, Manrope and its licence. */
const everywhere = (path: string): Row => ({ method: "GET", path, one: 200, tours: 200, app: 200, unknown: 421, img: 200 });
const media = (path: string, status: number): Row => ({ method: "GET", path, one: status, tours: status, app: 404, unknown: 421, img: status, toursImg: 404 });
const LINK = "abcdefghijklmnopqrst";
/** A request of the media viewer scope: rule `media` too, with a method and a body. */
const mediaViewer = (method: string, path: string, status: number, body?: unknown): Row => ({ method, path, body, one: status, tours: status, app: 404, unknown: 421, img: status, toursImg: 404 });

/** Keyed like HOST_RULES: "<METHOD> <route path>" exactly as in the route table. */
const ROWS: Record<string, Row> = {
  "GET /healthz": { method: "GET", path: "/healthz", one: 200, tours: 200, app: 200, unknown: 200, img: 200 },
  "GET /setup": wizard("GET", "/setup", 200),
  "GET /setup/setup.css": wizard("GET", "/setup/setup.css", 200),
  "GET /setup/setup.js": wizard("GET", "/setup/setup.js", 200),
  "POST /setup/check": wizard("POST", "/setup/check", 204, { code: CODE }),
  // The right code with no workspace name: the wizard's own 400, and nothing is claimed.
  "POST /setup/claim": wizard("POST", "/setup/claim", 400, { code: CODE }),
  "GET /api/v1/setup/connected": api("GET", "/api/v1/setup/connected"),
  "POST /api/v1/uploads": api("POST", "/api/v1/uploads"),
  "PUT /api/v1/uploads/:id/steps/:n": api("PUT", `/api/v1/uploads/${UPLOAD}/steps/1`),
  "PUT /api/v1/uploads/:id/logo": api("PUT", `/api/v1/uploads/${UPLOAD}/logo`),
  "POST /api/v1/uploads/:id/commit": api("POST", `/api/v1/uploads/${UPLOAD}/commit`),
  "DELETE /api/v1/uploads/:id": api("DELETE", `/api/v1/uploads/${UPLOAD}`),
  "POST /api/v1/uploads/:id/steps/:n/address": api("POST", `/api/v1/uploads/${UPLOAD}/steps/1/address`),
  "POST /api/v1/uploads/:id/steps/:n/landed": api("POST", `/api/v1/uploads/${UPLOAD}/steps/1/landed`),
  "POST /api/v1/media": api("POST", "/api/v1/media"),
  "PUT /api/v1/media/:id/parts/:n": api("PUT", `/api/v1/media/${MEDIA}/parts/0`),
  "GET /api/v1/uploads/direct": api("GET", "/api/v1/uploads/direct"),
  "POST /api/v1/media/:id/parts/:n/address": api("POST", `/api/v1/media/${MEDIA}/parts/0/address`),
  "POST /api/v1/media/:id/parts/:n/landed": api("POST", `/api/v1/media/${MEDIA}/parts/0/landed`),
  "PUT /api/v1/media/:id/preview": api("PUT", `/api/v1/media/${MEDIA}/preview`),
  "POST /api/v1/media/:id/commit": api("POST", `/api/v1/media/${MEDIA}/commit`),
  "POST /api/v1/media/:id/replace": api("POST", `/api/v1/media/${MEDIA}/replace`),
  "DELETE /api/v1/media/:id": api("DELETE", `/api/v1/media/${MEDIA}`),
  "GET /api/v1/media": api("GET", "/api/v1/media"),
  "GET /api/v1/media/:id": api("GET", `/api/v1/media/${MEDIA}`),
  "GET /api/v1/media/:id/preview": api("GET", `/api/v1/media/${MEDIA}/preview`),
  "GET /api/v1/me": api("GET", "/api/v1/me"),
  "GET /api/v1/usage": api("GET", "/api/v1/usage"),
  "GET /api/v1/usage/largest": api("GET", "/api/v1/usage/largest"),
  "GET /api/v1/tours": api("GET", "/api/v1/tours"),
  "PATCH /api/v1/tours/:id": api("PATCH", `/api/v1/tours/${TOUR}`),
  "DELETE /api/v1/tours/:id": api("DELETE", `/api/v1/tours/${TOUR}`),
  "GET /api/v1/tours/:id/steps/:step_id/image": api("GET", `/api/v1/tours/${TOUR}/steps/${STEP}/image`),
  "POST /api/v1/tours/:id/publish": api("POST", `/api/v1/tours/${TOUR}/publish`),
  "GET /api/v1/tours/:id/access": api("GET", `/api/v1/tours/${TOUR}/access`),
  "PUT /api/v1/tours/:id/access": session("PUT", `/api/v1/tours/${TOUR}/access`, 401),
  "GET /api/v1/media/:id/access": api("GET", `/api/v1/media/med_${"0".repeat(24)}/access`),
  "PUT /api/v1/media/:id/access": session("PUT", `/api/v1/media/med_${"0".repeat(24)}/access`, 401),
  // An item's own file for the clip and image editors (src/media-file.ts): a session alone, so on the app address only.
  "GET /api/v1/media/:id/file": session("GET", `/api/v1/media/med_${"0".repeat(24)}/file`, 401),
  "POST /api/v1/tours/:id/unpublish": api("POST", `/api/v1/tours/${TOUR}/unpublish`),
  "GET /api/v1/tours/:id/chapters": api("GET", `/api/v1/tours/${TOUR}/chapters`),
  "PUT /api/v1/tours/:id/chapters": api("PUT", `/api/v1/tours/${TOUR}/chapters`),
  "GET /api/v1/tours/:id/draft": api("GET", `/api/v1/tours/${TOUR}/draft`),
  "GET /api/v1/tours/:id/logo": api("GET", `/api/v1/tours/${TOUR}/logo`),
  "PATCH /api/v1/tours/:id/steps/:step_id": api("PATCH", `/api/v1/tours/${TOUR}/steps/${STEP}`),
  "PATCH /api/v1/tours/:id/settings": api("PATCH", `/api/v1/tours/${TOUR}/settings`),
  "PUT /api/v1/tours/:id/chapters/:chapter_id/steps": api("PUT", `/api/v1/tours/${TOUR}/chapters/ch_${"0".repeat(24)}/steps`),
  "POST /api/v1/tours/:id/steps/:step_id/duplicate": api("POST", `/api/v1/tours/${TOUR}/steps/${STEP}/duplicate`),
  "PUT /api/v1/tours/:id/steps/:step_id/image": api("PUT", `/api/v1/tours/${TOUR}/steps/${STEP}/image`),
  "POST /api/v1/tours/:id/chapters/:chapter_id/steps": api("POST", `/api/v1/tours/${TOUR}/chapters/ch_${"0".repeat(24)}/steps`),
  "GET /api/v1/tours/:id/changes": api("GET", `/api/v1/tours/${TOUR}/changes`),
  // Going back to the previous published version, and removing it (src/kept.ts): a signed-in session only.
  "POST /api/v1/tours/:id/go-back": session("POST", `/api/v1/tours/${TOUR}/go-back`, 401),
  "DELETE /api/v1/tours/:id/previous": session("DELETE", `/api/v1/tours/${TOUR}/previous`, 401),
  // Signing in and the session: on the app address only. Asking for a link answers 200
  // for any well-formed address; a code nobody was given is the one refusal; the rest
  // need a session and answer 401 without one.
  "POST /api/v1/signin/request": session("POST", "/api/v1/signin/request", 200, { email: "nobody@example.com" }),
  "POST /api/v1/signin/complete": session("POST", "/api/v1/signin/complete", 403, { code: "dpl_" + "0".repeat(40) }),
  "GET /api/v1/session": session("GET", "/api/v1/session", 401),
  "GET /api/v1/sessions": session("GET", "/api/v1/sessions", 401),
  "DELETE /api/v1/sessions/:id": session("DELETE", `/api/v1/sessions/${SESSION}`, 401),
  "POST /api/v1/signout": session("POST", "/api/v1/signout", 401),
  "POST /api/v1/signout/everywhere": session("POST", "/api/v1/signout/everywhere", 401),
  // Changing the email address takes a session alone: 401 without one, and on the app address only.
  "POST /api/v1/account/email": session("POST", "/api/v1/account/email", 401, { email: "new@example.com" }),
  "POST /api/v1/account/email/confirm": session("POST", "/api/v1/account/email/confirm", 401, { code: "dpe_" + "0".repeat(40) }),
  // Download all my data takes a session alone: 401 without one, and on the app address only.
  "GET /api/v1/account/data": session("GET", "/api/v1/account/data", 401),
  "POST /api/v1/account/data": session("POST", "/api/v1/account/data", 401),
  "GET /api/v1/account/data/:ticket": session("GET", `/api/v1/account/data/${"0".repeat(76)}`, 401),
  // The workspace's credit line (src/credit.ts) takes a session alone: 401 without one, and on the app address only.
  "GET /api/v1/workspace/credit-line": session("GET", "/api/v1/workspace/credit-line", 401),
  "PUT /api/v1/workspace/credit-line": session("PUT", "/api/v1/workspace/credit-line", 401, { hidden: true }),
  // The workspace's brand (src/workspace-brand.ts): the same, its logo too.
  "GET /api/v1/workspace/brand": session("GET", "/api/v1/workspace/brand", 401),
  "PUT /api/v1/workspace/brand": session("PUT", "/api/v1/workspace/brand", 401, { link: null, colour_mode: "own", colour: null }),
  "GET /api/v1/workspace/brand/logo": session("GET", "/api/v1/workspace/brand/logo", 401),
  "PUT /api/v1/workspace/brand/logo": session("PUT", "/api/v1/workspace/brand/logo", 401, {}),
  "DELETE /api/v1/workspace/brand/logo": session("DELETE", "/api/v1/workspace/brand/logo", 401),
  "PUT /api/v1/workspace/brand/stamp": session("PUT", "/api/v1/workspace/brand/stamp", 401, { stamp: false, corner: "br" }),
  // The site's terms take a session alone: 401 without one, and on the app address only.
  "GET /api/v1/terms": session("GET", "/api/v1/terms", 401),
  "GET /api/v1/terms/agreed": session("GET", "/api/v1/terms/agreed", 401),
  "POST /api/v1/terms/agree": session("POST", "/api/v1/terms/agree", 401, { terms: "trm_" + "0".repeat(24) }),
  // Connecting the app: the app's two requests take no credential and answer on both
  // addresses (a code nobody has is the one 410); typing the short code takes a session.
  "POST /api/v1/connect/start": { method: "POST", path: "/api/v1/connect/start", body: { device_name: "Laptop" }, one: 201, tours: 201, app: 201, unknown: 421, img: 404 },
  "POST /api/v1/connect/token": { method: "POST", path: "/api/v1/connect/token", body: { device_code: "dpd_" + "0".repeat(40) }, one: 410, tours: 410, app: 410, unknown: 421, img: 404 },
  "POST /api/v1/connect/lookup": session("POST", "/api/v1/connect/lookup", 401, { user_code: "ABCD-EFGH" }),
  "POST /api/v1/connect/confirm": session("POST", "/api/v1/connect/confirm", 401, { user_code: "ABCD-EFGH" }),
  "POST /api/v1/connect/refuse": session("POST", "/api/v1/connect/refuse", 401, { user_code: "ABCD-EFGH" }),
  // The workspace's tokens: a session alone.
  "GET /api/v1/tokens": session("GET", "/api/v1/tokens", 401),
  "PATCH /api/v1/tokens/:id": session("PATCH", `/api/v1/tokens/${TOKEN}`, 401, { name: "Laptop" }),
  "DELETE /api/v1/tokens/:id": session("DELETE", `/api/v1/tokens/${TOKEN}`, 401),
  // A token ending itself: a token alone, on both addresses like every route a token calls.
  "DELETE /api/v1/token": api("DELETE", "/api/v1/token"),
  // The site admin's routes: on the app address only, and nobody here is an admin.
  "GET /api/v1/admin/accounts": admin("GET", "/api/v1/admin/accounts"),
  "GET /api/v1/admin/summary": admin("GET", "/api/v1/admin/summary"),
  "PATCH /api/v1/admin/workspaces/:id": admin("PATCH", `/api/v1/admin/workspaces/${WORKSPACE}`, { storage_allowance_bytes: 1 }),
  "GET /api/v1/admin/workspaces/:id": admin("GET", `/api/v1/admin/workspaces/${WORKSPACE}`),
  "PUT /api/v1/admin/workspaces/:id/name": admin("PUT", `/api/v1/admin/workspaces/${WORKSPACE}/name`, { name: "Acme" }),
  "PUT /api/v1/admin/accounts/:id/username": admin("PUT", `/api/v1/admin/accounts/${ACCOUNT}/username`, { username: "mara", allow_reserved: false }),
  "GET /api/v1/admin/audit": admin("GET", "/api/v1/admin/audit"),
  "GET /api/v1/admin/audit.csv": admin("GET", "/api/v1/admin/audit.csv"),
  "POST /api/v1/admin/accounts/:id/disable": admin("POST", `/api/v1/admin/accounts/${ACCOUNT}/disable`),
  "POST /api/v1/admin/accounts/:id/enable": admin("POST", `/api/v1/admin/accounts/${ACCOUNT}/enable`),
  "GET /api/v1/admin/accounts/:id/removal": admin("GET", `/api/v1/admin/accounts/${ACCOUNT}/removal`),
  "POST /api/v1/admin/accounts/:id/undo-removal": admin("POST", `/api/v1/admin/accounts/${ACCOUNT}/undo-removal`),
  "DELETE /api/v1/admin/accounts/:id": admin("DELETE", `/api/v1/admin/accounts/${ACCOUNT}`, { username: "rook" }),
  "POST /api/v1/admin/invites": admin("POST", "/api/v1/admin/invites", { email: "new@example.com" }),
  "GET /api/v1/admin/invites": admin("GET", "/api/v1/admin/invites"),
  "POST /api/v1/admin/invites/:id/resend": admin("POST", `/api/v1/admin/invites/${INVITE}/resend`),
  "DELETE /api/v1/admin/invites/:id": admin("DELETE", `/api/v1/admin/invites/${INVITE}`),
  // The scheduled jobs card (Plan 7c).
  "GET /api/v1/admin/jobs": admin("GET", "/api/v1/admin/jobs"),
  "PATCH /api/v1/admin/jobs/:job": admin("PATCH", "/api/v1/admin/jobs/billing-sweep", { enabled: true, every_minutes: 1440, at_minute: 555 }),
  "POST /api/v1/admin/jobs/:job/run": admin("POST", "/api/v1/admin/jobs/billing-sweep/run", { trial: false }),
  "GET /api/v1/admin/jobs/:job/runs": admin("GET", "/api/v1/admin/jobs/billing-sweep/runs"),
  "POST /api/v1/admin/jobs/start": admin("POST", "/api/v1/admin/jobs/start"),
  // Looking up and accepting an invite: no credential, on the app address only, where the
  // accept's session cookie belongs. A code nobody was given is the one 404.
  "POST /api/v1/invite/check": session("POST", "/api/v1/invite/check", 404, { code: "dpi_" + "0".repeat(40) }),
  "POST /api/v1/invite/accept": session("POST", "/api/v1/invite/accept", 404, { code: "dpi_" + "0".repeat(40), username: "newcomer" }),
  // A visitor proving an address: no credential, on the tours address only, where the viewer
  // cookie belongs. Asking for a link answers 202 whatever the tour; a code nobody was given
  // is the one 404; signing out answers 204 with or without a viewer session; the session 401 without one.
  "POST /api/v1/view/request": viewer("POST", "/api/v1/view/request", 202, { email: "nobody@example.com", slug: "nosuchtour" }),
  "POST /api/v1/view/check": viewer("POST", "/api/v1/view/check", 404, { code: "dpv_" + "0".repeat(40) }),
  "POST /api/v1/view/complete": viewer("POST", "/api/v1/view/complete", 404, { code: "dpv_" + "0".repeat(40) }),
  "POST /api/v1/view/signout": viewer("POST", "/api/v1/view/signout", 204, {}),
  "GET /api/v1/view/session": viewer("GET", "/api/v1/view/session", 401),
  // The same for a shared item, on the media address, where the media viewer cookie belongs.
  "POST /api/v1/media-view/request": mediaViewer("POST", "/api/v1/media-view/request", 202, { email: "nobody@example.com", path: `/i/${"a".repeat(20)}` }),
  "POST /api/v1/media-view/check": mediaViewer("POST", "/api/v1/media-view/check", 404, { code: "dpi_" + "0".repeat(40) }),
  "POST /api/v1/media-view/complete": mediaViewer("POST", "/api/v1/media-view/complete", 404, { code: "dpi_" + "0".repeat(40) }),
  "POST /api/v1/media-view/signout": mediaViewer("POST", "/api/v1/media-view/signout", 204, {}),
  "GET /api/v1/media-view/session": mediaViewer("GET", "/api/v1/media-view/session", 401),
  // The sign-in pages and their two files: on the app address only, like the session they lead to.
  "GET /signin": page("/signin"),
  "GET /signin/link": page("/signin/link"),
  "GET /account": page("/account"),
  "GET /signin/signin.css": page("/signin/signin.css"),
  "GET /signin/signin.js": page("/signin/signin.js"),
  // The page an invite's link opens and its script: on the app address only, like the session the accept makes.
  "GET /invite": page("/invite"),
  "GET /invite/invite.js": page("/invite/invite.js"),
  // The dashboard: on the app address only. GET / sends a browser on (to /signin, as no
  // cookie is sent here); the tours address sends it on to the app address first.
  "GET /": { method: "GET", path: "/", one: 302, tours: 308, app: 302, unknown: 421, img: 404 },
  // The way back to the dashboard (src/back-link.ts): a redirect to the app address's page from every address.
  "GET /dashboard/:kind": { method: "GET", path: "/dashboard/tours", one: 302, tours: 302, app: 302, unknown: 421, img: 302 },
  "GET /tours": page("/tours"),
  "GET /dash/tours.js": page("/dash/tours.js"),
  "GET /tours/:id/edit": page(`/tours/tour_${"0".repeat(24)}/edit`),
  "GET /dash/editor.js": page("/dash/editor.js"),
  "GET /dash/editor.css": page("/dash/editor.css"),
  // The clip editor (src/dash/clip-routes.ts): its page, script, stylesheet and worker, on the app address only.
  "GET /gifs/:id/edit": page(`/gifs/med_${"0".repeat(24)}/edit`),
  "GET /dash/clip.js": page("/dash/clip.js"),
  "GET /dash/clip.css": page("/dash/clip.css"),
  "GET /dash/:file{clip-worker\\.[0-9a-f]{16}\\.js}": page(CLIP_WORKER_PATH),
  // The image editor (src/dash/image-editor-routes.ts): its page and its static files, on the app address only.
  "GET /images/:id/edit": page(`/images/med_${"0".repeat(24)}/edit`),
  [`GET ${IMAGE_FILES_ROUTE}`]: page(IMAGE_SCRIPT_PATH),
  // The editor's preview of a draft (src/draft-view.ts): a session alone, on the app address only, where the session lives.
  "GET /tours/:id/preview": session("GET", `/tours/${TOUR}/preview`, 401),
  "GET /dash/preview.css": page("/dash/preview.css"),
  "GET /dash/dash.css": page("/dash/dash.css"),
  "GET /dash/dash.js": page("/dash/dash.js"),
  "GET /dash/theme.js": page("/dash/theme.js"),
  "GET /dash/mark.svg": page("/dash/mark.svg"),
  "GET /dash/wordmark-dark.png": page("/dash/wordmark-dark.png"),
  "GET /dash/wordmark-light.png": page("/dash/wordmark-light.png"),
  // The brand's files (src/brand-routes.ts): the tab icon and Manrope on every address.
  "GET /favicon.svg": everywhere("/favicon.svg"),
  "GET /favicon.ico": everywhere("/favicon.ico"),
  "GET /fonts/:file{manrope(?:\\.[0-9a-f]{16})?\\.ttf}": everywhere("/fonts/manrope.ttf"),
  "GET /fonts/manrope-OFL.txt": everywhere("/fonts/manrope-OFL.txt"),
  // The trial stamp's wordmark (src/stamp.ts): tour pages and shared items' pages show it from their own origin.
  "GET /brand/wordmark-dark.png": everywhere("/brand/wordmark-dark.png"),
  "GET /images": page("/images"),
  "GET /dash/images.js": page("/dash/images.js"),
  "GET /gifs": page("/gifs"),
  "GET /dash/gifs.js": page("/dash/gifs.js"),
  "GET /storage": page("/storage"),
  "GET /dash/storage.js": page("/dash/storage.js"),
  "GET /connections": page("/connections"),
  "GET /dash/connections.js": page("/dash/connections.js"),
  "GET /settings": page("/settings"),
  "GET /dash/settings.js": page("/dash/settings.js"),
  "GET /admin": page("/admin"),
  "GET /dash/admin.js": page("/dash/admin.js"),
  "GET /dash/account.js": page("/dash/account.js"),
  "GET /account/email": page("/account/email"),
  "GET /dash/account-email.js": page("/dash/account-email.js"),
  "GET /terms": page("/terms"),
  "GET /dash/terms.js": page("/dash/terms.js"),
  "GET /p/:name": { method: "GET", path: `/p/${"0123456789abcdef".repeat(2)}.png`, one: 404, tours: 404, app: 308, unknown: 421, img: 404 },
  // The player's script and stylesheet: public files, on both addresses (the editor's preview on the app address loads them there, src/draft-view.ts).
  "GET /:file{player(?:\\.[0-9a-f]{16})?\\.(?:js|css)}": { method: "GET", path: "/player.js", one: 200, tours: 200, app: 200, unknown: 421, img: 404 },
  "GET /t/:slug": { method: "GET", path: "/t/no-such-tour", one: 404, tours: 404, app: 308, unknown: 421, img: 404 },
  // A restricted tour's pictures and the pages around it (src/restricted.ts): on the tours
  // address only, like the viewer cookie they read; 404 on the app and img addresses.
  // The workspace's logo in a tour's header (src/workspace-brand.ts): on the tours address only, never a redirect.
  "GET /brand/logo/:file": viewer("GET", `/brand/logo/${"0123456789abcdef".repeat(2)}.png`, 404),
  "GET /t/:slug/v/:name": viewer("GET", `/t/nosuchtour/v/${"0123456789abcdef".repeat(2)}.png`, 404),
  "GET /view": viewer("GET", "/view", 200),
  "GET /view/signout/:slug": viewer("GET", "/view/signout/nosuchtour", 200),
  "GET /view/view.js": viewer("GET", "/view/view.js", 200),
  "GET /view/view.css": viewer("GET", "/view/view.css", 200),
  "GET /view/shared.css": viewer("GET", "/view/shared.css", 200),
  // Shared items: on the img address when it is set, else on the tours address.
  "GET /i/:name": media(`/i/${LINK}`, 404),
  "GET /i/:name/download": media(`/i/${LINK}/download`, 404),
  "GET /i/:name/preview": media(`/i/${LINK}/preview`, 404),
  "GET /r/:name": media(`/r/${LINK}.mp4`, 404),
  "GET /r/:name/download": media(`/r/${LINK}/download`, 404),
  "GET /r/:name/preview": media(`/r/${LINK}/preview`, 404),
  "GET /s/share.css": media("/s/share.css", 200),
  "GET /s/share.js": media("/s/share.js", 200),
  // The trial stamp's stylesheet, linked only by a page that carries the stamp.
  "GET /s/stamp.css": media("/s/stamp.css", 200),
  "GET /s/stamp.js": media("/s/stamp.js", 200),
  // The workspace's logo on an image or clip page, and the stylesheet such a page links (src/workspace-brand.ts).
  "GET /s/logo/:file": media(`/s/logo/${"0123456789abcdef".repeat(2)}.png`, 404),
  "GET /s/brand/:file{(?:logo|logo-[0-9a-f]{6}|[0-9a-f]{6})\\.css}": media("/s/brand/0f766e.css", 200),
  // The pages around a restricted item: fixed text, where the media viewer cookie lives.
  "GET /i/:name/signout": media(`/i/${LINK}/signout`, 200),
  "GET /r/:name/signout": media(`/r/${LINK}/signout`, 200),
  "GET /s/view": media("/s/view", 200),
  "GET /s/view.js": media("/s/view.js", 200),
  "GET /s/view.css": media("/s/view.css", 200),
  "GET /s/shared.css": media("/s/shared.css", 200),
  // The documentation page lives on the app address: the tours address sends the page on and has none of its files.
  "GET /docs": { method: "GET", path: "/docs", one: 200, tours: 308, app: 200, unknown: 421, img: 404 },
  "GET /docs/:file{(?:viewer|docs)\\.[0-9a-f]{16}\\.(?:js|css)}": { method: "GET", path: "/docs/viewer.0123456789abcdef.js", one: 200, tours: 404, app: 200, unknown: 421, img: 404 },
  "GET /docs/licences.txt": { method: "GET", path: "/docs/licences.txt", one: 200, tours: 404, app: 200, unknown: 421, img: 404 },
  // The description is public text beside the API, on both addresses.
  "GET /api/v1/openapi.json": { method: "GET", path: "/api/v1/openapi.json", one: 200, tours: 200, app: 200, unknown: 421, img: 404 },
  "GET /api/v1/openapi.yaml": { method: "GET", path: "/api/v1/openapi.yaml", one: 200, tours: 200, app: 200, unknown: 421, img: 404 },
};

const KEYS = Object.keys(ROWS);
const DESCRIPTION_KEYS = KEYS.filter((k) => k.includes(" /api/v1/openapi."));
/** Signing in, the session, looking up and accepting an invite, typing a short code and the workspace's tokens: the app address's own part of the API. */
// The change of who may view a tour takes a session alone, so it is one of these too.
const SESSION_KEYS = KEYS.filter((k) => /^[A-Z]+ \/api\/v1\/(?:signin|signout|sessions?|account|invite|connect\/(?:lookup|confirm|refuse)|tokens|terms|workspace)(?:\/|$)/.test(k) || k === "PUT /api/v1/tours/:id/access" || k === "PUT /api/v1/media/:id/access" || k === "POST /api/v1/tours/:id/go-back" || k === "DELETE /api/v1/tours/:id/previous" || k === "GET /api/v1/media/:id/file");
/** The app's two requests while it connects: no credential, on both addresses. */
const CONNECT_KEYS = ["POST /api/v1/connect/start", "POST /api/v1/connect/token"];
/** The site admin's routes. */
const ADMIN_KEYS = KEYS.filter((k) => k.includes(" /api/v1/admin/"));
/** A visitor proving an address: the tours address's own part of the API. */
const VIEWER_KEYS = KEYS.filter((k) => k.includes(" /api/v1/view/"));
/** The token API: everything under /api/v1/ but the description files, which need no token, the session's own routes and the admin's. */
/** A visitor proving an address for a shared item: the media address's own part of the API. */
const MEDIA_VIEWER_KEYS = KEYS.filter((k) => k.includes(" /api/v1/media-view/"));
const API_KEYS = KEYS.filter((k) => k.includes(" /api/v1/") && !DESCRIPTION_KEYS.includes(k) && !SESSION_KEYS.includes(k) && !ADMIN_KEYS.includes(k) && !CONNECT_KEYS.includes(k) && !VIEWER_KEYS.includes(k) && !MEDIA_VIEWER_KEYS.includes(k));
const WIZARD_KEYS = KEYS.filter((k) => k.includes(" /setup"));
/** The sign-in pages and their stylesheet and script, the invite page and its script, the dashboard's account pages (/account, /account/email), and the terms page. */
const PAGE_KEYS = KEYS.filter((k) => /^GET \/(?:signin|account|invite|terms)(?:\/|$)/.test(k));
/** The dashboard's other pages and every file under /dash/ (src/dash/). */
/** The clip editor's worker (src/dash/clip-routes.ts), a dashboard file named by its content. */
const CLIP_WORKER_KEY = `GET ${CLIP_WORKER_ROUTE}`;
/** The image editor's static files (src/dash/image-editor-routes.ts), dashboard files named by their content. */
const IMAGE_FILES_KEY = `GET ${IMAGE_FILES_ROUTE}`;
const DASH_KEYS = KEYS.filter((k) => /^GET \/(?:images|images\/:id\/edit|gifs|gifs\/:id\/edit|tours|tours\/:id\/edit|storage|connections|settings|admin|dash\/[a-z][a-z-]*\.(?:js|css|svg))$/.test(k) || k === CLIP_WORKER_KEY || k === IMAGE_FILES_KEY);
/** The brand's files every address serves (rule every), and its pictures only the app address serves (the mark and the wordmark). */
/** The way back to the dashboard from a shared page (src/back-link.ts): on every address, a redirect to the app address's page. */
const BACK_KEY = "GET /dashboard/:kind";
const BRAND_EVERY_KEYS = KEYS.filter((k) => HOST_RULES[k] === "every" && k !== BACK_KEY);
const BRAND_APP_KEYS = KEYS.filter((k) => k === "GET /dash/mark.svg" || k.startsWith("GET /dash/wordmark-"));
const ROOT_KEY = "GET /";
/** The editor's preview of a draft: a page of the app address that takes a session alone, refused without one as the session's routes are. */
const PREVIEW_KEY = "GET /tours/:id/preview";
const PLAYER_KEY = KEYS.find((k) => k.startsWith("GET /:file"))!;
const DOCS_PAGE_KEY = "GET /docs";
/** The page's own files and the licence notices. */
const DOCS_FILE_KEYS = KEYS.filter((k) => k.startsWith("GET /docs/"));
/** Shared items' pages, files and previews, the pages' files, the pages around a restricted item and the media viewer's requests: rule `media`. */
const MEDIA_KEYS = KEYS.filter((k) => /^GET \/(?:i|r|s)\//.test(k) || MEDIA_VIEWER_KEYS.includes(k));
/** The media routes that look an item up: two database calls each (onlineItemFiles). */
const ITEM_KEYS = MEDIA_KEYS.filter((k) => /^GET \/(?:i|r)\//.test(k) && !k.endsWith("/signout"));

function sendRow(deps: Deps, row: Row, origin: string): Promise<Call> {
  if (row.body === undefined) return send(deps, row.method, row.path, { origin });
  return send(deps, row.method, row.path, { origin, body: JSON.stringify(row.body), headers: { "content-type": "application/json", origin } });
}

/** Sends every row to `origin`; the answers by key. */
async function column(deps: Deps, origin: string): Promise<Record<string, Call>> {
  const out: Record<string, Call> = {};
  for (const key of KEYS) out[key] = await sendRow(deps, ROWS[key], origin);
  return out;
}

const statuses = (answers: Record<string, Call>) => Object.fromEntries(KEYS.map((k) => [k, answers[k].status]));
const expected = (col: "one" | "tours" | "app" | "unknown" | "img" | "toursImg") =>
  Object.fromEntries(KEYS.map((k) => [k, col === "toursImg" ? (ROWS[k].toursImg ?? ROWS[k].tours) : ROWS[k][col]]));

/** An install with a setup code and nothing claimed, in one-address mode. */
const oneAddress = (config?: Parameters<typeof makeDeps>[0]) => makeDeps({ setupCode: CODE, ...config });
/** The same in two-address mode. */
const twoAddress = (config?: Parameters<typeof makeDeps>[0]) => makeDeps({ setupCode: CODE, hosts: HOSTS, ...config });
/** The same with the img address set too. */
const threeAddress = (config?: Parameters<typeof makeDeps>[0]) => makeDeps({ setupCode: CODE, hosts: THREE, ...config });

function expectMisdirected(r: Call, what: string): void {
  expect(r.status, what).toBe(421);
  expect(r.bytes.length, what).toBe(0);
  expect(r.headers.get("cache-control"), what).toBe("no-store");
  expect(r.headers.get("x-content-type-options"), what).toBe("nosniff");
  expect(r.headers.get("content-type"), what).toBeNull();
  expect(r.headers.get("location"), what).toBeNull();
  expect(r.calls, what).toBe(0);
}

function expectRedirect(r: Call, location: string, what = location): void {
  expect(r.status, what).toBe(308);
  expect(r.headers.get("location"), what).toBe(location);
  expect(r.headers.get("cache-control"), what).toBe("no-store");
  expect(r.headers.get("referrer-policy"), what).toBe("no-referrer");
  expect(r.headers.get("x-content-type-options"), what).toBe("nosniff");
  expect(r.headers.get("content-type"), what).toBeNull();
  expect(r.bytes.length, what).toBe(0);
  expect(r.calls, what).toBe(0);
}

/** The app address's answer for a route only the tours address has. */
function expectNotHere(r: Call, what: string): void {
  expect(r.status, what).toBe(404);
  expect(r.text, what).toBe(NOT_FOUND);
  expect(r.headers.get("content-type"), what).toBe("application/json");
  expect(r.headers.get("cache-control"), what).toBe("no-store");
  expect(r.calls, what).toBe(0);
}

/** Publishes a tour through `origin`, calling until it is no longer in progress; the last answer. */
async function publishAt(deps: Deps, token: string, tourId: string, origin: string): Promise<Call> {
  let r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, { token, origin });
  while (r.status === 202) {
    r = await send(deps, "POST", `/api/v1/tours/${tourId}/publish`, {
      token,
      origin,
      body: JSON.stringify({ publish_id: r.json.publish_id }),
      headers: { "content-type": "application/json" },
    });
  }
  return r;
}

describe("the host-routing matrix", () => {
  it("every route in the route table has a row and a rule, and nothing else does", () => {
    const app = createApp({ config: { publicImageBase: "", setupCode: null } } as Deps);
    // The gate is the route table's only entry for every method; a handler registered
    // for every method would need its own "ALL <path>" rule and row.
    const every = app.routes.filter((r) => r.method === "ALL");
    expect(every.map((r) => r.path), "the only route for every method is the host gate, first in the table").toEqual(["/*"]);
    expect(app.routes[0]).toBe(every[0]);
    const routes = app.routes.filter((r) => r !== every[0]).map((r) => `${r.method} ${r.path}`);
    expect(new Set(routes).size, "two routes share a method and a path").toBe(routes.length);
    const rules = Object.keys(HOST_RULES);
    const lacking = (have: string[], want: string[]) => want.filter((k) => !have.includes(k));
    expect(lacking(rules, routes), "add a rule to HOST_RULES in src/host-gate.ts for each of these routes").toEqual([]);
    expect(lacking(KEYS, routes), "add a row to ROWS in test/hosts.test.ts for each of these routes").toEqual([]);
    // Billing's routes exist only with the Stripe settings, and open sign-up's only with SIGNUP=open; their rules are checked in the tests below.
    expect(lacking([...routes, ...BILLING_ROUTE_KEYS, ...ADMIN_BILLING_ROUTE_KEYS, ...SIGNUP_ROUTE_KEYS, ...IDEAS_ROUTE_KEYS], rules), "remove these keys from HOST_RULES in src/host-gate.ts: no route has them").toEqual([]);
    expect(lacking(routes, KEYS), "remove these keys from ROWS in test/hosts.test.ts: no route has them").toEqual([]);
    // Each row's sample request reaches its own route and no other.
    for (const key of KEYS) {
      const matched = app.router.match(ROWS[key].method, ROWS[key].path)[0].map(([[, r]]) => r as unknown as { method: string; path: string });
      expect(matched.filter((r) => !(r.method === "ALL" && r.path === "/*")).map((r) => `${r.method} ${r.path}`), key).toEqual([key]);
    }
    // The rules the plan gives each group of routes.
    expect(HOST_RULES["GET /healthz"]).toBe("any");
    for (const key of API_KEYS) expect(HOST_RULES[key], key).toBe("both");
    for (const key of WIZARD_KEYS) expect(HOST_RULES[key], key).toBe("tours");
    // The player's files are public, on both addresses (the editor's preview loads them on the app address).
    expect(HOST_RULES[PLAYER_KEY]).toBe("both");
    for (const key of ["GET /t/:slug", "GET /p/:name"]) expect(HOST_RULES[key], key).toBe("tours-redirect");
    for (const key of DESCRIPTION_KEYS) expect(HOST_RULES[key], key).toBe("both");
    for (const key of CONNECT_KEYS) expect(HOST_RULES[key], key).toBe("both");
    expect(HOST_RULES[DOCS_PAGE_KEY]).toBe("app-redirect");
    for (const key of DOCS_FILE_KEYS) expect(HOST_RULES[key], key).toBe("app");
    for (const key of SESSION_KEYS) expect(HOST_RULES[key], key).toBe("app");
    for (const key of VIEWER_KEYS) expect(HOST_RULES[key], key).toBe("tours");
    expect(HOST_RULES["GET /brand/logo/:file"]).toBe("tours");
    expect(VIEWER_KEYS.length).toBe(5);
    for (const key of ADMIN_KEYS) expect(HOST_RULES[key], key).toBe("app");
    for (const key of PAGE_KEYS) expect(HOST_RULES[key], key).toBe("app");
    for (const key of DASH_KEYS) expect(HOST_RULES[key], key).toBe("app");
    expect(HOST_RULES[ROOT_KEY]).toBe("app-redirect");
    expect(PAGE_KEYS.length).toBe(9);
    // 20: the Settings page and its script joined the 18; 24: the preview's stylesheet (src/draft-view.ts); 28: the clip editor's page, script, stylesheet and worker (src/dash/clip-routes.ts); 30: the image editor's page and its static files (src/dash/image-editor-routes.ts); 31: the theme script (src/dash/theme.ts).
    expect(DASH_KEYS.length).toBe(31);
    expect(HOST_RULES[PREVIEW_KEY]).toBe("app");
    // Every dashboard page and its script is in one of the two lists, and nothing is in both.
    for (const p of [...DASH_PAGES, ...DASH_LINK_PAGES, TERMS_PAGE]) for (const key of [`GET ${p.path}`, `GET ${p.script.path}`]) expect([PAGE_KEYS.includes(key), DASH_KEYS.includes(key)].filter(Boolean), key).toEqual([true]);
    for (const key of ["GET /dash/dash.css", "GET /dash/dash.js", "GET /dash/mark.svg"]) expect(DASH_KEYS, key).toContain(key);
    // 9, the two requests of an invite, the three requests that take a short code, the three of the token list, the change of who may view a tour or an item, the three of the site's terms, the three of Download all my data, the two of the credit line's switch, the five of the workspace's brand, and the own stamp's one; 35: going back to the previous published version and removing it (src/kept.ts); 36: a clip's own file for the clip editor (src/media-file.ts).
    expect(SESSION_KEYS.length).toBe(36);
    // 17: the scheduled jobs card's five (src/jobs-api.ts) joined the 12; 20: one workspace's read, its rename and its account's username (src/admin-edit.ts). Its plan and trial end exist only with billing (ADMIN_BILLING_ROUTE_KEYS, below).
    // 22: the audit record's read and its CSV file (src/audit-view.ts).
    expect(ADMIN_KEYS.length).toBe(22);
    expect(DESCRIPTION_KEYS.length).toBe(2);
    expect(DOCS_FILE_KEYS.length).toBe(2);
    // 15, the eight routes of shared items, the read of who may view one, a tour's chapters read and changed, and a token ending itself.
    // 31: the three of a part sent straight to storage (src/media-direct.ts); 33: the two of a step picture sent so (src/steps-direct.ts).
    // 37: the four of the web editor's draft (src/draft.ts); 38: its draft logo.
    // 39: the replace of a shared item's file (src/media.ts); 41: a step's duplicate and the list of changes (src/draft-view.ts).
    // 43: the two picture edits (src/draft-picture.ts).
    expect(API_KEYS.length).toBe(43);
    expect(WIZARD_KEYS.length).toBe(5);
    // The shared items' routes are the media routes (with the trial stamp's stylesheet, the brand's logo and stylesheet, and the own stamp's script), and the img address has them and health alone.
    expect(MEDIA_KEYS.length).toBe(23);
    expect(KEYS.filter((k) => HOST_RULES[k] === "media")).toEqual(MEDIA_KEYS);
    for (const key of KEYS) if (key !== "GET /healthz" && key !== BACK_KEY && !MEDIA_KEYS.includes(key) && !BRAND_EVERY_KEYS.includes(key)) expect(ROWS[key].img, key).toBe(404);
    expect(HOST_RULES[BACK_KEY]).toBe("every");
    for (const key of BRAND_EVERY_KEYS) expect([ROWS[key].one, ROWS[key].tours, ROWS[key].app, ROWS[key].img, ROWS[key].unknown], key).toEqual([200, 200, 200, 200, 421]);
    expect(BRAND_APP_KEYS).toHaveLength(3);
    for (const key of BRAND_APP_KEYS) expect(HOST_RULES[key], key).toBe("app");
    // No font of the name: only Manrope is served.
    expect(KEYS.filter((k) => k.startsWith("GET /fonts/"))).toEqual(["GET /fonts/:file{manrope(?:\\.[0-9a-f]{16})?\\.ttf}", "GET /fonts/manrope-OFL.txt"]);
  });

  it("open sign-up's routes, with SIGNUP=open, live on the app address alone: 404 on the tours address and 421 on an unknown host; without it they do not exist", async () => {
    const { deps } = await twoAddress();
    const without = createApp(deps);
    expect(SIGNUP_ROUTE_KEYS.filter((k) => without.routes.some((r) => `${r.method} ${r.path}` === k))).toEqual([]);
    withSignup(deps);
    const app = createApp(deps);
    expect(SIGNUP_ROUTE_KEYS.filter((k) => !app.routes.some((r) => `${r.method} ${r.path}` === k))).toEqual([]);
    for (const key of SIGNUP_ROUTE_KEYS) {
      expect(HOST_RULES[key], key).toBe("app");
      const [method, path] = key.split(" ");
      const body = method === "POST" ? { body: JSON.stringify({ code: "dpn_" + "0".repeat(40), username: "newcomer" }), headers: { "content-type": "application/json", origin: APP, "sec-fetch-site": "same-origin" } } : {};
      // From a network the site can tell: open sign-up refuses a caller whose network it cannot (test/signup.test.ts).
      const onApp = await send(deps, method, path, { origin: APP, ...body, app: (d) => ({ fetch: (req: Request) => (setClientAddress(req, "203.0.113.88"), createApp(d).fetch(req)) }) });
      expect(onApp.status, key).toBe(method === "POST" ? 404 : 200);
      if (method === "POST") expect(onApp.json.error, key).toBe("signup_invalid");
      expectNotHere(await send(deps, method, path, { origin: TOURS, ...body }), key);
      expectMisdirected(await send(deps, method, path, { origin: UNKNOWN, ...body }), key);
    }
  });

  it("the ideas board's routes, with IDEAS_BOARD=on, live on the app address alone: 404 on the tours and img addresses and 421 on an unknown host; without it they do not exist", async () => {
    const { deps } = await threeAddress();
    const without = createApp(deps);
    expect(IDEAS_ROUTE_KEYS.filter((k) => without.routes.some((r) => `${r.method} ${r.path}` === k))).toEqual([]);
    withIdeas(deps);
    const app = createApp(deps);
    expect(IDEAS_ROUTE_KEYS.filter((k) => !app.routes.some((r) => `${r.method} ${r.path}` === k))).toEqual([]);
    const idea = `idea_${"0".repeat(24)}`;
    for (const key of IDEAS_ROUTE_KEYS) {
      expect(HOST_RULES[key], key).toBe("app");
      const [method, route] = key.split(" ") as [string, string];
      const path = route.replace(":id{idea_[0-9a-f]{24}}", idea).replace(":id", idea);
      const body = method === "GET" ? {} : { body: "{}", headers: { "content-type": "application/json", origin: APP } };
      // On the app address: the public reads answer anyone (an id nobody has is the one 404), the rest refuse a caller with no session.
      const onApp = await send(deps, method, path, { origin: APP, ...body });
      const want = key.includes("/admin/") ? 404 : method !== "GET" || key === "GET /api/v1/ideas/mine" ? 401 : key.includes(":id") ? 404 : 200;
      expect(onApp.status, key).toBe(want);
      expectNotHere(await send(deps, method, path, { origin: TOURS, ...body }), key);
      expectNotHere(await send(deps, method, path, { origin: IMG, ...body }), key);
      expectMisdirected(await send(deps, method, path, { origin: UNKNOWN, ...body }), key);
    }
  });

  it("billing's routes, with the Stripe settings, live on the app address alone: 404 on the tours address and 421 on an unknown host", async () => {
    const { deps } = await twoAddress();
    withBilling(deps);
    const app = createApp(deps);
    expect(BILLING_ROUTE_KEYS.filter((k) => !app.routes.some((r) => `${r.method} ${r.path}` === k))).toEqual([]);
    for (const key of BILLING_ROUTE_KEYS) {
      expect(HOST_RULES[key], key).toBe("app");
      const [method, path] = key.split(" ");
      const onApp = await send(deps, method, path, { origin: APP });
      const want = path.startsWith("/api/") ? (path.endsWith("/webhook") ? 400 : 401) : 200;
      expect(onApp.status, key).toBe(want);
      expectNotHere(await send(deps, method, path, { origin: TOURS }), key);
      expectMisdirected(await send(deps, method, path, { origin: UNKNOWN }), key);
    }
  });

  it("the Admin page's plan and trial end exist only with billing, on the app address alone, and answer anyone but the admin the one 404", async () => {
    const plain = createApp({ config: { publicImageBase: "", setupCode: null } } as Deps);
    expect(ADMIN_BILLING_ROUTE_KEYS.filter((k) => plain.routes.some((r) => `${r.method} ${r.path}` === k))).toEqual([]);
    const { deps } = await twoAddress();
    withBilling(deps);
    const app = createApp(deps);
    expect(ADMIN_BILLING_ROUTE_KEYS.filter((k) => !app.routes.some((r) => `${r.method} ${r.path}` === k))).toEqual([]);
    for (const key of ADMIN_BILLING_ROUTE_KEYS) {
      expect(HOST_RULES[key], key).toBe("app");
      const path = key.split(" ")[1]!.replace(":id", WORKSPACE);
      const onApp = await send(deps, "PUT", path, { origin: APP, headers: { "content-type": "application/json" }, body: "{}" });
      expect([onApp.status, onApp.text], key).toEqual([404, NOT_FOUND]);
      expectNotHere(await send(deps, "PUT", path, { origin: TOURS }), key);
      expectMisdirected(await send(deps, "PUT", path, { origin: UNKNOWN }), key);
    }
  });

  it("one-address mode answers every route on any host as before", async () => {
    const { deps } = await oneAddress();
    for (const origin of [OTHER, TOURS, APP, UNKNOWN, "http://localhost:8787"]) {
      const answers = await column(deps, origin);
      expect(statuses(answers), origin).toEqual(expected("one"));
      for (const key of API_KEYS) expect(answers[key].json.error, key).toBe("unauthorized");
      for (const key of ADMIN_KEYS) expect(answers[key].text, key).toBe(NOT_FOUND);
      expect(answers["GET /healthz"].text).toBe('{"ok":true}');
      expect(answers["GET /setup"].headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(answers["POST /setup/claim"].text).toBe('{"error":"bad_workspace"}');
      expect(answers["GET /t/:slug"].headers.get("content-type")).toBe("text/html; charset=utf-8");
      expect(answers["GET /p/:name"].text).toBe(NOT_FOUND);
      expect(answers["GET /p/:name"].headers.get("content-type")).toBe("application/json");
      expect(answers[PLAYER_KEY].headers.get("content-type")).toBe("text/javascript; charset=utf-8");
      for (const key of KEYS) if (key !== ROOT_KEY && key !== BACK_KEY) expect(answers[key].headers.get("location"), key).toBeNull();
      expect(answers[ROOT_KEY].headers.get("location")).toBe("/signin");
      expect(answers[BACK_KEY].headers.get("location")).toBe("/tours");
      expect(answers[PREVIEW_KEY].text).toBe('{"error":"unauthorized"}');
    }
    expect(await count(deps, "workspace")).toBe(0);
  });

  it("the tours address answers every route but the documentation page, its files, the session's routes and the sign-in pages", async () => {
    const { deps } = await twoAddress();
    const answers = await column(deps, TOURS);
    expect(statuses(answers)).toEqual(expected("tours"));
    // As in one-address mode, except for the documentation page, which lives on the app address.
    const onApp = [DOCS_PAGE_KEY, ROOT_KEY, PREVIEW_KEY, ...DOCS_FILE_KEYS, ...SESSION_KEYS, ...ADMIN_KEYS, ...PAGE_KEYS, ...DASH_KEYS, ...BRAND_APP_KEYS];
    const without = (col: Record<string, number>) => Object.fromEntries(Object.entries(col).filter(([k]) => !onApp.includes(k)));
    expect(without(expected("tours"))).toEqual(without(expected("one")));
    expect(answers[DOCS_PAGE_KEY].headers.get("location")).toBe(APP + "/docs");
    expectRedirect(answers[ROOT_KEY], APP + "/", ROOT_KEY);
    for (const key of [PREVIEW_KEY, ...DOCS_FILE_KEYS, ...SESSION_KEYS, ...ADMIN_KEYS, ...PAGE_KEYS, ...DASH_KEYS, ...BRAND_APP_KEYS]) expectNotHere(answers[key], key);
    for (const key of DESCRIPTION_KEYS) expect(answers[key].status, key).toBe(200);
    for (const key of API_KEYS) expect(answers[key].json.error, key).toBe("unauthorized");
    expect(answers["GET /setup"].headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(answers["POST /setup/claim"].text).toBe('{"error":"bad_workspace"}');
    expect(answers["GET /t/:slug"].headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(answers["GET /p/:name"].text).toBe(NOT_FOUND);
    expect(answers[PLAYER_KEY].headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    // The tours address redirects nothing else.
    for (const key of KEYS) if (key !== DOCS_PAGE_KEY && key !== ROOT_KEY && key !== BACK_KEY) expect(answers[key].headers.get("location"), key).toBeNull();
    // And the way back to the dashboard, to the app address (src/back-link.ts).
    expect(answers[BACK_KEY].headers.get("location")).toBe("https://app.example.com/tours");
  });

  it("the app address answers the token API and health, redirects tour pages and pictures, has no wizard, and serves the player's files for the editor's preview", async () => {
    const { deps } = await twoAddress();
    const answers = await column(deps, APP);
    expect(statuses(answers)).toEqual(expected("app"));
    for (const key of API_KEYS) {
      expect(answers[key].status, key).toBe(401);
      expect(answers[key].json.error, key).toBe("unauthorized");
    }
    expect(answers["GET /healthz"].status).toBe(200);
    for (const key of ADMIN_KEYS) expect([answers[key].status, answers[key].text], key).toEqual([404, NOT_FOUND]);
    for (const key of ["GET /t/:slug", "GET /p/:name"]) expectRedirect(answers[key], TOURS + ROWS[key].path, key);
    for (const key of WIZARD_KEYS) expectNotHere(answers[key], key);
    expect(answers[PLAYER_KEY].headers.get("content-type")).toBe("text/javascript; charset=utf-8");
    // The documentation page, its files, the description and the sign-in pages answer here, and none of them redirects.
    for (const key of [DOCS_PAGE_KEY, ...DOCS_FILE_KEYS, ...DESCRIPTION_KEYS, ...PAGE_KEYS, ...DASH_KEYS]) {
      expect(answers[key].status, key).toBe(200);
      expect(answers[key].headers.get("location"), key).toBeNull();
    }
    // The preview refuses a request without a session, as the session's routes do.
    expect([answers[PREVIEW_KEY].status, answers[PREVIEW_KEY].text]).toEqual([401, '{"error":"unauthorized"}']);
    // GET / sends a browser without a session cookie to the sign-in page, on this address.
    expect([answers[ROOT_KEY].status, answers[ROOT_KEY].headers.get("location"), answers[ROOT_KEY].calls]).toEqual([302, "/signin", 0]);
    expect(await count(deps, "workspace")).toBe(0);
  });

  it("an unknown host gets an empty 421 on every route but health, and costs no database or storage call", async () => {
    const { deps, calls } = await twoAddress();
    const before = calls();
    const answers = await column(deps, UNKNOWN);
    expect(statuses(answers)).toEqual(expected("unknown"));
    for (const key of KEYS) {
      if (key === "GET /healthz") continue;
      expectMisdirected(answers[key], key);
    }
    expect(answers["GET /healthz"].text).toBe('{"ok":true}');
    // Health asked the database once; nothing else asked anything.
    expect(calls() - before).toBe(answers["GET /healthz"].calls);
    expect(answers["GET /healthz"].calls).toBe(1);
    // Other unknown hosts: a look-alike, another port, an address, another scheme.
    for (const origin of ["https://tours.example.com.evil.example.net", "https://xtours.example.com", "https://tours.example.com:8443", "http://127.0.0.1:3000", "http://[::1]:3000", "https://example.com"]) {
      for (const key of ["GET /t/:slug", "GET /api/v1/me", "GET /setup", PLAYER_KEY]) expectMisdirected(await sendRow(deps, ROWS[key], origin), `${origin} ${key}`);
    }
    // The configured names still match in capitals, with a trailing dot and with a default port.
    for (const origin of ["https://TOURS.Example.com", "https://tours.example.com.", "https://tours.example.com:443", "http://tours.example.com:80", "http://tours.example.com"]) {
      expect((await send(deps, "GET", "/healthz", { origin })).text, origin).toBe('{"ok":true,"address":"tours"}');
    }
  });

  it("an unknown path is 404 on a configured host and 421 on an unknown one", async () => {
    const { deps } = await twoAddress();
    const paths: [string, string][] = [
      ["GET", "/nope"],
      ["GET", "/api/v1/nope"],
      ["GET", "/t"],
      ["GET", "/t/a/b"],
      ["GET", "/player.png"],
      ["POST", "/healthz"],
      ["POST", "/t/abc"],
      ["DELETE", "/setup"],
      ["GET", "//evil.example.net/t/abc"],
    ];
    for (const [method, path] of paths) {
      for (const origin of [TOURS, APP]) {
        const r = await send(deps, method, path, { origin });
        expect(r.status, `${origin} ${method} ${path}`).toBe(404);
        expect(r.text, `${origin} ${method} ${path}`).toBe(NOT_FOUND);
        expect(r.headers.get("location")).toBeNull();
        expect(r.calls).toBe(0);
      }
      expectMisdirected(await send(deps, method, path, { origin: UNKNOWN }), `${method} ${path}`);
    }
    // In one-address mode an unknown path is the same 404 on any host.
    const one = await oneAddress();
    for (const [method, path] of paths) {
      const r = await send(one.deps, method, path, { origin: UNKNOWN });
      expect(r.status, `${method} ${path}`).toBe(404);
      expect(r.text, `${method} ${path}`).toBe(NOT_FOUND);
    }
  });

  it("with the img address set, the tours and app addresses answer every route exactly as with two addresses", async () => {
    const two = await twoAddress();
    const three = await threeAddress();
    for (const [origin, col] of [[TOURS, "toursImg"], [APP, "app"]] as const) {
      const before = await column(two.deps, origin);
      const after = await column(three.deps, origin);
      expect(statuses(after), origin).toEqual(expected(col));
      // The media routes leave the tours address for the img address, where they answer instead.
      for (const key of MEDIA_KEYS) expectNotHere(after[key], `${origin} ${key}`);
      for (const key of KEYS.filter((k) => !MEDIA_KEYS.includes(k))) {
        const what = `${origin} ${key}`;
        expect(after[key].status, what).toBe(before[key].status);
        // A request to connect answers fresh codes each time; the rest of it is the same.
        if (key === "POST /api/v1/connect/start") expect({ ...after[key].json, device_code: "", user_code: "" }, what).toEqual({ ...before[key].json, device_code: "", user_code: "" });
        else expect(after[key].text, what).toBe(before[key].text);
        expect(after[key].headers.get("location"), what).toBe(before[key].headers.get("location"));
        expect(after[key].headers.get("content-type"), what).toBe(before[key].headers.get("content-type"));
        expect(after[key].calls, what).toBe(before[key].calls);
      }
    }
    // An unknown host is as unknown as with two addresses.
    expect(statuses(await column(three.deps, UNKNOWN))).toEqual(expected("unknown"));
  });

  it("the img address answers health and the shared items' routes and nothing else, and costs no database or storage call for the rest", async () => {
    const { deps, calls } = await threeAddress();
    const before = calls();
    const answers = await column(deps, IMG);
    expect(statuses(answers)).toEqual(expected("img"));
    for (const key of ITEM_KEYS) {
      expect(answers[key].headers.get("content-type"), key).toBe("text/html; charset=utf-8");
      expect(answers[key].text, key).toContain("This link no longer works");
      expect(answers[key].calls, key).toBe(2);
    }
    for (const key of KEYS) {
      if (key === "GET /healthz" || key === BACK_KEY || MEDIA_KEYS.includes(key) || BRAND_EVERY_KEYS.includes(key)) continue;
      expectNotHere(answers[key], key);
      expect(answers[key].headers.get("location"), key).toBeNull();
    }
    // The tab icon, the text font and the trial stamp's wordmark, which the shared items' pages use, with no call.
    expect(BRAND_EVERY_KEYS.length).toBe(5);
    for (const key of BRAND_EVERY_KEYS) expect([answers[key].status, answers[key].calls], key).toEqual([200, 0]);
    expect(answers["GET /healthz"].text).toBe('{"ok":true,"address":"img"}');
    expect(answers["GET /healthz"].headers.get("content-type")).toBe("application/json");
    // The media viewer's requests make their own calls (asking for a link counts and sweeps); every other route here makes none.
    const viewerCalls = MEDIA_VIEWER_KEYS.reduce((n, key) => n + answers[key].calls, 0);
    expect(viewerCalls).toBeGreaterThan(0);
    // The workspace's logo for an image or clip page (src/workspace-brand.ts) makes its one lookup, for a name nobody has too.
    expect(answers["GET /s/logo/:file"].calls).toBe(1);
    expect(calls() - before).toBe(1 + 2 * ITEM_KEYS.length + viewerCalls + 1);
    // Its name matches in capitals, with a trailing dot and with a default port; another port is unknown.
    for (const origin of ["https://IMG.Example.com", "https://img.example.com.", "http://img.example.com:80"]) {
      expect((await send(deps, "GET", "/healthz", { origin })).text, origin).toBe('{"ok":true,"address":"img"}');
    }
    expectMisdirected(await sendRow(deps, ROWS["GET /t/:slug"], "https://img.example.com:8443"), "another port");
    // Without the img address set, its name is a host this install does not serve.
    const two = await twoAddress();
    expectMisdirected(await sendRow(two.deps, ROWS["GET /t/:slug"], IMG), "img address not set");
    expect((await send(two.deps, "GET", "/healthz", { origin: IMG })).text).toBe('{"ok":true}');
  });

  it("no answer on any host sets a cookie or a cross-origin header", async () => {
    const one = await oneAddress();
    const two = await twoAddress();
    const three = await threeAddress();
    const all: [string, Record<string, Call>][] = [
      ["one address", await column(one.deps, OTHER)],
      ["tours", await column(two.deps, TOURS)],
      ["app", await column(two.deps, APP)],
      ["unknown", await column(two.deps, UNKNOWN)],
      ["img", await column(three.deps, IMG)],
    ];
    let seen = 0;
    for (const [name, answers] of all) {
      for (const key of KEYS) {
        const h = answers[key].headers;
        expect(h.get("set-cookie"), `${name} ${key}`).toBeNull();
        expect(h.getSetCookie(), `${name} ${key}`).toEqual([]);
        for (const [header] of h) expect(header.startsWith("access-control-"), `${name} ${key} ${header}`).toBe(false);
        seen++;
      }
    }
    expect(seen).toBe(5 * KEYS.length);
  });
});

describe("two addresses", () => {
  it("the redirect keeps the path and query and names only the configured tours host", async () => {
    const { deps } = await twoAddress();
    expectRedirect(await send(deps, "GET", "/t/abc?x=1", { origin: APP }), "https://tours.example.com/t/abc?x=1");
    expectRedirect(await send(deps, "GET", "/t/abc", { origin: APP }), "https://tours.example.com/t/abc");
    expectRedirect(await send(deps, "GET", "/t/abc?", { origin: APP }), "https://tours.example.com/t/abc");
    expectRedirect(await send(deps, "GET", "/p/x.png?a=1&b=%2F%2Fevil.example.net", { origin: APP }), "https://tours.example.com/p/x.png?a=1&b=%2F%2Fevil.example.net");
    // Whatever the path holds, the address before it is the configured one.
    for (const path of ["/t/%2F%2Fevil.example.net", "/t/@evil.example.net", "/t/evil.example.net%0d%0aset-cookie:a=b", "/t/x?next=https://evil.example.net/"]) {
      const r = await send(deps, "GET", path, { origin: APP });
      expect(r.status, path).toBe(308);
      const location = r.headers.get("location")!;
      expect(location.startsWith("https://tours.example.com/t/"), path).toBe(true);
      expect(new URL(location).host, path).toBe("tours.example.com");
      expect(r.headers.get("set-cookie"), path).toBeNull();
    }
    // The app address on another scheme or with a default port is still the app address.
    expectRedirect(await send(deps, "GET", "/t/abc?x=1", { origin: "http://APP.example.com:80" }), "https://tours.example.com/t/abc?x=1");

    // A local pair keeps its port and uses http.
    const local = await twoAddress({ hosts: { tours: "tours.localhost:8787", app: "app.localhost:8787" } });
    expectRedirect(await send(local.deps, "GET", "/t/abc?x=1", { origin: "http://app.localhost:8787" }), "http://tours.localhost:8787/t/abc?x=1");
    expectMisdirected(await send(local.deps, "GET", "/t/abc?x=1", { origin: "http://app.localhost:8788" }), "another port");
    expectMisdirected(await send(local.deps, "GET", "/t/abc?x=1", { origin: "http://app.localhost" }), "no port");
  });

  it("following the redirect ends on the tours address without another redirect", async () => {
    const { deps } = await twoAddress({ retiredGraceMs: 0 });
    const a = await seedWorkspace(deps, "Acme");
    const tour = await uploadTour(deps, a.token, fixtures.v3 as Json);
    const published = await publishAt(deps, a.token, tour.tour_id, TOURS);
    expect(published.status).toBe(200);
    const first = await send(deps, "GET", `/t/${published.json.slug}?from=app`, { origin: APP });
    expect(first.status).toBe(308);
    const next = new URL(first.headers.get("location")!);
    expect(next.origin).toBe(TOURS);
    const second = await send(deps, "GET", next.pathname + next.search, { origin: next.origin });
    expect(second.status).toBe(200);
    expect(second.headers.get("location")).toBeNull();
    expect(second.headers.get("content-type")).toBe("text/html; charset=utf-8");
    expect(second.text).toContain("<!doctype html>");
  });

  it("a forged forwarded host changes nothing", async () => {
    const { deps } = await twoAddress();
    const forged: Record<string, string>[] = [
      { "x-forwarded-host": "tours.example.com" },
      { forwarded: "host=tours.example.com;proto=https" },
      { "x-original-host": "tours.example.com" },
      { "x-forwarded-host": "tours.example.com", forwarded: 'for=192.0.2.1;host="tours.example.com"', "x-original-host": "tours.example.com", "x-forwarded-server": "tours.example.com", "x-host": "tours.example.com" },
    ];
    for (const headers of forged) {
      const what = Object.keys(headers).join(",");
      // An unknown host stays unknown.
      for (const path of ["/t/x", "/setup", "/api/v1/me", "/player.js", "/nope"]) expectMisdirected(await send(deps, "GET", path, { origin: UNKNOWN, headers }), `${what} ${path}`);
      expect((await send(deps, "GET", "/healthz", { origin: UNKNOWN, headers })).text, what).toBe('{"ok":true}');
      // The app address stays the app address: a redirect, not the page, and no wizard.
      expectRedirect(await send(deps, "GET", "/t/x", { origin: APP, headers }), "https://tours.example.com/t/x", what);
      expectNotHere(await send(deps, "GET", "/setup", { origin: APP, headers }), what);
      expect((await send(deps, "GET", "/player.js", { origin: APP, headers })).status, what).toBe(200);
      expect((await send(deps, "GET", "/healthz", { origin: APP, headers })).text, what).toBe('{"ok":true,"address":"app"}');
    }
    // A forged header never ends up in the redirect either.
    const r = await send(deps, "GET", "/t/x", { origin: APP, headers: { "x-forwarded-host": "evil.example.net", forwarded: "host=evil.example.net", "x-original-host": "evil.example.net" } });
    expectRedirect(r, "https://tours.example.com/t/x");
  });

  it("a published picture is never served from the app address", async () => {
    const { deps, publicKeys } = await twoAddress({ retiredGraceMs: 0 });
    const a = await seedWorkspace(deps, "Acme");
    const tour = await uploadTour(deps, a.token, fixtures.v2 as Json);
    expect((await publishAt(deps, a.token, tour.tour_id, TOURS)).status).toBe(200);
    const key = (await publicKeys()).find((k) => /^p\/[0-9a-f]{32}\.(png|jpg)$/.test(k))!;
    expect(key).toBeDefined();
    const onTours = await send(deps, "GET", "/" + key, { origin: TOURS });
    expect(onTours.status).toBe(200);
    expect(onTours.headers.get("content-type")).toMatch(/^image\/(png|jpeg)$/);
    expect(onTours.bytes.length).toBeGreaterThan(0);
    for (const method of ["GET", "HEAD"]) {
      const onApp = await send(deps, method, "/" + key, { origin: APP });
      expectRedirect(onApp, `https://tours.example.com/${key}`, method);
      expect(onApp.headers.get("content-length") ?? "0", method).toBe("0");
      expect(onApp.headers.get("etag"), method).toBeNull();
    }
    expectMisdirected(await send(deps, "GET", "/" + key, { origin: UNKNOWN }), "unknown host");
  });

  it("the token API works with a real token on both addresses and gives the same list", async () => {
    const { deps } = await twoAddress({ retiredGraceMs: 0 });
    const a = await seedWorkspace(deps, "Acme");
    const tour = await uploadTour(deps, a.token, fixtures.v2 as Json);
    const onTours = await send(deps, "GET", "/api/v1/tours", { token: a.token, origin: TOURS });
    const onApp = await send(deps, "GET", "/api/v1/tours", { token: a.token, origin: APP });
    expect(onTours.status).toBe(200);
    expect(onApp.status).toBe(200);
    expect(onApp.text).toBe(onTours.text);
    expect(onTours.json.tours.map((t: Json) => t.id)).toEqual([tour.tour_id]);
    expect(onApp.headers.get("content-type")).toBe(onTours.headers.get("content-type"));
    // A change made through one address shows on the other.
    const renamed = await send(deps, "PATCH", `/api/v1/tours/${tour.tour_id}`, { token: a.token, origin: APP, body: JSON.stringify({ title: "Renamed" }), headers: { "content-type": "application/json" } });
    expect(renamed.status).toBe(200);
    expect((await send(deps, "GET", "/api/v1/tours", { token: a.token, origin: TOURS })).json.tours[0].title).toBe("Renamed");
    // The token is still not enough on an unknown host.
    expectMisdirected(await send(deps, "GET", "/api/v1/tours", { token: a.token, origin: UNKNOWN }), "unknown host with a token");
  });

  it("health reports the role only to a configured host", async () => {
    const { deps } = await twoAddress();
    const tours = await send(deps, "GET", "/healthz", { origin: TOURS });
    const app = await send(deps, "GET", "/healthz", { origin: APP });
    const unknown = await send(deps, "GET", "/healthz", { origin: UNKNOWN });
    expect(tours.text).toBe('{"ok":true,"address":"tours"}');
    expect(app.text).toBe('{"ok":true,"address":"app"}');
    expect(unknown.text).toBe('{"ok":true}');
    // The container's own check asks an internal name.
    expect((await send(deps, "GET", "/healthz", { origin: "http://127.0.0.1:3000" })).text).toBe('{"ok":true}');
    for (const r of [tours, app, unknown]) {
      expect(r.status).toBe(200);
      expect(r.headers.get("content-type")).toBe("application/json");
      expect(r.calls).toBe(1);
    }
    // One-address mode reports no role, on the same names too.
    const one = await oneAddress();
    for (const origin of [TOURS, APP, UNKNOWN]) {
      const r = await send(one.deps, "GET", "/healthz", { origin });
      expect(r.text, origin).toBe('{"ok":true}');
      expect(r.headers.get("content-type"), origin).toBe(unknown.headers.get("content-type"));
      expect([...r.headers.keys()].sort(), origin).toEqual([...unknown.headers.keys()].sort());
    }
  });

  it("me lists both addresses in two-address mode and is unchanged in one-address mode", async () => {
    const two = await twoAddress({ hosts: { tours: "tours.example.com", app: "app.example.com:8443" } });
    const a = await seedWorkspace(two.deps, "Acme");
    const want = `{"workspace":"Acme",${await idsOf(two.deps, a.workspaceId)},"version":"${VERSION}","addresses":{"tours":"tours.example.com","app":"app.example.com:8443"},"stamp_uploads":false}`;
    expect((await send(two.deps, "GET", "/api/v1/me", { token: a.token, origin: TOURS })).text).toBe(want);
    expect((await send(two.deps, "GET", "/api/v1/me", { token: a.token, origin: "https://app.example.com:8443" })).text).toBe(want);
    const anon = await send(two.deps, "GET", "/api/v1/me", { origin: TOURS });
    expect(anon.status).toBe(401);
    expect(anon.text).not.toContain("addresses");
    expect(anon.text).not.toContain("example.com");

    const plain = await twoAddress();
    const p = await seedWorkspace(plain.deps, "Acme");
    expect((await send(plain.deps, "GET", "/api/v1/me", { token: p.token, origin: APP })).text).toBe(
      `{"workspace":"Acme",${await idsOf(plain.deps, p.workspaceId)},"version":"${VERSION}","addresses":{"tours":"tours.example.com","app":"app.example.com"},"stamp_uploads":false}`,
    );

    for (const config of [{}, { hosts: null }]) {
      const one = await oneAddress(config);
      const b = await seedWorkspace(one.deps, "Acme");
      for (const origin of [TOURS, OTHER]) {
        const r = await send(one.deps, "GET", "/api/v1/me", { token: b.token, origin });
        expect(r.status).toBe(200);
        expect(r.text, origin).toBe(`{"workspace":"Acme",${await idsOf(one.deps, b.workspaceId)},"version":"${VERSION}","stamp_uploads":false}`);
      }
    }
  });

  it("the tour list and the publish answer still give the link as a path on both addresses", async () => {
    const { deps } = await twoAddress({ retiredGraceMs: 0 });
    const a = await seedWorkspace(deps, "Acme");
    const first = await uploadTour(deps, a.token, fixtures.v2 as Json);
    const second = await uploadTour(deps, a.token, fixtures.v3 as Json);
    const onTours = await publishAt(deps, a.token, first.tour_id, TOURS);
    const onApp = await publishAt(deps, a.token, second.tour_id, APP);
    for (const r of [onTours, onApp]) {
      expect(r.status).toBe(200);
      expect(r.json.url).toBe(`/t/${r.json.slug}`);
      expect(r.text).not.toContain("example.com");
    }
    for (const origin of [TOURS, APP]) {
      const list = await send(deps, "GET", "/api/v1/tours", { token: a.token, origin });
      expect(list.status).toBe(200);
      expect(list.json.tours.length).toBe(2);
      for (const t of list.json.tours) expect(t.url, origin).toBe(`/t/${t.slug}`);
      expect(list.text, origin).not.toContain("example.com");
    }
  });

  it("the wizard claims on the tours address in two-address mode and is 404 on the app address even with the right code", async () => {
    const { deps } = await twoAddress();
    const claim = (origin: string, from = origin) =>
      send(deps, "POST", "/setup/claim", {
        origin,
        body: JSON.stringify({ code: CODE, workspace: "Acme Tours", email: "owner@example.com" }),
        headers: { "content-type": "application/json", origin: from },
      });
    // The app address has no wizard: not with its own page's origin, not with the tours one.
    for (const from of [APP, TOURS]) expectNotHere(await claim(APP, from), `claim on the app address from ${from}`);
    expectNotHere(await send(deps, "POST", "/setup/check", { origin: APP, body: JSON.stringify({ code: CODE }), headers: { "content-type": "application/json", origin: APP } }), "check on the app address");
    expect(await count(deps, "workspace")).toBe(0);
    expect(await count(deps, "setup")).toBe(0);
    // The tours address still refuses another site's page, and takes its own.
    const cross = await claim(TOURS, APP);
    expect(cross.status).toBe(403);
    expect(cross.text).toBe('{"error":"cross_origin"}');
    expect(await count(deps, "workspace")).toBe(0);
    const claimed = await claim(TOURS);
    expect(claimed.status).toBe(201);
    expect(claimed.json.workspace).toBe("Acme Tours");
    expect(await count(deps, "workspace")).toBe(1);
    // The token it gave works on both addresses.
    for (const origin of [TOURS, APP]) expect((await send(deps, "GET", "/api/v1/me", { token: claimed.json.token, origin })).status, origin).toBe(200);
  });

  it("HEAD follows the same rule as GET", async () => {
    const { deps } = await twoAddress();
    expectRedirect(await send(deps, "HEAD", "/t/abc?x=1", { origin: APP }), "https://tours.example.com/t/abc?x=1");
    expectMisdirected(await send(deps, "HEAD", "/t/abc", { origin: UNKNOWN }), "HEAD on an unknown host");
    const onTours = await send(deps, "HEAD", "/t/abc", { origin: TOURS });
    expect(onTours.status).toBe(404);
    expect(onTours.headers.get("location")).toBeNull();
    const notHere = await send(deps, "HEAD", "/setup", { origin: APP });
    expect(notHere.status).toBe(404);
    expect(notHere.bytes.length).toBe(0);
    expect(notHere.calls).toBe(0);
    expect((await send(deps, "HEAD", "/healthz", { origin: UNKNOWN })).status).toBe(200);
  });
});

describe("three addresses", () => {
  it("a real token gets nothing on the img address and works on the other two as before", async () => {
    const { deps } = await threeAddress({ retiredGraceMs: 0 });
    const a = await seedWorkspace(deps, "Acme");
    await uploadTour(deps, a.token, fixtures.v2 as Json);
    for (const origin of [TOURS, APP]) expect((await send(deps, "GET", "/api/v1/tours", { token: a.token, origin })).status, origin).toBe(200);
    for (const path of ["/api/v1/tours", "/api/v1/me", "/api/v1/usage", "/api/v1/setup/connected"]) expectNotHere(await send(deps, "GET", path, { token: a.token, origin: IMG }), path);
    expectNotHere(await send(deps, "POST", "/api/v1/uploads", { token: a.token, origin: IMG, body: "{}", headers: { "content-type": "application/json" } }), "upload");
  });

  it("a session cookie gets nothing on the img address and none is set there", async () => {
    const { deps } = await threeAddress();
    const cookie = `${SESSION_COOKIE}=dps_${"0".repeat(64)}`;
    for (const [method, path] of [["GET", "/api/v1/session"], ["POST", "/api/v1/signout"], ["GET", "/tours"], ["GET", "/"], ["POST", "/api/v1/signin/complete"]]) {
      const r = await send(deps, method, path, { origin: IMG, headers: { cookie, origin: IMG } });
      expectNotHere(r, `${method} ${path}`);
      expect(r.headers.getSetCookie(), `${method} ${path}`).toEqual([]);
    }
  });

  it("the redirects still name the tours and app addresses, never the img address", async () => {
    const { deps } = await threeAddress();
    expectRedirect(await send(deps, "GET", "/t/abc?x=1", { origin: APP }), "https://tours.example.com/t/abc?x=1");
    expectRedirect(await send(deps, "GET", "/docs", { origin: TOURS }), "https://app.example.com/docs");
    expectRedirect(await send(deps, "GET", "/", { origin: TOURS }), "https://app.example.com/");
  });

  it("me still lists the tours and app addresses", async () => {
    const { deps } = await threeAddress();
    const a = await seedWorkspace(deps, "Acme");
    expect((await send(deps, "GET", "/api/v1/me", { token: a.token, origin: APP })).text).toBe(
      `{"workspace":"Acme",${await idsOf(deps, a.workspaceId)},"version":"${VERSION}","addresses":{"tours":"tours.example.com","app":"app.example.com"},"stamp_uploads":false}`,
    );
  });
});

describe("the rule lookup", () => {
  const config = { publicImageBase: "", setupCode: null, hosts: HOSTS };
  type Route = [method: "get" | "all", path: string, name: string];

  /** A small app behind the gate: each route answers 200 with its own name. */
  function tiny(routes: Route[], rules: Record<string, HostRule>, hosts: Hosts | null = HOSTS): Hono {
    const app = new Hono();
    app.use("*", hostGate({ ...config, hosts }, rules));
    for (const [method, path, name] of routes) app[method](path, (c) => c.text(name));
    app.notFound((c) => c.json({ error: "not_found" }, 404));
    return app;
  }

  async function ask(app: Hono, origin: string, path: string, method = "GET"): Promise<{ status: number; text: string; location: string | null }> {
    const res = await app.fetch(new Request(origin + path, { method }));
    return { status: res.status, text: await res.text(), location: res.headers.get("location") };
  }

  const narrow: Route = ["get", "/setup", "narrow"];
  const wide: Route = ["get", "/:page", "wide"];
  const orders: [string, Route[]][] = [
    ["narrow first", [narrow, wide]],
    ["wide first", [wide, narrow]],
  ];

  it("two routes that match one request get the strictest of their rules, in either order", async () => {
    const cases: [HostRule, HostRule, { tours: number; app: number; unknown: number }][] = [
      ["tours", "both", { tours: 200, app: 404, unknown: 421 }],
      ["both", "tours", { tours: 200, app: 404, unknown: 421 }],
      ["tours-redirect", "both", { tours: 200, app: 308, unknown: 421 }],
      ["tours", "tours-redirect", { tours: 200, app: 404, unknown: 421 }],
      ["tours", "any", { tours: 200, app: 404, unknown: 421 }],
      ["both", "any", { tours: 200, app: 200, unknown: 421 }],
      ["tours-redirect", "any", { tours: 200, app: 308, unknown: 421 }],
      ["any", "any", { tours: 200, app: 200, unknown: 200 }],
      // every: each configured address, and never an unknown host, as every rule but any.
      ["every", "every", { tours: 200, app: 200, unknown: 421 }],
      ["tours", "every", { tours: 200, app: 404, unknown: 421 }],
      ["every", "any", { tours: 200, app: 200, unknown: 421 }],
      ["both", "both", { tours: 200, app: 200, unknown: 421 }],
    ];
    for (const [name, routes] of orders) {
      for (const [narrowRule, wideRule, want] of cases) {
        const app = tiny(routes, { "GET /setup": narrowRule, "GET /:page": wideRule });
        const what = `${name}: ${narrowRule} + ${wideRule}`;
        const onApp = await ask(app, APP, "/setup?x=1");
        expect((await ask(app, TOURS, "/setup")).status, what).toBe(want.tours);
        expect(onApp.status, what).toBe(want.app);
        expect((await ask(app, UNKNOWN, "/setup")).status, what).toBe(want.unknown);
        if (want.app === 404) expect(onApp.text, what).toBe(NOT_FOUND);
        if (want.app === 308) expect(onApp.location, what).toBe("https://tours.example.com/setup?x=1");
        // A request only the wide route matches keeps the wide route's own rule.
        const alone = { any: 200, every: 200, both: 200, tours: 404, "tours-redirect": 308, app: 200, "app-redirect": 200, media: 404 }[wideRule];
        expect((await ask(app, APP, "/other")).status, what).toBe(alone);
      }
    }
  });

  it("the app rules mirror the tours rules, and the strictest of two still wins", async () => {
    const cases: [HostRule, HostRule, { tours: number; app: number; unknown: number }][] = [
      ["app", "both", { tours: 404, app: 200, unknown: 421 }],
      ["both", "app", { tours: 404, app: 200, unknown: 421 }],
      ["app-redirect", "both", { tours: 308, app: 200, unknown: 421 }],
      ["app", "app-redirect", { tours: 404, app: 200, unknown: 421 }],
      ["app-redirect", "app", { tours: 404, app: 200, unknown: 421 }],
      ["app", "any", { tours: 404, app: 200, unknown: 421 }],
      ["app-redirect", "any", { tours: 308, app: 200, unknown: 421 }],
      ["app-redirect", "app-redirect", { tours: 308, app: 200, unknown: 421 }],
    ];
    for (const [name, routes] of orders) {
      for (const [narrowRule, wideRule, want] of cases) {
        const app = tiny(routes, { "GET /setup": narrowRule, "GET /:page": wideRule });
        const what = `${name}: ${narrowRule} + ${wideRule}`;
        const onTours = await ask(app, TOURS, "/setup?x=1");
        expect(onTours.status, what).toBe(want.tours);
        expect((await ask(app, APP, "/setup")).status, what).toBe(want.app);
        expect((await ask(app, UNKNOWN, "/setup")).status, what).toBe(want.unknown);
        if (want.tours === 404) expect(onTours.text, what).toBe(NOT_FOUND);
        if (want.tours === 308) expect(onTours.location, what).toBe("https://app.example.com/setup?x=1");
        // A request only the wide route matches keeps the wide route's own rule.
        const alone = { any: 200, every: 200, both: 200, app: 404, "app-redirect": 308, tours: 200, "tours-redirect": 200, media: 200 }[wideRule];
        expect((await ask(app, TOURS, "/other")).status, what).toBe(alone);
      }
    }
  });

  it("two matched routes whose rules name different addresses are closed on both", async () => {
    const tours: HostRule[] = ["tours", "tours-redirect"];
    const apps: HostRule[] = ["app", "app-redirect"];
    const aloneOnTours: Record<HostRule, number> = { any: 200, every: 200, both: 200, tours: 200, "tours-redirect": 200, app: 404, "app-redirect": 308, media: 200 };
    for (const [name, routes] of orders) {
      for (const a of tours) {
        for (const b of apps) {
          for (const [narrowRule, wideRule] of [[a, b], [b, a]]) {
            const app = tiny(routes, { "GET /setup": narrowRule, "GET /:page": wideRule });
            const what = `${name}: ${narrowRule} + ${wideRule}`;
            for (const origin of [TOURS, APP]) {
              const r = await ask(app, origin, "/setup");
              // Neither a page nor a redirect: no address may answer for both rules.
              expect(r.status, `${what} ${origin}`).toBe(404);
              expect(r.text, `${what} ${origin}`).toBe(NOT_FOUND);
              expect(r.location, `${what} ${origin}`).toBeNull();
            }
            expect((await ask(app, UNKNOWN, "/setup")).status, what).toBe(421);
            // A request only one of them matches keeps that route's own rule.
            expect((await ask(app, TOURS, "/other")).status, what).toBe(aloneOnTours[wideRule]);
          }
        }
      }
    }
  });

  it("a matched route without a rule closes the request, whichever route would have answered", async () => {
    for (const [name, routes] of orders) {
      for (const rules of [{ "GET /setup": "both" }, { "GET /:page": "both" }, { "GET /setup": "any" }, { "GET /:page": "any" }, {}] as Record<string, HostRule>[]) {
        const app = tiny(routes, rules);
        const what = `${name}: ${JSON.stringify(rules)}`;
        for (const origin of [TOURS, APP]) {
          const r = await ask(app, origin, "/setup");
          expect(r.status, `${what} ${origin}`).toBe(404);
          expect(r.text, `${what} ${origin}`).toBe(NOT_FOUND);
        }
        const unknown = await ask(app, UNKNOWN, "/setup");
        expect(unknown.status, what).toBe(421);
        expect(unknown.text, what).toBe("");
      }
    }
  });

  it("a handler for every method needs its own rule and is not taken for the gate", async () => {
    const secret: Route = ["all", "/secret", "secret"];
    for (const routes of [[secret], [secret, wide], [wide, secret], [["all", "*", "secret"]], [["all", "/*", "secret"]]] as Route[][]) {
      const app = tiny(routes, { "GET /:page": "both" });
      for (const method of ["GET", "POST", "HEAD"]) {
        for (const origin of [TOURS, APP]) expect((await ask(app, origin, "/secret", method)).status, `${JSON.stringify(routes)} ${method} ${origin}`).toBe(404);
        expect((await ask(app, UNKNOWN, "/secret", method)).status, `${JSON.stringify(routes)} ${method}`).toBe(421);
      }
    }
    // With a rule under "ALL <path>" it answers where the rule says.
    const ruled = tiny([secret], { "ALL /secret": "tours" });
    expect((await ask(ruled, TOURS, "/secret", "POST")).text).toBe("secret");
    expect((await ask(ruled, APP, "/secret", "POST")).status).toBe(404);
    expect((await ask(ruled, UNKNOWN, "/secret", "POST")).status).toBe(421);

    // A mounted app is such a handler too.
    const mounted = new Hono();
    mounted.use("*", hostGate(config, {}));
    mounted.mount("/m", () => new Response("mounted"));
    mounted.notFound((c) => c.json({ error: "not_found" }, 404));
    for (const origin of [TOURS, APP]) expect((await ask(mounted, origin, "/m/x")).status, origin).toBe(404);
    expect((await ask(mounted, UNKNOWN, "/m/x")).status).toBe(421);
  });

  it("one-address mode asks for no rule at all", async () => {
    const app = tiny([narrow, wide, ["all", "/secret", "secret"]], {}, null);
    expect((await ask(app, UNKNOWN, "/setup")).text).toBe("narrow");
    expect((await ask(app, UNKNOWN, "/other")).text).toBe("wide");
    expect((await ask(app, UNKNOWN, "/secret", "POST")).text).toBe("secret");
  });

  /** Where a route under one rule answers, by address, for the hosts given (an address not set is left out). */
  async function placesOf(rule: HostRule, hosts: Hosts): Promise<Record<string, number | string>> {
    const app = tiny([["get", "/r", "r"]], { "GET /r": rule }, hosts);
    const origins: Record<HostRole | "unknown", string> = { tours: TOURS, app: APP, img: IMG, unknown: UNKNOWN };
    const out: Record<string, number | string> = {};
    for (const role of [...HOST_ROLES, "unknown"] as const) {
      if (role !== "unknown" && hosts[role] === undefined) continue;
      const r = await ask(app, origins[role], "/r?x=1");
      out[role] = r.status === 308 ? `308 ${r.location}` : r.status;
      if (r.status === 200) expect(r.text).toBe("r");
      if (r.status === 404) expect(r.text).toBe(NOT_FOUND);
    }
    return out;
  }

  it("a media route answers on the img address alone when it is set, else on the tours address alone, else on the only address", async () => {
    expect(await placesOf("media", THREE)).toEqual({ tours: 404, app: 404, img: 200, unknown: 421 });
    expect(await placesOf("media", HOSTS)).toEqual({ tours: 200, app: 404, unknown: 421 });
    const one = tiny([["get", "/r", "r"]], { "GET /r": "media" }, null);
    for (const origin of [TOURS, APP, IMG, UNKNOWN]) expect((await ask(one, origin, "/r")).text, origin).toBe("r");
    // HEAD follows GET.
    const app = tiny([["get", "/r", "r"]], { "GET /r": "media" }, THREE);
    expect((await ask(app, IMG, "/r", "HEAD")).status).toBe(200);
    expect((await ask(app, TOURS, "/r", "HEAD")).status).toBe(404);
  });

  it("with the img address set, every other rule answers on the tours and app addresses as with two, and 404 on the img address", async () => {
    const others: HostRule[] = ["both", "tours", "tours-redirect", "app", "app-redirect"];
    for (const rule of others) {
      const two = await placesOf(rule, HOSTS);
      expect(await placesOf(rule, THREE), rule).toEqual({ ...two, img: 404 });
    }
    // Health and its like: on every host, the img address too.
    expect(await placesOf("any", THREE)).toEqual({ tours: 200, app: 200, img: 200, unknown: 200 });
    // The redirect rules never redirect from the img address, nor to it.
    expect(await placesOf("tours-redirect", THREE)).toEqual({ tours: 200, app: "308 https://tours.example.com/r?x=1", img: 404, unknown: 421 });
    expect(await placesOf("app-redirect", THREE)).toEqual({ tours: "308 https://app.example.com/r?x=1", app: 200, img: 404, unknown: 421 });
  });

  it("a media route matched together with another route answers only where both may, else nowhere", async () => {
    const cases: [HostRule, Hosts, Record<string, number>][] = [
      ["any", THREE, { tours: 404, app: 404, img: 200, unknown: 421 }],
      ["media", THREE, { tours: 404, app: 404, img: 200, unknown: 421 }],
      ["both", THREE, { tours: 404, app: 404, img: 404, unknown: 421 }],
      ["tours", THREE, { tours: 404, app: 404, img: 404, unknown: 421 }],
      ["tours-redirect", THREE, { tours: 404, app: 404, img: 404, unknown: 421 }],
      ["app", THREE, { tours: 404, app: 404, img: 404, unknown: 421 }],
      ["app-redirect", THREE, { tours: 404, app: 404, img: 404, unknown: 421 }],
      // Without the img address a media route lives on the tours address, so it agrees with the tours rules.
      ["any", HOSTS, { tours: 200, app: 404, unknown: 421 }],
      ["both", HOSTS, { tours: 200, app: 404, unknown: 421 }],
      ["tours", HOSTS, { tours: 200, app: 404, unknown: 421 }],
      ["tours-redirect", HOSTS, { tours: 200, app: 404, unknown: 421 }],
      ["app", HOSTS, { tours: 404, app: 404, unknown: 421 }],
      ["app-redirect", HOSTS, { tours: 404, app: 404, unknown: 421 }],
    ];
    const origins: Record<string, string> = { tours: TOURS, app: APP, img: IMG, unknown: UNKNOWN };
    for (const [name, routes] of orders) {
      for (const [other, hosts, want] of cases) {
        for (const rules of [{ "GET /setup": "media", "GET /:page": other }, { "GET /setup": other, "GET /:page": "media" }] as Record<string, HostRule>[]) {
          const app = tiny(routes, rules, hosts);
          const what = `${name}: ${JSON.stringify(rules)} ${hosts.img === undefined ? "two" : "three"}`;
          for (const [where, status] of Object.entries(want)) {
            const r = await ask(app, origins[where], "/setup");
            expect(r.status, `${what} ${where}`).toBe(status);
            expect(r.location, `${what} ${where}`).toBeNull();
          }
        }
      }
    }
  });
});
