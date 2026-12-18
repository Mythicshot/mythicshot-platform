// The terms gate against the whole route table, on both targets: no session request gets past
// the site's terms before the account has agreed to them, but the terms screen's own three, the
// two sign-outs, and the fixed pages and files those need.
//
// Every route of the app is in GATE, keyed "<METHOD> <route path>" exactly as in the route
// table, with its kind:
// - held: takes a session, and answers 403 terms_required (and changes nothing) until the
//   account has agreed to the current terms; each has a request that shows it, and the same
//   request is no longer refused for the terms once the account has agreed.
// - open: takes a session and is reached before agreeing: GET /api/v1/terms, GET
//   /api/v1/terms/agreed, POST /api/v1/terms/agree and the two sign-outs. The list is fixed
//   here, so a route cannot join it without this file changing.
// - page: a fixed page or file of the app address, served with no database call, the terms
//   screen among them: with a session cookie that waits for the terms it answers exactly as
//   without one.
// - none: takes no session at all (a token alone, no credential, a viewer cookie, or the
//   pages of the tours and img addresses). A session cookie that waits for the terms changes
//   nothing of its answer.
// A route in no table fails the first test, and so does a key no route has, so a new route is
// classified before it can be merged; the last test of the first block shows that it does.
// The kinds are also held to the API description: every operation it says takes a session is
// held or open, and every other one is none.
import { describe, expect, it } from "vitest";
import { CLIP_WORKER_PATH } from "../src/clip/assets.ts";
import { IMAGE_FILES_ROUTE } from "../src/dash/image-editor-routes.ts";
import { IMAGE_SCRIPT_PATH } from "../src/image/assets.ts";
import { makeDeps, seedAccount } from "#harness";
import { createApp } from "../src/app.ts";
import { openapi } from "../src/docs/openapi.ts";
import type { Deps } from "../src/ports.ts";
import { SESSION_COOKIE, createSignInCode, csrfFor, redeemSignInCode } from "../src/sessions.ts";
import { parseTerms, publishTerms } from "../src/terms.ts";
import { ORIGIN, send, type Call } from "./bundle.ts";
import { withBilling } from "./fake-stripe.ts";
import { EVERY_ROUTE_CONFIG, withSignup } from "./signup-kit.ts";
import { withIdeas } from "./ideas-kit.ts";

type Kind = "held" | "open" | "page" | "none";
type Sample = { method: string; path: string; json?: unknown; body?: string };
type Entry = { kind: Kind; sample?: Sample; admin?: true };

const T0 = 1_800_000_000_000;
const Z24 = "0".repeat(24);
const TOUR = `tour_${Z24}`;
const UPLOAD = `up_${Z24}`;
const MEDIA = `med_${Z24}`;
const STEP = `st_${Z24}`;
const TOKEN_ID = `tok_${Z24}`;
const SESSION_ID = `ses_${Z24}`;
const WORKSPACE = `ws_${Z24}`;
const ACCOUNT = `usr_${Z24}`;
const INVITE = `inv_${Z24}`;

const held = (method: string, path: string, json?: unknown): Entry => ({ kind: "held", sample: { method, path, json } });
const heldAdmin = (method: string, path: string, json?: unknown): Entry => ({ kind: "held", admin: true, sample: { method, path, json } });
const open = (method: string, path: string, json?: unknown): Entry => ({ kind: "open", sample: { method, path, json } });
const page = (path: string): Entry => ({ kind: "page", sample: { method: "GET", path } });
const none = (method: string, path: string, json?: unknown): Entry => ({ kind: "none", sample: { method, path, json } });

/** Every route, by its kind. */
const GATE: Record<string, Entry> = {
  "GET /healthz": none("GET", "/healthz"),
  // The setup wizard: no session, only while the site has no workspace.
  "GET /setup": none("GET", "/setup"),
  "GET /setup/setup.css": none("GET", "/setup/setup.css"),
  "GET /setup/setup.js": none("GET", "/setup/setup.js"),
  "POST /setup/check": none("POST", "/setup/check", { code: "x" }),
  "POST /setup/claim": none("POST", "/setup/claim", { code: "x" }),
  // A token alone.
  "GET /api/v1/setup/connected": none("GET", "/api/v1/setup/connected"),
  // A token or a session: held for the session.
  "POST /api/v1/uploads": held("POST", "/api/v1/uploads", {}),
  "PUT /api/v1/uploads/:id/steps/:n": held("PUT", `/api/v1/uploads/${UPLOAD}/steps/1`),
  "PUT /api/v1/uploads/:id/logo": held("PUT", `/api/v1/uploads/${UPLOAD}/logo`),
  "POST /api/v1/uploads/:id/commit": held("POST", `/api/v1/uploads/${UPLOAD}/commit`),
  "DELETE /api/v1/uploads/:id": held("DELETE", `/api/v1/uploads/${UPLOAD}`),
  "POST /api/v1/uploads/:id/steps/:n/address": held("POST", `/api/v1/uploads/${UPLOAD}/steps/1/address`, { bytes: 100, sha256: "a".repeat(64) }),
  "POST /api/v1/uploads/:id/steps/:n/landed": held("POST", `/api/v1/uploads/${UPLOAD}/steps/1/landed`, { address_id: `put_${"0".repeat(24)}` }),
  "POST /api/v1/media": held("POST", "/api/v1/media", { kind: "image", content_type: "image/png", bytes: 100, width: 8, height: 8, title: "Gate" }),
  "PUT /api/v1/media/:id/parts/:n": held("PUT", `/api/v1/media/${MEDIA}/parts/0`),
  "GET /api/v1/uploads/direct": held("GET", "/api/v1/uploads/direct"),
  "POST /api/v1/media/:id/parts/:n/address": held("POST", `/api/v1/media/${MEDIA}/parts/0/address`, { bytes: 100, sha256: "a".repeat(64) }),
  "POST /api/v1/media/:id/parts/:n/landed": held("POST", `/api/v1/media/${MEDIA}/parts/0/landed`, { address_id: `put_${"0".repeat(24)}` }),
  "PUT /api/v1/media/:id/preview": held("PUT", `/api/v1/media/${MEDIA}/preview`),
  "POST /api/v1/media/:id/replace": held("POST", `/api/v1/media/${MEDIA}/replace`, { content_type: "image/png", bytes: 100, width: 8, height: 8 }),
  "POST /api/v1/media/:id/commit": held("POST", `/api/v1/media/${MEDIA}/commit`),
  "DELETE /api/v1/media/:id": held("DELETE", `/api/v1/media/${MEDIA}`),
  "GET /api/v1/media": held("GET", "/api/v1/media?kind=image"),
  "GET /api/v1/media/:id": held("GET", `/api/v1/media/${MEDIA}`),
  "GET /api/v1/media/:id/preview": held("GET", `/api/v1/media/${MEDIA}/preview`),
  // An item's own file for the clip and image editors (src/media-file.ts): a session's route, held like the rest.
  "GET /api/v1/media/:id/file": held("GET", `/api/v1/media/${MEDIA}/file`),
  "GET /api/v1/me": held("GET", "/api/v1/me"),
  "GET /api/v1/usage": held("GET", "/api/v1/usage"),
  "GET /api/v1/usage/largest": held("GET", "/api/v1/usage/largest"),
  "GET /api/v1/tours": held("GET", "/api/v1/tours"),
  "PATCH /api/v1/tours/:id": held("PATCH", `/api/v1/tours/${TOUR}`, { title: "Gate" }),
  "DELETE /api/v1/tours/:id": held("DELETE", `/api/v1/tours/${TOUR}`),
  "GET /api/v1/tours/:id/steps/:step_id/image": held("GET", `/api/v1/tours/${TOUR}/steps/${STEP}/image`),
  "POST /api/v1/tours/:id/publish": held("POST", `/api/v1/tours/${TOUR}/publish`),
  "POST /api/v1/tours/:id/unpublish": held("POST", `/api/v1/tours/${TOUR}/unpublish`),
  "GET /api/v1/tours/:id/chapters": held("GET", `/api/v1/tours/${TOUR}/chapters`),
  "PUT /api/v1/tours/:id/chapters": held("PUT", `/api/v1/tours/${TOUR}/chapters`, { revision: 1, chapters: [`ch_${Z24}`] }),
  // Editing a tour's draft in place (src/draft.ts).
  "GET /api/v1/tours/:id/draft": held("GET", `/api/v1/tours/${TOUR}/draft`),
  "GET /api/v1/tours/:id/logo": held("GET", `/api/v1/tours/${TOUR}/logo`),
  "PATCH /api/v1/tours/:id/steps/:step_id": held("PATCH", `/api/v1/tours/${TOUR}/steps/${STEP}`, { revision: 1, advance: "anywhere" }),
  "PATCH /api/v1/tours/:id/settings": held("PATCH", `/api/v1/tours/${TOUR}/settings`, { revision: 1, theme: { accent: "#000000" } }),
  "PUT /api/v1/tours/:id/chapters/:chapter_id/steps": held("PUT", `/api/v1/tours/${TOUR}/chapters/ch_${Z24}/steps`, { revision: 1, steps: [STEP] }),
  "POST /api/v1/tours/:id/steps/:step_id/duplicate": held("POST", `/api/v1/tours/${TOUR}/steps/${STEP}/duplicate`, { revision: 1 }),
  // Picture edits (src/draft-picture.ts).
  "PUT /api/v1/tours/:id/steps/:step_id/image": held("PUT", `/api/v1/tours/${TOUR}/steps/${STEP}/image?revision=1&sha256=${"a".repeat(64)}`),
  "POST /api/v1/tours/:id/chapters/:chapter_id/steps": held("POST", `/api/v1/tours/${TOUR}/chapters/ch_${Z24}/steps?revision=1&sha256=${"a".repeat(64)}`),
  // What the editor shows of a draft (src/draft-view.ts): the list of changes, and the preview page, which reads the session too.
  "GET /api/v1/tours/:id/changes": held("GET", `/api/v1/tours/${TOUR}/changes`),
  "GET /tours/:id/preview": held("GET", `/tours/${TOUR}/preview`),
  // Going back to the previous published version, and removing it (src/kept.ts).
  "POST /api/v1/tours/:id/go-back": held("POST", `/api/v1/tours/${TOUR}/go-back`, { version: "pub_" + Z24 }),
  "DELETE /api/v1/tours/:id/previous": held("DELETE", `/api/v1/tours/${TOUR}/previous`),
  "GET /api/v1/tours/:id/access": held("GET", `/api/v1/tours/${TOUR}/access`),
  "PUT /api/v1/tours/:id/access": held("PUT", `/api/v1/tours/${TOUR}/access`, { access: "me" }),
  "GET /api/v1/media/:id/access": held("GET", `/api/v1/media/${MEDIA}/access`),
  "PUT /api/v1/media/:id/access": held("PUT", `/api/v1/media/${MEDIA}/access`, { access: "me" }),
  // Signing in takes no session; the session's own requests are held.
  "POST /api/v1/signin/request": none("POST", "/api/v1/signin/request", { email: "nobody@example.com" }),
  "POST /api/v1/signin/complete": none("POST", "/api/v1/signin/complete", { code: "dpl_" + "0".repeat(40) }),
  "GET /api/v1/session": held("GET", "/api/v1/session"),
  "GET /api/v1/sessions": held("GET", "/api/v1/sessions"),
  "DELETE /api/v1/sessions/:id": held("DELETE", `/api/v1/sessions/${SESSION_ID}`),
  "POST /api/v1/signout": open("POST", "/api/v1/signout"),
  "POST /api/v1/signout/everywhere": open("POST", "/api/v1/signout/everywhere"),
  "POST /api/v1/account/email": held("POST", "/api/v1/account/email", { email: "new-address@example.com" }),
  "POST /api/v1/account/email/confirm": held("POST", "/api/v1/account/email/confirm", { code: "dpe_" + "0".repeat(40) }),
  // Download all my data (0.1.60): a session alone, and open before agreeing, as the sign-outs
  // are: taking one's data away needs no agreement (the owner's plan: it works in every state).
  "GET /api/v1/account/data": open("GET", "/api/v1/account/data"),
  "POST /api/v1/account/data": open("POST", "/api/v1/account/data"),
  "GET /api/v1/account/data/:ticket": open("GET", `/api/v1/account/data/${"0".repeat(76)}`),
  // The site's terms: open.
  "GET /api/v1/terms": open("GET", "/api/v1/terms"),
  "GET /api/v1/terms/agreed": open("GET", "/api/v1/terms/agreed"),
  "POST /api/v1/terms/agree": open("POST", "/api/v1/terms/agree", { terms: `trm_${Z24}` }),
  // Connecting the app: the app's two take no credential; approving a computer is held.
  "POST /api/v1/connect/start": none("POST", "/api/v1/connect/start", { device_name: "Gate" }),
  "POST /api/v1/connect/token": none("POST", "/api/v1/connect/token", { device_code: "dpd_" + "0".repeat(40) }),
  "POST /api/v1/connect/lookup": held("POST", "/api/v1/connect/lookup", { user_code: "ABCD-EFGH" }),
  "POST /api/v1/connect/confirm": held("POST", "/api/v1/connect/confirm", { user_code: "ABCD-EFGH" }),
  "POST /api/v1/connect/refuse": held("POST", "/api/v1/connect/refuse", { user_code: "ABCD-EFGH" }),
  "GET /api/v1/tokens": held("GET", "/api/v1/tokens"),
  "PATCH /api/v1/tokens/:id": held("PATCH", `/api/v1/tokens/${TOKEN_ID}`, { name: "Gate" }),
  "DELETE /api/v1/tokens/:id": held("DELETE", `/api/v1/tokens/${TOKEN_ID}`),
  // A token ending itself takes a token alone: a session is never asked about the terms there.
  "DELETE /api/v1/token": none("DELETE", "/api/v1/token"),
  // The admin's routes: held for the admin (a member gets the one 404 either way).
  "GET /api/v1/admin/summary": heldAdmin("GET", "/api/v1/admin/summary"),
  "GET /api/v1/admin/accounts": heldAdmin("GET", "/api/v1/admin/accounts"),
  "PATCH /api/v1/admin/workspaces/:id": heldAdmin("PATCH", `/api/v1/admin/workspaces/${WORKSPACE}`, { storage_allowance_bytes: 1 }),
  "GET /api/v1/admin/workspaces/:id": heldAdmin("GET", `/api/v1/admin/workspaces/${WORKSPACE}`),
  "PUT /api/v1/admin/workspaces/:id/name": heldAdmin("PUT", `/api/v1/admin/workspaces/${WORKSPACE}/name`, { name: "Acme" }),
  "PUT /api/v1/admin/accounts/:id/username": heldAdmin("PUT", `/api/v1/admin/accounts/${ACCOUNT}/username`, { username: "mara", allow_reserved: false }),
  "GET /api/v1/admin/audit": heldAdmin("GET", "/api/v1/admin/audit"),
  "GET /api/v1/admin/audit.csv": heldAdmin("GET", "/api/v1/admin/audit.csv"),
  "PUT /api/v1/admin/workspaces/:id/plan": heldAdmin("PUT", `/api/v1/admin/workspaces/${WORKSPACE}/plan`, { plan: "essentials", until: null }),
  "PUT /api/v1/admin/workspaces/:id/trial-end": heldAdmin("PUT", `/api/v1/admin/workspaces/${WORKSPACE}/trial-end`, { ends: "2027-03-01" }),
  "POST /api/v1/admin/invites": heldAdmin("POST", "/api/v1/admin/invites", { email: "newcomer@example.com" }),
  "GET /api/v1/admin/invites": heldAdmin("GET", "/api/v1/admin/invites"),
  "POST /api/v1/admin/invites/:id/resend": heldAdmin("POST", `/api/v1/admin/invites/${INVITE}/resend`),
  "DELETE /api/v1/admin/invites/:id": heldAdmin("DELETE", `/api/v1/admin/invites/${INVITE}`),
  "GET /api/v1/admin/jobs": heldAdmin("GET", "/api/v1/admin/jobs"),
  "PATCH /api/v1/admin/jobs/:job": heldAdmin("PATCH", "/api/v1/admin/jobs/billing-sweep", { enabled: true, every_minutes: 1440, at_minute: 555 }),
  "POST /api/v1/admin/jobs/:job/run": heldAdmin("POST", "/api/v1/admin/jobs/billing-sweep/run", { trial: false }),
  "GET /api/v1/admin/jobs/:job/runs": heldAdmin("GET", "/api/v1/admin/jobs/billing-sweep/runs"),
  "POST /api/v1/admin/jobs/start": heldAdmin("POST", "/api/v1/admin/jobs/start"),
  "POST /api/v1/admin/accounts/:id/disable": heldAdmin("POST", `/api/v1/admin/accounts/${ACCOUNT}/disable`),
  "POST /api/v1/admin/accounts/:id/enable": heldAdmin("POST", `/api/v1/admin/accounts/${ACCOUNT}/enable`),
  "GET /api/v1/admin/accounts/:id/removal": heldAdmin("GET", `/api/v1/admin/accounts/${ACCOUNT}/removal`),
  "POST /api/v1/admin/accounts/:id/undo-removal": heldAdmin("POST", `/api/v1/admin/accounts/${ACCOUNT}/undo-removal`),
  "DELETE /api/v1/admin/accounts/:id": heldAdmin("DELETE", `/api/v1/admin/accounts/${ACCOUNT}`, { username: "nobody" }),
  // Invites take no credential.
  "POST /api/v1/invite/check": none("POST", "/api/v1/invite/check", { code: "dpi_" + "0".repeat(40) }),
  "POST /api/v1/invite/accept": none("POST", "/api/v1/invite/accept", { code: "dpi_" + "0".repeat(40), username: "newcomer" }),
  // Visitors proving an address: the viewer cookies, never a session.
  "POST /api/v1/view/request": none("POST", "/api/v1/view/request", { email: "viewer@example.com", slug: "abcdefghij" }),
  "POST /api/v1/view/check": none("POST", "/api/v1/view/check", { code: "dpv_" + "0".repeat(40) }),
  "POST /api/v1/view/complete": none("POST", "/api/v1/view/complete", { code: "dpv_" + "0".repeat(40) }),
  "POST /api/v1/view/signout": none("POST", "/api/v1/view/signout", {}),
  "GET /api/v1/view/session": none("GET", "/api/v1/view/session"),
  "POST /api/v1/media-view/request": none("POST", "/api/v1/media-view/request", { email: "viewer@example.com", page: "/i/abcdefghijklmnopqrst" }),
  "POST /api/v1/media-view/check": none("POST", "/api/v1/media-view/check", { code: "dpi_" + "0".repeat(40) }),
  "POST /api/v1/media-view/complete": none("POST", "/api/v1/media-view/complete", { code: "dpi_" + "0".repeat(40) }),
  "POST /api/v1/media-view/signout": none("POST", "/api/v1/media-view/signout", {}),
  "GET /api/v1/media-view/session": none("GET", "/api/v1/media-view/session"),
  // The fixed pages and files of the app address: the sign-in pages, the invite page, the
  // dashboard's pages and files, and the terms screen with its script.
  "GET /signin": page("/signin"),
  "GET /signin/link": page("/signin/link"),
  "GET /signin/signin.css": page("/signin/signin.css"),
  "GET /signin/signin.js": page("/signin/signin.js"),
  // Open sign-up (src/signup.ts), whose routes exist only with SIGNUP=open: no credential, as an invite's.
  "POST /api/v1/signup/check": none("POST", "/api/v1/signup/check", { code: "dpn_" + "0".repeat(40) }),
  "POST /api/v1/signup/complete": none("POST", "/api/v1/signup/complete", { code: "dpn_" + "0".repeat(40), username: "newcomer" }),
  "GET /signup": page("/signup"),
  "GET /signup/signup.js": page("/signup/signup.js"),
  "GET /invite": page("/invite"),
  "GET /invite/invite.js": page("/invite/invite.js"),
  "GET /": page("/"),
  "GET /tours": page("/tours"),
  "GET /dash/tours.js": page("/dash/tours.js"),
  "GET /tours/:id/edit": page(`/tours/tour_${"0".repeat(24)}/edit`),
  "GET /dash/editor.js": page("/dash/editor.js"),
  "GET /dash/editor.css": page("/dash/editor.css"),
  "GET /gifs/:id/edit": page(`/gifs/med_${"0".repeat(24)}/edit`),
  "GET /dash/clip.js": page("/dash/clip.js"),
  "GET /dash/clip.css": page("/dash/clip.css"),
  "GET /dash/:file{clip-worker\\.[0-9a-f]{16}\\.js}": page(CLIP_WORKER_PATH),
  "GET /images/:id/edit": page(`/images/med_${"0".repeat(24)}/edit`),
  [`GET ${IMAGE_FILES_ROUTE}`]: page(IMAGE_SCRIPT_PATH),
  "GET /dash/preview.css": page("/dash/preview.css"),
  "GET /dash/dash.css": page("/dash/dash.css"),
  "GET /dash/dash.js": page("/dash/dash.js"),
  "GET /dash/theme.js": page("/dash/theme.js"),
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
  "GET /account": page("/account"),
  "GET /dash/account.js": page("/dash/account.js"),
  "GET /account/email": page("/account/email"),
  "GET /dash/account-email.js": page("/dash/account-email.js"),
  "GET /terms": page("/terms"),
  "GET /dash/terms.js": page("/dash/terms.js"),
  // Billing (src/billing.ts, src/dash/billing.ts), whose routes exist only with the Stripe
  // settings, which every app of this file has: the dashboard's three requests take a session;
  // Stripe's listener takes none (its signature is its credential); the two pages and three
  // scripts are fixed files.
  // The credit line's switch (src/credit.ts): the Account page's own, held back like every other session request.
  "GET /api/v1/workspace/credit-line": held("GET", "/api/v1/workspace/credit-line"),
  "PUT /api/v1/workspace/credit-line": held("PUT", "/api/v1/workspace/credit-line", { hidden: true }),
  // The workspace's brand (src/workspace-brand.ts): the Settings page's own, held back the same way.
  "GET /api/v1/workspace/brand": held("GET", "/api/v1/workspace/brand"),
  "PUT /api/v1/workspace/brand": held("PUT", "/api/v1/workspace/brand", { link: null, colour_mode: "own", colour: null }),
  "GET /api/v1/workspace/brand/logo": held("GET", "/api/v1/workspace/brand/logo"),
  "PUT /api/v1/workspace/brand/logo": held("PUT", "/api/v1/workspace/brand/logo"),
  "DELETE /api/v1/workspace/brand/logo": held("DELETE", "/api/v1/workspace/brand/logo"),
  "PUT /api/v1/workspace/brand/stamp": held("PUT", "/api/v1/workspace/brand/stamp", { stamp: false, corner: "br" }),
  "GET /api/v1/billing": held("GET", "/api/v1/billing"),
  "POST /api/v1/billing/checkout": held("POST", "/api/v1/billing/checkout"),
  "POST /api/v1/billing/portal": held("POST", "/api/v1/billing/portal"),
  "POST /api/v1/billing/plan-change/preview": held("POST", "/api/v1/billing/plan-change/preview", { plan: "yearly" }),
  "POST /api/v1/billing/plan-change": held("POST", "/api/v1/billing/plan-change", { token: "0".repeat(32) }),
  "POST /api/v1/billing/plan-change/undo": held("POST", "/api/v1/billing/plan-change/undo", {}),
  "POST /api/v1/billing/webhook": none("POST", "/api/v1/billing/webhook", { id: "evt_x" }),
  "GET /billing/subscribe": page("/billing/subscribe"),
  "GET /dash/billing-subscribe.js": page("/dash/billing-subscribe.js"),
  "GET /billing/return": page("/billing/return"),
  "GET /dash/billing-return.js": page("/dash/billing-return.js"),
  "GET /dash/billing.js": page("/dash/billing.js"),
  // The product's mark (src/brand-assets.ts, src/brand.ts): fixed bytes every page above shows, no session read, no database call.
  "GET /dash/mark.svg": page("/dash/mark.svg"),
  "GET /dash/wordmark-dark.png": page("/dash/wordmark-dark.png"),
  "GET /dash/wordmark-light.png": page("/dash/wordmark-light.png"),
  // The pages visitors open, the player's files and the documentation: no session.
  "GET /p/:name": none("GET", "/p/" + "0".repeat(32) + ".png"),
  "GET /:file{player(?:\\.[0-9a-f]{16})?\\.(?:js|css)}": none("GET", "/player.js"),
  "GET /t/:slug": none("GET", "/t/abcdefghij"),
  "GET /t/:slug/v/:name": none("GET", "/t/abcdefghij/v/" + "0".repeat(32) + ".png"),
  "GET /view": none("GET", "/view"),
  "GET /view/signout/:slug": none("GET", "/view/signout/abcdefghij"),
  "GET /view/view.js": none("GET", "/view/view.js"),
  "GET /view/view.css": none("GET", "/view/view.css"),
  "GET /view/shared.css": none("GET", "/view/shared.css"),
  "GET /i/:name": none("GET", "/i/abcdefghijklmnopqrst"),
  "GET /i/:name/download": none("GET", "/i/abcdefghijklmnopqrst/download"),
  "GET /i/:name/preview": none("GET", "/i/abcdefghijklmnopqrst/preview"),
  "GET /r/:name": none("GET", "/r/abcdefghijklmnopqrst"),
  "GET /r/:name/download": none("GET", "/r/abcdefghijklmnopqrst/download"),
  "GET /r/:name/preview": none("GET", "/r/abcdefghijklmnopqrst/preview"),
  "GET /s/share.css": none("GET", "/s/share.css"),
  "GET /s/stamp.css": none("GET", "/s/stamp.css"),
  "GET /s/stamp.js": none("GET", "/s/stamp.js"),
  // The workspace's logo for viewers and an image or clip page's brand stylesheet (src/workspace-brand.ts): no session.
  "GET /brand/logo/:file": none("GET", `/brand/logo/${"0".repeat(32)}.png`),
  "GET /s/logo/:file": none("GET", `/s/logo/${"0".repeat(32)}.png`),
  "GET /s/brand/:file{(?:logo|logo-[0-9a-f]{6}|[0-9a-f]{6})\\.css}": none("GET", "/s/brand/logo.css"),
  "GET /s/share.js": none("GET", "/s/share.js"),
  "GET /dashboard/:kind": none("GET", "/dashboard/tours"),
  "GET /i/:name/signout": none("GET", "/i/abcdefghijklmnopqrst/signout"),
  "GET /r/:name/signout": none("GET", "/r/abcdefghijklmnopqrst/signout"),
  "GET /s/view": none("GET", "/s/view"),
  "GET /s/view.js": none("GET", "/s/view.js"),
  "GET /s/view.css": none("GET", "/s/view.css"),
  "GET /s/shared.css": none("GET", "/s/shared.css"),
  "GET /docs": none("GET", "/docs"),
  "GET /docs/:file{(?:viewer|docs)\\.[0-9a-f]{16}\\.(?:js|css)}": none("GET", "/docs/viewer.0123456789abcdef.js"),
  "GET /docs/licences.txt": none("GET", "/docs/licences.txt"),
  // The brand's files (src/brand-routes.ts): the tab icon, the fonts and their licences, fixed files that take no session.
  "GET /favicon.svg": none("GET", "/favicon.svg"),
  "GET /favicon.ico": none("GET", "/favicon.ico"),
  "GET /fonts/:file{manrope(?:\\.[0-9a-f]{16})?\\.ttf}": none("GET", "/fonts/manrope.ttf"),
  "GET /fonts/manrope-OFL.txt": none("GET", "/fonts/manrope-OFL.txt"),
  "GET /brand/wordmark-dark.png": none("GET", "/brand/wordmark-dark.png"),
  // The ideas board (src/ideas.ts), with IDEAS_BOARD=on: its public reads take no session (a session that waits for
  // the terms reads as none, and adds nothing); posting, voting and "mine" are a session's, held like the rest; the
  // admin's review is held for the admin like every admin route.
  "GET /api/v1/ideas": none("GET", "/api/v1/ideas"),
  "GET /api/v1/ideas/roadmap": none("GET", "/api/v1/ideas/roadmap"),
  "GET /api/v1/ideas/:id{idea_[0-9a-f]{24}}": none("GET", `/api/v1/ideas/idea_${Z24}`),
  "GET /api/v1/ideas/mine": held("GET", "/api/v1/ideas/mine"),
  "POST /api/v1/ideas": held("POST", "/api/v1/ideas", { title: "Gate", body: "Gate", area: "other" }),
  "PUT /api/v1/ideas/:id{idea_[0-9a-f]{24}}/vote": held("PUT", `/api/v1/ideas/idea_${Z24}/vote`),
  "DELETE /api/v1/ideas/:id{idea_[0-9a-f]{24}}/vote": held("DELETE", `/api/v1/ideas/idea_${Z24}/vote`),
  "GET /api/v1/admin/ideas": heldAdmin("GET", "/api/v1/admin/ideas"),
  "POST /api/v1/admin/ideas/:id/approve": heldAdmin("POST", `/api/v1/admin/ideas/idea_${Z24}/approve`),
  "POST /api/v1/admin/ideas/:id/decline": heldAdmin("POST", `/api/v1/admin/ideas/idea_${Z24}/decline`, { reason: null }),
  "POST /api/v1/admin/ideas/:id/hide": heldAdmin("POST", `/api/v1/admin/ideas/idea_${Z24}/hide`),
  "POST /api/v1/admin/ideas/:id/unhide": heldAdmin("POST", `/api/v1/admin/ideas/idea_${Z24}/unhide`),
  "POST /api/v1/admin/ideas/:id/merge": heldAdmin("POST", `/api/v1/admin/ideas/idea_${Z24}/merge`, { into: `idea_${Z24}` }),
  "PUT /api/v1/admin/ideas/:id": heldAdmin("PUT", `/api/v1/admin/ideas/idea_${Z24}`, { title: "Gate", body: "Gate", area: "other" }),
  "PUT /api/v1/admin/ideas/:id/roadmap": heldAdmin("PUT", `/api/v1/admin/ideas/idea_${Z24}/roadmap`, { status: "planned", version: null }),
  "GET /api/v1/openapi.json": none("GET", "/api/v1/openapi.json"),
  "GET /api/v1/openapi.yaml": none("GET", "/api/v1/openapi.yaml"),
};

/** The only session routes a person reaches before agreeing. */
const OPEN_BEFORE_AGREEING = [
  "GET /api/v1/terms",
  "GET /api/v1/terms/agreed",
  "POST /api/v1/terms/agree",
  "POST /api/v1/signout",
  "POST /api/v1/signout/everywhere",
  "GET /api/v1/account/data",
  "POST /api/v1/account/data",
  "GET /api/v1/account/data/:ticket",
];

/** The app's routes as keys, the host gate left out. */
function routeKeysOf(app: { routes: { method: string; path: string }[] }): string[] {
  return [...new Set(app.routes.filter((r) => !(r.method === "ALL" && r.path === "/*")).map((r) => `${r.method} ${r.path}`))];
}

/** Everything wrong between a route list and GATE: one line per problem. */
function gateProblems(routes: string[], gate: Record<string, Entry> = GATE): string[] {
  const problems: string[] = [];
  for (const key of routes) if (!Object.hasOwn(gate, key)) problems.push(`${key} is not classified: add it to GATE in test/terms-gate.test.ts as held (a session route the terms hold back), open, page or none, with a request that shows it`);
  for (const key of Object.keys(gate)) if (!routes.includes(key)) problems.push(`${key} is in GATE but no route has it: remove it`);
  return problems;
}

// With billing on, sign-up open and the ideas board on, so their routes are classified too (without the settings they do not exist: test/billing.test.ts, test/signup.test.ts).
const routes = () => routeKeysOf(createApp({ config: EVERY_ROUTE_CONFIG } as Deps));

describe("every route is classified for the terms", () => {
  it("every route of the route table is in GATE, and nothing else is", () => {
    expect(gateProblems(routes())).toEqual([]);
    expect(routes().length).toBeGreaterThan(100);
  });

  it("the routes open before agreeing are exactly the terms screen's three and the two sign-outs", () => {
    expect(Object.keys(GATE).filter((k) => GATE[k].kind === "open").sort()).toEqual([...OPEN_BEFORE_AGREEING].sort());
  });

  it("the kinds agree with the API description: an operation that takes a session is held or open, any other is none", () => {
    const doc = openapi();
    for (const [path, item] of Object.entries(doc.paths)) {
      for (const [method, op] of Object.entries(item)) {
        const key = `${method.toUpperCase()} ${path.replace(/\{([^}]+)\}/g, ":$1")}`;
        const takesSession = JSON.stringify(op.security).includes('"session"');
        expect(GATE[key]?.kind, key).toBe(takesSession ? (OPEN_BEFORE_AGREEING.includes(key) ? "open" : "held") : "none");
      }
    }
  });

  it("in the code, only those five routes ask requireAuth to let a session through before agreeing", () => {
    const sources = import.meta.glob("../src/**/*.ts", { query: "?raw", import: "default", eager: true }) as Record<string, string>;
    const asks = Object.entries(sources).flatMap(([file, text]) => [...text.matchAll(/requireAuth\([^)]*terms: "open"[^)]*\)/g)].map(() => file));
    expect(asks.sort()).toEqual(["../src/signin.ts", "../src/signin.ts", "../src/terms.ts", "../src/terms.ts", "../src/terms.ts"]);
    // And the two in src/signin.ts are the two sign-outs.
    const signin = sources["../src/signin.ts"];
    for (const path of ["signout", "signout/everywhere"]) expect(signin).toContain(`app.post("/api/v1/${path}", async (c) => {\n    const auth = await requireAuth(c.req.raw, deps, { only: "session", terms: "open" });`);
  });

  it("the check itself fails for a new route nobody classified, and for a key left behind", () => {
    const app = createApp({ config: EVERY_ROUTE_CONFIG } as Deps);
    app.get("/api/v1/export", (c) => c.json({}));
    expect(gateProblems(routeKeysOf(app))).toEqual([
      "GET /api/v1/export is not classified: add it to GATE in test/terms-gate.test.ts as held (a session route the terms hold back), open, page or none, with a request that shows it",
    ]);
    expect(gateProblems(routes().filter((k) => k !== "GET /api/v1/me"))).toEqual(["GET /api/v1/me is in GATE but no route has it: remove it"]);
  });
});

// ---- Sending ----

type Signed = { cookie: string; csrf: string };

async function signIn(deps: Deps, userId: string): Promise<Signed> {
  const made = await redeemSignInCode(deps, await createSignInCode(deps, userId), null, null);
  if (made === null) throw new Error("the sign-in was refused");
  return { cookie: `${SESSION_COOKIE}=${made.secret}`, csrf: await csrfFor(made.secret) };
}

/** A request as the site's own page sends it: the cookie, and for a change the Origin and the anti-forgery header. */
function fire(deps: Deps, s: Sample, who: Signed | null): Promise<Call> {
  const headers: Record<string, string> = {};
  if (s.json !== undefined) headers["content-type"] = "application/json";
  if (who !== null) Object.assign(headers, { cookie: who.cookie, "x-csrf-token": who.csrf, origin: ORIGIN, "sec-fetch-site": "same-origin" });
  return send(deps, s.method, s.path, { headers, body: s.json !== undefined ? JSON.stringify(s.json) : s.body });
}

const TERMS_FILE = "title: Terms\nversion: 1\nmain points:\n- One point.\nterms:\nThe terms.\n";

async function publish(deps: Deps, text = TERMS_FILE): Promise<string> {
  const read = await parseTerms(new TextEncoder().encode(text));
  if (!read.ok) throw new Error(read.reason);
  const made = await publishTerms(deps, read);
  if (!made.ok) throw new Error("not published");
  return made.id;
}

/** Every row of every table of the app, by table, in a fixed order. */
async function dumpAll(deps: Deps): Promise<Record<string, unknown[]>> {
  const tables = await deps.db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY name");
  const out: Record<string, unknown[]> = {};
  for (const { name } of tables) out[name] = await deps.db.all(`SELECT * FROM "${name}" ORDER BY rowid`);
  return out;
}

const REFUSED = '{"error":"terms_required","detail":"agree to the site\'s terms first"}';

async function world() {
  const ctx = await makeDeps();
  const stripe = withBilling(ctx.deps);
  withSignup(ctx.deps);
  withIdeas(ctx.deps);
  let now = T0;
  ctx.deps.now = () => now;
  const admin = await seedAccount(ctx.deps, { username: "owner", admin: true });
  const member = await seedAccount(ctx.deps, { username: "member" });
  return { ...ctx, stripe, admin, member, tick: () => void (now += 10) };
}

describe("before the account agrees to the site's terms", () => {
  it("every held route answers 403 terms_required, the one refusal, and changes nothing; once agreed, none of them is refused for the terms", { timeout: 120_000 }, async () => {
    const w = await world();
    const adminSession = await signIn(w.deps, w.admin.userId);
    const memberSession = await signIn(w.deps, w.member.userId);
    const id = await publish(w.deps);
    const before = await dumpAll(w.deps);
    const heldKeys = Object.keys(GATE).filter((k) => GATE[k].kind === "held");
    // 56: the credit line's switch (src/credit.ts) adds its GET and its PUT; 61: the workspace's brand (src/workspace-brand.ts) its five; 62: the own stamp's PUT.
    // 65: the three of a part sent straight to storage (src/media-direct.ts).
    // 70: the scheduled jobs card's five (src/jobs-api.ts).
    // 72: the two of a step picture sent straight to storage (src/steps-direct.ts).
    // 76: the four of the web editor's draft (src/draft.ts); 77: the draft logo (src/tours.ts).
    // 78: the replace of a shared item's file (src/media.ts).
    // 81: a step's duplicate (src/draft.ts), the list of changes and the preview (src/draft-view.ts).
    // 83: the two picture edits (src/draft-picture.ts); 85: going back to the previous published version and removing it (src/kept.ts).
    // 86: a clip's own file for the clip editor (src/media-file.ts).
    // 91: one workspace on the Admin page (src/admin-edit.ts): its read, its rename, its account's username, and with billing its plan and trial end.
    // 93: the audit record's read and its CSV file (src/audit-view.ts).
    // 95: changing plan's preview and confirmation (src/plan-change.ts, Plan 14), with billing.
    // 96: the undo of a move to Personal scheduled at Stripe (Plan 14 step 3).
    // 108: the ideas board's four signed-in requests and the admin's eight (src/ideas.ts), with IDEAS_BOARD=on.
    expect(heldKeys.length).toBe(108);
    for (const key of heldKeys) {
      const e = GATE[key];
      const r = await fire(w.deps, e.sample!, e.admin ? adminSession : memberSession);
      expect([r.status, r.text], key).toEqual([403, REFUSED]);
      expect(Object.fromEntries(r.headers.entries()), key).toEqual({ "content-type": "application/json", "cache-control": "no-store", "x-content-type-options": "nosniff" });
      // A member asking an admin route gets the one 404 an admin route answers everyone else, terms or not.
      if (e.admin) expect((await fire(w.deps, e.sample!, memberSession)).text, key).toBe('{"error":"not_found"}');
    }
    expect(await dumpAll(w.deps), "a refused request changed something").toEqual(before);
    expect(w.mail.sent).toEqual([]);
    // The member and the admin agree; from then on no held route is refused for the terms.
    for (const s of [adminSession, memberSession]) expect((await fire(w.deps, { method: "POST", path: "/api/v1/terms/agree", json: { terms: id } }, s)).status).toBe(204);
    for (const key of heldKeys) {
      const e = GATE[key];
      w.tick();
      const r = await fire(w.deps, e.sample!, e.admin ? adminSession : memberSession);
      expect(r.json?.error, `${key}: ${r.status} ${r.text}`).not.toBe("terms_required");
    }
  });

  it("the open routes answer, the pages and files are served as without the terms, and no route that takes no session sees them", { timeout: 120_000 }, async () => {
    const w = await world();
    await publish(w.deps);
    for (const key of Object.keys(GATE).filter((k) => GATE[k].kind !== "held")) {
      const e = GATE[key];
      // A fresh session for each, so a sign-out ends only its own.
      const pending = await signIn(w.deps, w.member.userId);
      w.tick();
      const asked = w.stripe.calls.length;
      const r = await fire(w.deps, e.sample!, pending);
      expect(r.json?.error, `${key}: ${r.status} ${r.text}`).not.toBe("terms_required");
      if (e.kind === "page") {
        // The billing pages' only calls are Stripe's, for the plans' prices (kept a short time after).
        const stripeCalls = w.stripe.calls.length - asked;
        const bare = await fire(w.deps, e.sample!, null);
        expect(r.status, key).toBe(key === "GET /" ? 302 : 200);
        // The clip editor's worker and the image editor's files read the app's static files once (on Cloudflare the ASSETS binding); no other page calls the database or the store.
        expect(r.calls - stripeCalls, `${key}: database calls`).toBe(key === "GET /dash/:file{clip-worker\\.[0-9a-f]{16}\\.js}" || key === `GET ${IMAGE_FILES_ROUTE}` ? 1 : 0);
        if (key !== "GET /") expect(r.text, key).toBe(bare.text);
      }
      // The sample download address names a ticket nobody has: its own refusal, not the terms'.
      if (e.kind === "open") expect(key === "GET /api/v1/account/data/:ticket" ? [404] : [200, 204, 409], `${key}: ${r.text}`).toContain(r.status);
    }
  });

  it("a session request costs no database call more with terms published, whether it is refused or the terms are agreed to", async () => {
    const w = await world();
    const s = await signIn(w.deps, w.member.userId);
    const ask = () => fire(w.deps, { method: "GET", path: "/api/v1/tokens" }, s);
    await ask();
    const without = (await ask()).calls;
    const id = await publish(w.deps);
    const refused = await ask();
    expect(refused.status).toBe(403);
    expect(refused.calls).toBeLessThanOrEqual(without);
    expect((await fire(w.deps, { method: "POST", path: "/api/v1/terms/agree", json: { terms: id } }, s)).status).toBe(204);
    const agreed = await ask();
    expect(agreed.status).toBe(200);
    expect(agreed.calls).toBe(without);
  });
});
